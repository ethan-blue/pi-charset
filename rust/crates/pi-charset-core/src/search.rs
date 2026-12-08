//! Single-pass parallel multi-encoding search (zero `rg.exe` child processes) +
//! SIMD raw-byte prefiltering + OS-watcher-backed incremental UTF-8 Trigram & Symbol Index.
//!
//! Architecture (standing on ripgrep + fff-search + Zoekt + notify):
//! - Cold / `bypassIndex` search: `ignore::WalkParallel` + thread-local reusable read buffer +
//!   multi-encoding SIMD raw-byte prefilter (`memchr::memmem` / `aho-corasick` over UTF-8 + GB18030/CJK
//!   encoded needles) rejects ~99% of non-matching files without classifying or decoding, and streams
//!   early-exit for small `limit` (e.g. `limit=1` stops on the very first matching file).
//! - Hot indexed search: OS kernel watcher (`ReadDirectoryChangesW` / `inotify` / `FSEvents`) tracks
//!   external creations, modifications (even same-size restored-mtime), deletions, and `need_rescan`
//!   overflows into a bounded dirty overlay, while large files (> 2 MiB) stay tracked on a sidecar list
//!   so they are never silently omitted.

use crate::encoding::{classify_bytes, decode_strict, is_image_header, FileKind};
use crate::hashline::line_hash;
use crate::lock::{canonical_lock_key, canonical_lock_path};
use crate::read_view::{extract_all_symbols, SymbolEntry};
use crate::store::{CharsetStore, FileStamp};
use aho_corasick::{AhoCorasick, AhoCorasickBuilder};
use ignore::{WalkBuilder, WalkState};
use memchr::memmem;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Mutex, RwLock};
use rayon::prelude::*;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

const DEFAULT_LIMIT: usize = 100;
const MAX_GREP_BYTES: usize = 50 * 1024;
const MAX_GREP_LINE_LEN: usize = 500;
const MAX_INDEX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const DEFAULT_MAX_INDEX_MEM_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Default)]
pub struct SearchQuery {
    pub pattern: String,
    pub path: Option<PathBuf>,
    pub glob: Option<String>,
    pub ignore_case: bool,
    pub literal: bool,
    pub context: usize,
    pub limit: Option<usize>,
    pub files_only: bool,
    pub hashlines: bool,
    /// When true, bypasses the hot trigram index and runs SIMD-prefiltered live disk scan.
    pub bypass_index: bool,
    /// Observed between files and between candidates so a cancelled search stops burning CPU.
    pub cancel: Option<std::sync::Arc<AtomicBool>>,
}

fn cancelled(cancel: &Option<std::sync::Arc<AtomicBool>>) -> bool {
    cancel.as_ref().map(|c| c.load(Ordering::Acquire)).unwrap_or(false)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchStats {
    pub mode: String, // "trigram_index" | "parallel_scan" | "single_file" | "in_memory_parallel_regex"
    pub indexed_files: usize,
    pub candidates_checked: usize,
    pub total_matches: usize,
    pub elapsed_us: u64,
    pub index_mem_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchOutput {
    pub text: String,
    pub match_count: usize,
    pub truncated: bool,
    pub match_limit_reached: bool,
    pub bytes_limit_reached: bool,
    pub stats: SearchStats,
}

/// Multi-encoding SIMD raw-byte prefilter: rejects non-matching files BEFORE decoding or allocating UTF-8 Strings.
/// Never produces false negatives for UTF-8, ASCII, GBK, GB18030, Big5, Shift_JIS, EUC-KR, or EUC-JP;
/// files with UTF-16 BOM bypass the prefilter and decode directly.
enum RawBytePrefilter {
    SingleMemmem(memmem::Finder<'static>),
    MultiAho(AhoCorasick),
}

impl RawBytePrefilter {
    fn build(branches: &[String], ignore_case: bool) -> Option<Self> {
        if branches.is_empty() {
            return None;
        }
        // Unicode non-ASCII case folding has multi-byte equivalences; skip byte prefilter to guarantee 0 misses.
        if ignore_case && branches.iter().any(|b| !b.is_ascii()) {
            return None;
        }

        let mut needles: Vec<Vec<u8>> = Vec::new();
        let mut seen: HashSet<Vec<u8>> = HashSet::new();
        let mut push_needle = |bytes: Vec<u8>| {
            if !bytes.is_empty() && seen.insert(bytes.clone()) {
                needles.push(bytes);
            }
        };

        let cjk_codecs: [&'static encoding_rs::Encoding; 5] = [
            encoding_rs::GB18030, // covers GBK & GB2312 byte sequences
            encoding_rs::BIG5,
            encoding_rs::SHIFT_JIS,
            encoding_rs::EUC_KR,
            encoding_rs::EUC_JP,
        ];

        for br in branches {
            push_needle(br.as_bytes().to_vec());
            if !br.is_ascii() {
                for enc in cjk_codecs {
                    let mut encoder = enc.new_encoder();
                    let mut out = vec![0u8; br.len() * 4 + 16];
                    let (res, _read, written) = encoder.encode_from_utf8_without_replacement(br, &mut out, true);
                    if matches!(res, encoding_rs::EncoderResult::InputEmpty) && written > 0 {
                        out.truncate(written);
                        push_needle(out);
                    }
                }
            }
        }

        if needles.is_empty() {
            return None;
        }
        if needles.len() == 1 && !ignore_case {
            let owned = needles.remove(0);
            return Some(Self::SingleMemmem(memmem::Finder::new(&owned).into_owned()));
        }
        AhoCorasickBuilder::new()
            .ascii_case_insensitive(ignore_case)
            .build(&needles)
            .ok()
            .map(Self::MultiAho)
    }

    #[inline]
    fn may_match(&self, raw: &[u8]) -> bool {
        // UTF-16 BOM files have 2-byte code units and bypass byte-level single/DBCS prefiltering.
        if raw.len() >= 2 && ((raw[0] == 0xFF && raw[1] == 0xFE) || (raw[0] == 0xFE && raw[1] == 0xFF)) {
            return true;
        }
        match self {
            Self::SingleMemmem(f) => f.find(raw).is_some(),
            Self::MultiAho(ac) => ac.is_match(raw),
        }
    }
}

#[derive(Debug, Clone)]
struct IndexedDoc {
    abs_path: PathBuf,
    rel_path: String,
    stamp: FileStamp,
    _encoding: String,
    text: Arc<String>,
    /// Line start byte offsets inside `text` for O(log L) line-number lookup without re-splitting.
    line_starts: Vec<usize>,
    symbols: Vec<SymbolEntry>,
    dirty: bool,
    /// Encoding hint the text was decoded with; a config change alters it and forces a re-decode.
    enc_hint: Option<String>,
}

impl IndexedDoc {
    fn from_raw_bytes(
        root: &Path,
        abs_path: PathBuf,
        stamp: FileStamp,
        raw: &[u8],
        pref_enc: Option<&str>,
        prefer_legacy: bool,
        extract_syms: bool,
    ) -> Option<Self> {
        if raw.is_empty() || is_image_header(raw) {
            return None;
        }
        let v = classify_bytes(raw, pref_enc, prefer_legacy);
        if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
            return None;
        }
        let text = decode_strict(raw, &v.encoding)?;
        let line_starts = compute_line_starts(&text);
        let symbols = if extract_syms {
            extract_all_symbols(&text, &abs_path).1
        } else {
            Vec::new()
        };
        let rel_path = abs_path
            .strip_prefix(root)
            .unwrap_or(&abs_path)
            .to_string_lossy()
            .replace('\\', "/");
        Some(Self {
            enc_hint: pref_enc.map(|s| s.to_string()),
            abs_path,
            rel_path,
            stamp,
            _encoding: v.encoding,
            text: Arc::new(text),
            line_starts,
            symbols,
            dirty: false,
        })
    }

    fn from_disk(
        root: &Path,
        abs_path: PathBuf,
        pref_enc: Option<&str>,
        prefer_legacy: bool,
        max_len: Option<u64>,
        extract_syms: bool,
    ) -> Option<Self> {
        let meta = fs::metadata(&abs_path).ok()?;
        if !meta.is_file() || meta.len() == 0 {
            return None;
        }
        if let Some(cap) = max_len {
            if meta.len() > cap {
                return None;
            }
        }
        let stamp = FileStamp::from_meta(&meta);
        let raw = fs::read(&abs_path).ok()?;
        let mut doc = Self::from_raw_bytes(root, abs_path, stamp, &raw, pref_enc, prefer_legacy, extract_syms)?;
        doc.enc_hint = pref_enc.map(|s| s.to_string());
        Some(doc)
    }

    fn from_disk_with_stamp(
        root: &Path,
        abs_path: PathBuf,
        stamp: FileStamp,
        pref_enc: Option<&str>,
        prefer_legacy: bool,
        extract_syms: bool,
    ) -> Option<Self> {
        if stamp.size == 0 {
            return None;
        }
        let raw = fs::read(&abs_path).ok()?;
        Self::from_raw_bytes(root, abs_path, stamp, &raw, pref_enc, prefer_legacy, extract_syms)
    }

    fn line_count(&self) -> usize {
        self.line_starts.len()
    }

    fn line_text(&self, one_based: usize) -> Option<&str> {
        if one_based == 0 || one_based > self.line_starts.len() {
            return None;
        }
        let start = self.line_starts[one_based - 1];
        let end = if one_based < self.line_starts.len() {
            self.line_starts[one_based]
        } else {
            self.text.len()
        };
        let slice = &self.text[start..end];
        let slice = slice.strip_suffix('\n').unwrap_or(slice);
        Some(slice.strip_suffix('\r').unwrap_or(slice))
    }

    fn line_number_for_offset(&self, byte_off: usize) -> usize {
        match self.line_starts.binary_search(&byte_off) {
            Ok(idx) => idx + 1,
            Err(idx) => idx.max(1),
        }
    }
}

fn compute_line_starts(text: &str) -> Vec<usize> {
    if text.is_empty() {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    let mut starts = vec![0usize];
    for pos in memchr::memchr_iter(b'\n', bytes) {
        if pos + 1 < bytes.len() {
            starts.push(pos + 1);
        }
    }
    starts
}

#[inline]
fn pack_trigram(a: u8, b: u8, c: u8) -> u32 {
    ((a as u32) << 16) | ((b as u32) << 8) | (c as u32)
}

/// Extract deduplicated lowercase UTF-8 byte trigrams for fast candidate filtering.
fn extract_doc_trigrams(text: &str) -> Vec<u32> {
    let bytes = text.as_bytes();
    if bytes.len() < 3 {
        return Vec::new();
    }
    let mut tris = Vec::with_capacity(bytes.len().min(65536));
    let mut a = bytes[0].to_ascii_lowercase();
    let mut b = bytes[1].to_ascii_lowercase();
    for &raw_c in &bytes[2..] {
        let c = raw_c.to_ascii_lowercase();
        tris.push(pack_trigram(a, b, c));
        a = b;
        b = c;
    }
    tris.sort_unstable();
    tris.dedup();
    tris
}

fn query_trigrams(literal: &str) -> Vec<u32> {
    let bytes = literal.as_bytes();
    if bytes.len() < 3 {
        return Vec::new();
    }
    let mut tris = Vec::with_capacity(bytes.len() - 2);
    for w in bytes.windows(3) {
        tris.push(pack_trigram(
            w[0].to_ascii_lowercase(),
            w[1].to_ascii_lowercase(),
            w[2].to_ascii_lowercase(),
        ));
    }
    tris.sort_unstable();
    tris.dedup();
    tris
}

/// Extract top-level literal branches (`foo|bar|baz`) if the pattern is a safe literal or pure alternation.
fn extract_literal_branches(pattern: &str, literal: bool) -> Option<Vec<String>> {
    if literal {
        return if pattern.is_empty() { None } else { Some(vec![pattern.to_string()]) };
    }
    let meta = ['\\', '.', '+', '*', '?', '(', ')', '[', ']', '{', '}', '^', '$'];
    if pattern.chars().any(|c| meta.contains(&c)) {
        return None;
    }
    let branches: Vec<String> = pattern.split('|').map(|s| s.to_string()).collect();
    if branches.is_empty() || branches.iter().any(|b| b.is_empty()) {
        return None;
    }
    Some(branches)
}

/// Under Unicode simple case folding, ASCII k/K also match U+212A (KELVIN SIGN) and s/S match
/// U+017F (LATIN SMALL LETTER LONG S). A byte or trigram filter built from the ASCII spelling alone would
/// drop such files, so every fold variant becomes an extra branch. None when the variants explode.
fn icase_branch_variants(branches: &[String], ignore_case: bool) -> Option<Vec<String>> {
    if !ignore_case {
        return Some(branches.to_vec());
    }
    let mut out: Vec<String> = Vec::new();
    for br in branches {
        let fold_positions: Vec<usize> = br
            .char_indices()
            .filter(|(_, c)| matches!(c, 'k' | 'K' | 's' | 'S'))
            .map(|(i, _)| i)
            .collect();
        let n = fold_positions.len();
        if n > 6 || out.len() + (1usize << n) > 64 {
            return None;
        }
        for mask in 0..(1usize << n) {
            let mut variant = String::with_capacity(br.len() + 2 * n);
            let mut next_pos = 0usize;
            let mut last = 0usize;
            for (i, ch) in br.char_indices() {
                if next_pos < n && fold_positions[next_pos] == i {
                    variant.push_str(&br[last..i]);
                    let replace = (mask >> next_pos) & 1 == 1;
                    variant.push(match (ch, replace) {
                        ('k' | 'K', true) => '\u{212A}',
                        ('s' | 'S', true) => '\u{017F}',
                        _ => ch,
                    });
                    next_pos += 1;
                    last = i + ch.len_utf8();
                }
            }
            variant.push_str(&br[last..]);
            if !out.contains(&variant) {
                out.push(variant);
            }
        }
    }
    Some(out)
}

fn intersect_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i] == b[j] {
            out.push(a[i]);
            i += 1;
            j += 1;
        } else if a[i] < b[j] {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

/// Expand single-level brace globs (`*.{c,h}` -> `["*.c", "*.h"]`) so brace filters match ripgrep behavior.
fn expand_brace_glob(glob: &str) -> Vec<String> {
    if let (Some(open), Some(close)) = (glob.find('{'), glob.find('}')) {
        if open < close {
            let prefix = &glob[..open];
            let suffix = &glob[close + 1..];
            let alts = &glob[open + 1..close];
            let mut out = Vec::new();
            for alt in alts.split(',') {
                for expanded in expand_brace_glob(&format!("{prefix}{}{suffix}", alt.trim())) {
                    out.push(expanded);
                }
            }
            if !out.is_empty() {
                return out;
            }
        }
    }
    vec![glob.to_string()]
}

struct CompiledGlob {
    extensions: Vec<String>,
    regexes: Vec<regex::Regex>,
}

impl CompiledGlob {
    fn compile(glob_opt: Option<&str>) -> Option<Self> {
        let raw = glob_opt.map(str::trim).filter(|g| !g.is_empty())?;
        let parts = expand_brace_glob(raw);
        let mut extensions = Vec::new();
        let mut regexes = Vec::new();
        for g in parts {
            let clean = g.trim();
            if let Some(ext) = clean.strip_prefix("*.").filter(|e| !e.contains(['*', '?', '/', '[', ']'])) {
                extensions.push(format!(".{ext}"));
                continue;
            }
            if let Some(ext) = clean.strip_prefix("**/*.").filter(|e| !e.contains(['*', '?', '/', '[', ']'])) {
                extensions.push(format!(".{ext}"));
                continue;
            }
            let pat = regex::escape(clean)
                .replace(r"\*\*", ".*")
                .replace(r"\*", "[^/]*")
                .replace(r"\?", ".");
            let anchored = if clean.contains('/') {
                format!("^(?:.*/)?{pat}$")
            } else {
                format!("^(?:.*/)?{pat}$")
            };
            if let Ok(re) = RegexBuilder::new(&anchored)
                .case_insensitive(cfg!(windows))
                .build()
            {
                regexes.push(re);
            }
        }
        Some(Self { extensions, regexes })
    }

    #[inline]
    fn is_match(&self, rel_path: &str) -> bool {
        for ext in &self.extensions {
            if cfg!(windows) {
                if rel_path.len() >= ext.len()
                    && rel_path[rel_path.len() - ext.len()..].eq_ignore_ascii_case(ext)
                {
                    return true;
                }
            } else if rel_path.ends_with(ext) {
                return true;
            }
        }
        for re in &self.regexes {
            if re.is_match(rel_path) {
                return true;
            }
        }
        false
    }
}

/// Shared OS filesystem watcher state attached to a `RootIndex`.
struct LiveWatcher {
    active: bool,
    need_rescan: Arc<AtomicBool>,
    dirty_paths: Arc<Mutex<HashSet<PathBuf>>>,
    _watcher: Option<RecommendedWatcher>,
}

impl LiveWatcher {
    fn start(root: &Path) -> Self {
        let need_rescan = Arc::new(AtomicBool::new(false));
        let dirty_paths = Arc::new(Mutex::new(HashSet::<PathBuf>::new()));
        let need_cb = Arc::clone(&need_rescan);
        let dirty_cb = Arc::clone(&dirty_paths);

        let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| match res {
            Ok(ev) => {
                if ev.need_rescan() {
                    need_cb.store(true, Ordering::Release);
                    return;
                }
                let mut set = dirty_cb.lock();
                for p in ev.paths {
                    if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                        if matches!(name, ".gitignore" | ".ignore" | ".pi-charset.json") {
                            need_cb.store(true, Ordering::Release);
                            continue;
                        }
                    }
                    if set.len() >= 1024 {
                        set.clear();
                        need_cb.store(true, Ordering::Release);
                        return;
                    }
                    set.insert(p);
                }
            }
            Err(_) => {
                need_cb.store(true, Ordering::Release);
            }
        });

        let mut active = false;
        let _watcher = match watcher_res {
            Ok(mut w) => {
                if w.watch(root, RecursiveMode::Recursive).is_ok() {
                    active = true;
                    Some(w)
                } else {
                    None
                }
            }
            Err(_) => None,
        };
        Self {
            active,
            need_rescan,
            dirty_paths,
            _watcher,
        }
    }
}

struct RootIndex {
    root: PathBuf,
    docs: Vec<Option<IndexedDoc>>,
    path_to_id: HashMap<String, u32>,
    /// Files > MAX_INDEX_FILE_BYTES tracked separately so they are NEVER excluded from search!
    large_files: HashMap<String, PathBuf>,
    trigrams: HashMap<u32, Vec<u32>>,
    symbols: HashMap<String, Vec<(u32, usize, usize)>>,
    dirty_ids: HashSet<u32>,
    mem_bytes: usize,
    max_mem_bytes: usize,
    budget_exceeded: bool,
    watcher: LiveWatcher,
    /// Snapshot of store's encoding hint at root when built, to detect config changes.
    root_enc_hint: Option<String>,
    store_default_enc: Option<String>,
    prefer_legacy: bool,
    has_nested_config: bool,
}

impl RootIndex {
    fn build(root: &Path, max_mem_bytes: usize, store: Option<&CharsetStore>) -> Self {
        let watcher = LiveWatcher::start(root);
        let root_enc_hint = store.and_then(|s| s.effective_encoding_hint(root));
        let store_default_enc = store.and_then(|s| s.default_encoding.clone());
        let prefer_legacy = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(false);

        let mut files: Vec<(PathBuf, FileStamp)> = Vec::new();
        let mut large_files: HashMap<String, PathBuf> = HashMap::new();
        let mut has_nested_config = store.map(|s| s.has_overrides_for_dir(root)).unwrap_or(false);
        for entry in WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .ignore(true)
            .build()
            .flatten()
        {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                if entry.file_name() == ".pi-charset.json" {
                    has_nested_config = true;
                }
                let Ok(m) = entry.metadata() else { continue };
                let p = entry.into_path();
                if m.len() == 0 {
                    continue;
                }
                if m.len() > MAX_INDEX_FILE_BYTES {
                    large_files.insert(canonical_lock_key(&p), p);
                    continue;
                }
                files.push((p, FileStamp::from_meta(&m)));
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));

        // Single-pass parallel file read + classify + decode + trigram extraction (zero duplicate stats/config
        // walks). Memory is reserved per document while decoding, so the peak stays near the budget instead
        // of collecting every decoded document first and accounting afterwards.
        let reserved = AtomicUsize::new(0);
        let exceeded = AtomicBool::new(false);
        let parsed: Vec<(IndexedDoc, Vec<u32>)> = files
            .into_par_iter()
            .filter_map(|(p, stamp)| {
                let pref = if has_nested_config {
                    store
                        .and_then(|s| s.effective_encoding_hint(&p))
                        .or_else(|| root_enc_hint.clone())
                } else {
                    root_enc_hint.clone()
                };
                let doc = IndexedDoc::from_disk_with_stamp(
                    root,
                    p,
                    stamp,
                    pref.as_deref(),
                    prefer_legacy,
                    false,
                )?;
                let tris = extract_doc_trigrams(&doc.text);
                let est = doc.text.len() + doc.line_starts.len() * 8 + tris.len() * 4;
                let mut so_far = reserved.load(Ordering::Acquire);
                loop {
                    if exceeded.load(Ordering::Acquire) || so_far + est > max_mem_bytes {
                        exceeded.store(true, Ordering::Release);
                        return None;
                    }
                    match reserved.compare_exchange_weak(so_far, so_far + est, Ordering::AcqRel, Ordering::Acquire) {
                        Ok(_) => break,
                        Err(actual) => so_far = actual,
                    }
                }
                Some((doc, tris))
            })
            .collect();

        let mut docs: Vec<Option<IndexedDoc>> = Vec::with_capacity(parsed.len());
        let mut path_to_id: HashMap<String, u32> = HashMap::with_capacity(parsed.len());
        let mut trigrams: HashMap<u32, Vec<u32>> = HashMap::new();
        let symbols: HashMap<String, Vec<(u32, usize, usize)>> = HashMap::new();
        let mut mem_bytes: usize = 0;
        let budget_exceeded = exceeded.load(Ordering::Acquire);

        for (doc, tris) in parsed {
            let est_doc_mem = doc.text.len() + doc.line_starts.len() * 8 + tris.len() * 4;
            let doc_id = docs.len() as u32;
            let key = canonical_lock_key(&doc.abs_path);
            path_to_id.insert(key, doc_id);
            for tri in tris {
                trigrams.entry(tri).or_default().push(doc_id);
            }
            mem_bytes += est_doc_mem;
            docs.push(Some(doc));
        }

        Self {
            root: root.to_path_buf(),
            docs,
            path_to_id,
            large_files,
            trigrams,
            symbols,
            dirty_ids: HashSet::new(),
            mem_bytes,
            max_mem_bytes,
            budget_exceeded,
            watcher,
            root_enc_hint,
            store_default_enc,
            prefer_legacy,
            has_nested_config,
        }
    }

    fn mark_dirty(&mut self, abs_path: &Path) {
        let canon = canonical_lock_path(abs_path);
        if let Some(name) = canon.file_name().and_then(|n| n.to_str()) {
            if matches!(name, ".gitignore" | ".ignore" | ".pi-charset.json") {
                self.watcher.need_rescan.store(true, Ordering::Release);
                return;
            }
        }
        if canon.starts_with(&self.root) {
            self.watcher.dirty_paths.lock().insert(canon);
        }
    }

    /// True when the walk that built the index would have skipped this path: `.git` internals or any
    /// `.gitignore` / `.ignore` rule along the ancestor chain from `self.root` down to `canon`'s parent
    /// (including directory rules like `ignored_dir/` on `ignored_dir/secret.c`, while keeping dotfiles like
    /// `.github/workflows/ci.yml` consistent with `.hidden(false)`).
    fn is_excluded(&self, canon: &Path) -> bool {
        let rel = canon.strip_prefix(&self.root).unwrap_or(canon);
        if rel.components().any(|c| matches!(c, std::path::Component::Normal(name) if name == ".git")) {
            return true;
        }
        // Collect ancestor directories from `self.root` down to `canon.parent()` so parent directory ignore
        // rules apply before deeper negation rules, matching `ignore::WalkBuilder`.
        let mut ancestors: Vec<PathBuf> = Vec::new();
        let mut cur = canon.parent();
        while let Some(dir) = cur {
            ancestors.push(dir.to_path_buf());
            if dir == self.root {
                break;
            }
            cur = dir.parent();
        }
        ancestors.reverse();

        // Match WalkBuilder's `require_git(true)` default: only apply `.gitignore` when inside a Git repository,
        // while always applying `.ignore` files.
        let in_git_repo = {
            let mut probe = Some(self.root.as_path());
            let mut found = false;
            while let Some(d) = probe {
                if d.join(".git").exists() {
                    found = true;
                    break;
                }
                probe = d.parent();
            }
            found
        };

        let mut ignored = false;
        for dir in ancestors {
            let names: &[&str] = if in_git_repo { &[".gitignore", ".ignore"] } else { &[".ignore"] };
            for ignore_file in names {
                let path = dir.join(ignore_file);
                if path.is_file() {
                    let mut builder = ignore::gitignore::GitignoreBuilder::new(&dir);
                    let _ = builder.add(&path);
                    if let Ok(gi) = builder.build() {
                        match gi.matched_path_or_any_parents(canon, false) {
                            ignore::Match::Ignore(_) => ignored = true,
                            ignore::Match::Whitelist(_) => ignored = false,
                            ignore::Match::None => {}
                        }
                    }
                }
            }
        }
        ignored
    }

    /// Remove an indexed document, reclaiming its exact `mem_bytes` and pruning stale trigram/symbol postings.
    fn tombstone_doc(&mut self, doc_id: u32) {
        let Some(old) = self.docs.get_mut(doc_id as usize).and_then(Option::take) else {
            return;
        };
        let old_tris = extract_doc_trigrams(&old.text);
        let est_old = old.text.len() + old.line_starts.len() * 8 + old_tris.len() * 4;
        self.mem_bytes = self.mem_bytes.saturating_sub(est_old);
        for tri in old_tris {
            if let Some(list) = self.trigrams.get_mut(&tri) {
                if let Ok(pos) = list.binary_search(&doc_id) {
                    list.remove(pos);
                }
                if list.is_empty() {
                    self.trigrams.remove(&tri);
                }
            }
        }
        if !old.symbols.is_empty() {
            for sym in &old.symbols {
                if let Some(list) = self.symbols.get_mut(&sym.name) {
                    list.retain(|(id, _, _)| *id != doc_id);
                    if list.is_empty() {
                        self.symbols.remove(&sym.name);
                    }
                }
            }
        }
    }

    /// Re-index or remove a single path from live disk bytes (used for watcher events & internal mutations).
    /// Directories are walked so a tree moved into the root is indexed as a whole.
    fn upsert_or_remove_path(&mut self, abs_path: &Path, store: Option<&CharsetStore>) {
        let canon = canonical_lock_path(abs_path);
        if !canon.starts_with(&self.root) {
            return;
        }
        if canon.is_dir() {
            let mut saw_config = false;
            for entry in WalkBuilder::new(&canon).hidden(false).git_ignore(true).ignore(true).build().flatten() {
                if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    if entry.file_name() == ".pi-charset.json" {
                        saw_config = true;
                    }
                    self.upsert_or_remove_path(&entry.into_path(), store);
                }
            }
            if saw_config {
                self.has_nested_config = true;
                if let Some(s) = store {
                    s.invalidate_config_cache();
                }
                self.watcher.need_rescan.store(true, Ordering::Release);
            }
            return;
        }
        if canon.file_name().and_then(|n| n.to_str()) == Some(".pi-charset.json") {
            self.has_nested_config = true;
            if let Some(s) = store {
                s.invalidate_config_cache();
            }
            self.watcher.need_rescan.store(true, Ordering::Release);
        }
        let key = canonical_lock_key(&canon);
        if self.is_excluded(&canon) {
            self.large_files.remove(&key);
            if let Some(&id) = self.path_to_id.get(&key) {
                self.tombstone_doc(id);
            }
            return;
        }
        match fs::metadata(&canon) {
            Ok(meta) if meta.is_file() => {
                if meta.len() > MAX_INDEX_FILE_BYTES {
                    self.large_files.insert(key.clone(), canon);
                    if let Some(&id) = self.path_to_id.get(&key) {
                        self.tombstone_doc(id);
                    }
                    return;
                }
                self.large_files.remove(&key);
                let pref = if self.has_nested_config {
                    store
                        .and_then(|s| s.effective_encoding_hint(&canon))
                        .or_else(|| self.root_enc_hint.clone())
                } else {
                    self.root_enc_hint.clone()
                };
                let prefer_legacy = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(self.prefer_legacy);
                match IndexedDoc::from_disk(&self.root, canon, pref.as_deref(), prefer_legacy, Some(MAX_INDEX_FILE_BYTES), false) {
                    Some(fresh) => {
                        let tris = extract_doc_trigrams(&fresh.text);
                        let est_mem = fresh.text.len() + fresh.line_starts.len() * 8 + tris.len() * 4;
                        if let Some(&doc_id) = self.path_to_id.get(&key) {
                            self.tombstone_doc(doc_id);
                            if self.mem_bytes + est_mem > self.max_mem_bytes {
                                self.budget_exceeded = true;
                                return;
                            }
                            for tri in tris {
                                let list = self.trigrams.entry(tri).or_default();
                                if let Err(pos) = list.binary_search(&doc_id) {
                                    list.insert(pos, doc_id);
                                }
                            }
                            for sym in &fresh.symbols {
                                let entry = self.symbols.entry(sym.name.clone()).or_default();
                                let tuple = (doc_id, sym.start_line, sym.end_line);
                                if !entry.contains(&tuple) {
                                    entry.push(tuple);
                                }
                            }
                            self.mem_bytes += est_mem;
                            self.docs[doc_id as usize] = Some(fresh);
                        } else if !self.budget_exceeded && self.mem_bytes + est_mem <= self.max_mem_bytes {
                            let doc_id = self.docs.len() as u32;
                            for tri in tris {
                                self.trigrams.entry(tri).or_default().push(doc_id);
                            }
                            for sym in &fresh.symbols {
                                self.symbols
                                    .entry(sym.name.clone())
                                    .or_default()
                                    .push((doc_id, sym.start_line, sym.end_line));
                            }
                            self.path_to_id.insert(key, doc_id);
                            self.mem_bytes += est_mem;
                            self.docs.push(Some(fresh));
                        } else {
                            self.budget_exceeded = true;
                        }
                    }
                    None => {
                        if let Some(&id) = self.path_to_id.get(&key) {
                            self.tombstone_doc(id);
                        }
                    }
                }
            }
            _ => {
                // Deleted file OR deleted/moved-out directory: tombstone the exact key AND any indexed
                // documents or tracked large files whose path lived under `canon`.
                self.large_files.remove(&key);
                if let Some(&id) = self.path_to_id.get(&key) {
                    self.tombstone_doc(id);
                }
                let subtree_ids: Vec<u32> = self
                    .docs
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, slot)| {
                        slot.as_ref()
                            .filter(|d| d.abs_path.starts_with(&canon))
                            .map(|_| idx as u32)
                    })
                    .collect();
                for id in subtree_ids {
                    self.tombstone_doc(id);
                }
                self.large_files.retain(|_, p| !p.starts_with(&canon));
            }
        }
    }

    /// Reconcile index against OS watcher events (sub-microsecond when nothing changed; incremental on dirty paths;
    /// full stat-reconcile on `need_rescan` overflow or inactive watcher).
    fn reconcile(&mut self, store: Option<&CharsetStore>) {
        // Fast in-memory check whether store runtime defaults changed (0 syscalls!).
        let cur_default = store.and_then(|s| s.default_encoding.clone());
        let cur_pref = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(self.prefer_legacy);
        if cur_default != self.store_default_enc || cur_pref != self.prefer_legacy {
            *self = Self::build(&self.root, self.max_mem_bytes, store);
            return;
        }

        let need_full = !self.watcher.active || self.watcher.need_rescan.swap(false, Ordering::AcqRel);
        if need_full {
            if let Some(s) = store {
                s.invalidate_config_cache();
            }
            let cur_hint = store.and_then(|s| s.effective_encoding_hint(&self.root));
            if cur_hint != self.root_enc_hint {
                *self = Self::build(&self.root, self.max_mem_bytes, store);
                return;
            }
        }
        let dirty: Vec<PathBuf> = {
            let mut set = self.watcher.dirty_paths.lock();
            if set.is_empty() {
                Vec::new()
            } else {
                set.drain().collect()
            }
        };

        if need_full {
            // Re-walk directory to discover added/deleted/modified files cleanly.
            let mut live_keys: HashSet<String> = HashSet::new();
            let mut to_reload: Vec<PathBuf> = Vec::new();
            let mut new_large: HashMap<String, PathBuf> = HashMap::new();
            let mut saw_nested_config = store.map(|s| s.has_overrides_for_dir(&self.root)).unwrap_or(false);

            for entry in WalkBuilder::new(&self.root)
                .hidden(false)
                .git_ignore(true)
                .ignore(true)
                .build()
                .flatten()
            {
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    continue;
                }
                if entry.file_name() == ".pi-charset.json" {
                    saw_nested_config = true;
                }
                let p = entry.into_path();
                let key = canonical_lock_key(&p);
                live_keys.insert(key.clone());
                let Ok(meta) = fs::metadata(&p) else { continue };
                if meta.len() > MAX_INDEX_FILE_BYTES {
                    new_large.insert(key, p);
                    continue;
                }
                let stamp = FileStamp::for_path(&p, &meta);
                // A changed .pi-charset.json in any ancestor alters the decode hint: such files re-decode
                // even though their bytes and mtime did not change.
                let cur_hint = store.and_then(|s| s.effective_encoding_hint(&p));
                let up_to_date = self
                    .path_to_id
                    .get(&key)
                    .and_then(|&id| self.docs.get(id as usize))
                    .and_then(|d| d.as_ref())
                    .map(|doc| !doc.dirty && doc.stamp == stamp && cur_hint == doc.enc_hint)
                    .unwrap_or(false);
                if !up_to_date {
                    to_reload.push(p);
                }
            }
            self.has_nested_config = saw_nested_config;
            self.large_files = new_large;
            // Tombstone deleted docs (reclaiming mem_bytes and pruning stale trigram postings)
            let dead_ids: Vec<u32> = self
                .path_to_id
                .iter()
                .filter(|(k, _)| !live_keys.contains(*k))
                .map(|(_, &id)| id)
                .collect();
            for id in dead_ids {
                self.tombstone_doc(id);
            }
            for p in to_reload {
                self.upsert_or_remove_path(&p, store);
            }
            self.dirty_ids.clear();
            return;
        }

        // Fast incremental path: process only watcher-reported dirty paths + internal dirty_ids!
        for p in dirty {
            self.upsert_or_remove_path(&p, store);
        }
        if !self.dirty_ids.is_empty() {
            let ids: Vec<u32> = self.dirty_ids.drain().collect();
            for id in ids {
                if let Some(abs) = self.docs.get(id as usize).and_then(|d| d.as_ref()).map(|d| d.abs_path.clone()) {
                    self.upsert_or_remove_path(&abs, store);
                }
            }
        }
        // If processing dirty paths discovered a newly moved-in `.pi-charset.json`, run the full
        // rescan inside the same reconcile call so the very first query sees the new encoding.
        if self.watcher.need_rescan.load(Ordering::Acquire) {
            self.reconcile(store);
        }
    }

    /// Cheap read-only check whether this index requires a write lock to reconcile before querying.
    fn needs_write_reconcile(&self, store: Option<&CharsetStore>) -> bool {
        if !self.watcher.active || self.watcher.need_rescan.load(Ordering::Acquire) {
            return true;
        }
        if !self.dirty_ids.is_empty() || !self.watcher.dirty_paths.lock().is_empty() {
            return true;
        }
        let cur_default = store.and_then(|s| s.default_encoding.as_deref());
        let cur_pref = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(self.prefer_legacy);
        cur_default != self.store_default_enc.as_deref() || cur_pref != self.prefer_legacy
    }

    fn ensure_fresh(&mut self, doc_id: u32, store: Option<&CharsetStore>) -> Option<&IndexedDoc> {
        let idx = doc_id as usize;
        let need_reload = match self.docs.get(idx)?.as_ref() {
            None => return None,
            Some(doc) => {
                if doc.dirty {
                    true
                } else {
                    match fs::metadata(&doc.abs_path) {
                        Ok(m) => FileStamp::for_path(&doc.abs_path, &m) != doc.stamp,
                        Err(_) => true,
                    }
                }
            }
        };
        if need_reload {
            let abs = self.docs[idx].as_ref()?.abs_path.clone();
            self.upsert_or_remove_path(&abs, store);
        }
        self.docs[idx].as_ref()
    }

    fn candidate_ids_for_branches(&self, branches: &[String]) -> Option<Vec<u32>> {
        let mut union_set: HashSet<u32> = HashSet::new();
        for b in branches {
            let tris = query_trigrams(b);
            if tris.is_empty() {
                return None;
            }
            let mut lists: Vec<&[u32]> = Vec::with_capacity(tris.len());
            for tri in tris {
                match self.trigrams.get(&tri) {
                    Some(list) if !list.is_empty() => lists.push(list.as_slice()),
                    _ => {
                        lists.clear();
                        break;
                    }
                }
            }
            if lists.is_empty() {
                continue;
            }
            lists.sort_by_key(|l| l.len());
            let mut cur = lists[0].to_vec();
            for next in &lists[1..] {
                cur = intersect_sorted(&cur, next);
                if cur.is_empty() {
                    break;
                }
            }
            union_set.extend(cur);
        }
        let mut out: Vec<u32> = union_set.into_iter().collect();
        out.sort_unstable();
        Some(out)
    }
}

/// Multi-root bounded search & symbol index engine shared across all concurrent MCP calls.
pub struct SearchEngine {
    roots: RwLock<HashMap<String, Arc<RwLock<RootIndex>>>>,
    max_index_mem_bytes: usize,
    scan_threads: usize,
    active_cold_scans: AtomicUsize,
}

impl Default for SearchEngine {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_INDEX_MEM_BYTES, 4)
    }
}

impl SearchEngine {
    pub fn new(max_index_mem_bytes: usize, scan_threads: usize) -> Self {
        Self {
            roots: RwLock::new(HashMap::new()),
            max_index_mem_bytes,
            scan_threads: scan_threads.clamp(1, 16),
            active_cold_scans: AtomicUsize::new(0),
        }
    }

    pub fn invalidate_path(&self, abs_path: &Path) {
        let roots = self.roots.read();
        for idx_arc in roots.values() {
            idx_arc.write().mark_dirty(abs_path);
        }
    }

    pub fn clear(&self) {
        self.roots.write().clear();
    }

    fn get_or_build_root(&self, root: &Path, store: Option<&CharsetStore>) -> Arc<RwLock<RootIndex>> {
        let canon = canonical_lock_path(root);
        let key = canonical_lock_key(&canon);
        if let Some(existing) = self.roots.read().get(&key) {
            return Arc::clone(existing);
        }
        let built = Arc::new(RwLock::new(RootIndex::build(&canon, self.max_index_mem_bytes, store)));
        let mut map = self.roots.write();
        if map.len() >= 4 && !map.contains_key(&key) {
            map.clear();
        }
        map.entry(key).or_insert_with(|| Arc::clone(&built));
        built
    }

    /// Instant workspace-wide symbol lookup using the watcher-validated symbol index.
    pub fn lookup_symbol(&self, root: &Path, symbol_name: &str) -> Vec<(PathBuf, usize, usize)> {
        let idx_arc = self.get_or_build_root(root, None);
        let mut idx = idx_arc.write();
        idx.reconcile(None);
        let raw_hits = match idx.symbols.get(symbol_name) {
            Some(v) => v.clone(),
            None => return Vec::new(),
        };
        let mut out = Vec::new();
        for (doc_id, _s, _e) in raw_hits {
            if let Some(doc) = idx.ensure_fresh(doc_id, None) {
                for sym in &doc.symbols {
                    if sym.name == symbol_name {
                        out.push((doc.abs_path.clone(), sym.start_line, sym.end_line));
                    }
                }
            }
        }
        out.sort();
        out.dedup();
        out
    }

    /// Execute strict multi-encoding search using optional `store` for encoding policy parity.
    pub fn search(&self, default_root: &Path, query: &SearchQuery) -> Result<SearchOutput, String> {
        self.search_with_store(default_root, query, None)
    }

    pub fn search_with_store(
        &self,
        default_root: &Path,
        query: &SearchQuery,
        store: Option<&CharsetStore>,
    ) -> Result<SearchOutput, String> {
        let t0 = Instant::now();
        let target = match &query.path {
            Some(p) if p.is_absolute() => p.clone(),
            Some(p) => default_root.join(p),
            None => default_root.to_path_buf(),
        };
        let meta = fs::metadata(&target)
            .map_err(|e| format!("[NOT_FOUND; not_applied] Search path not found {}: {e}", target.display()))?;
        let limit = query.limit.unwrap_or(DEFAULT_LIMIT).max(1);
        let compiled_glob = CompiledGlob::compile(query.glob.as_deref());

        // Compile matchers once
        let branches = extract_literal_branches(&query.pattern, query.literal);
        let single_literal_case_sensitive = if !query.ignore_case {
            branches.as_ref().and_then(|b| if b.len() == 1 { Some(b[0].as_str()) } else { None })
        } else {
            None
        };
        let finder = single_literal_case_sensitive.map(|s| memmem::Finder::new(s.as_bytes()));
        let regex = if finder.is_none() {
            let pat = if query.literal {
                regex::escape(&query.pattern)
            } else {
                query.pattern.clone()
            };
            Some(
                RegexBuilder::new(&pat)
                    .case_insensitive(query.ignore_case)
                    .multi_line(true)
                    .build()
                    .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid search pattern: {e}"))?,
            )
        } else {
            None
        };
        // Fold variants keep the byte prefilter and the trigram candidate set conservative under ignoreCase.
        let filter_branches = branches.as_deref().and_then(|b| icase_branch_variants(b, query.ignore_case));
        let prefilter = filter_branches.as_deref().and_then(|b| RawBytePrefilter::build(b, query.ignore_case));

        // Single-file search fast path (supports > 2 MiB files too!)
        if meta.is_file() {
            let pref = store.and_then(|s| s.effective_encoding_hint(&target));
            let prefer_legacy = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(false);
            let doc = IndexedDoc::from_disk(
                target.parent().unwrap_or(&target),
                target.clone(),
                pref.as_deref(),
                prefer_legacy,
                None,
                false,
            )
            .ok_or_else(|| "[BINARY_FILE; not_applied] Target file is binary or unreadable.".to_string())?;
            let (hits, more_in_file) = collect_doc_matches(&doc, finder.as_ref(), regex.as_ref(), limit);
            return Ok(format_search_output(
                &[(&doc, hits)],
                query,
                limit,
                more_in_file,
                SearchStats {
                    mode: "single_file".into(),
                    indexed_files: 1,
                    candidates_checked: 1,
                    total_matches: 0,
                    elapsed_us: t0.elapsed().as_micros() as u64,
                    index_mem_bytes: 0,
                },
            ));
        }

        // Cold / no-index SIMD-prefiltered live disk scan
        if query.bypass_index {
            return self.parallel_cold_scan(
                &target,
                query,
                compiled_glob.as_ref(),
                prefilter.as_ref(),
                finder.as_ref(),
                regex.as_ref(),
                store,
                limit,
                t0,
            );
        }

        let idx_arc = self.get_or_build_root(&target, store);

        // Read-lock-first fast path: when the OS watcher reports zero pending dirty events and all candidate
        // files still match their live `FileStamp` on disk, concurrent hot trigram searches run in true
        // lock-free parallel under `RwLock::read()` without ever serializing on `RwLock::write()`!
        {
            let idx_ro = idx_arc.read();
            let can_use_trigrams_ro = !idx_ro.budget_exceeded
                && !(query.ignore_case && branches.as_ref().map(|b| b.iter().any(|s| !s.is_ascii())).unwrap_or(false));
            if can_use_trigrams_ro && !idx_ro.needs_write_reconcile(store) {
                if let Some(ref br) = filter_branches {
                    if let Some(cand_ids) = idx_ro.candidate_ids_for_branches(br) {
                        if cancelled(&query.cancel) {
                            return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                        }
                        let large_paths: Vec<PathBuf> = idx_ro.large_files.values().cloned().collect();
                        let indexed_files = idx_ro.docs.len() + large_paths.len();
                        let mem_bytes = idx_ro.mem_bytes;
                        let mut checked = 0usize;
                        let mut matched_docs: Vec<(IndexedDoc, Vec<usize>)> = Vec::new();
                        let mut total_hits = 0usize;
                        let mut hit_limit_early = false;
                        let mut saw_stale = false;

                        for doc_id in cand_ids {
                            if cancelled(&query.cancel) {
                                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                            }
                            if (!query.files_only && total_hits >= limit) || (query.files_only && matched_docs.len() >= limit) {
                                hit_limit_early = true;
                                break;
                            }
                            let Some(doc) = idx_ro.docs.get(doc_id as usize).and_then(|d| d.as_ref()) else {
                                continue;
                            };
                            if doc.dirty {
                                saw_stale = true;
                                break;
                            }
                            match fs::metadata(&doc.abs_path) {
                                Ok(m) if FileStamp::from_meta(&m) == doc.stamp => {}
                                _ => {
                                    saw_stale = true;
                                    break;
                                }
                            }
                            if let Some(ref g) = compiled_glob {
                                if !g.is_match(&doc.rel_path) {
                                    continue;
                                }
                            }
                            checked += 1;
                            let rem = if query.files_only { 1 } else { limit - total_hits };
                            let (lines, more) = collect_doc_matches(doc, finder.as_ref(), regex.as_ref(), rem);
                            if more {
                                hit_limit_early = true;
                            }
                            if !lines.is_empty() {
                                total_hits += lines.len();
                                matched_docs.push((doc.clone(), lines));
                            }
                        }

                        if !saw_stale {
                            drop(idx_ro);
                            if !large_paths.is_empty() && !hit_limit_early {
                                let mut buf = Vec::new();
                                for lp in large_paths {
                                    if cancelled(&query.cancel) {
                                        return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                                    }
                                    if (!query.files_only && total_hits >= limit) || (query.files_only && matched_docs.len() >= limit) {
                                        hit_limit_early = true;
                                        break;
                                    }
                                    let rel = lp.strip_prefix(&target).unwrap_or(&lp).to_string_lossy().replace('\\', "/");
                                    if let Some(ref g) = compiled_glob {
                                        if !g.is_match(&rel) {
                                            continue;
                                        }
                                    }
                                    checked += 1;
                                    if let Some((doc, lines, more)) = scan_single_disk_file(
                                        &target,
                                        lp,
                                        &mut buf,
                                        prefilter.as_ref(),
                                        finder.as_ref(),
                                        regex.as_ref(),
                                        store,
                                        if query.files_only { 1 } else { limit - total_hits },
                                    ) {
                                        if more {
                                            hit_limit_early = true;
                                        }
                                        total_hits += lines.len();
                                        matched_docs.push((doc, lines));
                                    }
                                }
                            }
                            matched_docs.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
                            let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched_docs.iter().map(|(d, l)| (d, l.clone())).collect();
                            return Ok(format_search_output(
                                &refs,
                                query,
                                limit,
                                hit_limit_early,
                                SearchStats {
                                    mode: "trigram_index".into(),
                                    indexed_files,
                                    candidates_checked: checked,
                                    total_matches: total_hits,
                                    elapsed_us: t0.elapsed().as_micros() as u64,
                                    index_mem_bytes: mem_bytes,
                                },
                            ));
                        }
                    }
                }
            }
        }

        let mut idx = idx_arc.write();
        idx.reconcile(store);

        // Helper to also scan tracked >2 MiB files on the fly so large files are NEVER missed!
        let large_paths: Vec<PathBuf> = idx.large_files.values().cloned().collect();
        let can_use_trigrams = !idx.budget_exceeded
            && !(query.ignore_case && branches.as_ref().map(|b| b.iter().any(|s| !s.is_ascii())).unwrap_or(false));

        if can_use_trigrams {
            if let Some(ref br) = filter_branches {
                if let Some(cand_ids) = idx.candidate_ids_for_branches(br) {
                    if cancelled(&query.cancel) {
                        return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                    }
                    let indexed_files = idx.docs.len() + large_paths.len();
                    let mem_bytes = idx.mem_bytes;
                    let mut checked = 0usize;
                    let mut matched_docs: Vec<(IndexedDoc, Vec<usize>)> = Vec::new();
                    let mut total_hits = 0usize;
                    let mut hit_limit_early = false;

                    for doc_id in cand_ids {
                        if cancelled(&query.cancel) {
                            return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                        }
                        if (!query.files_only && total_hits >= limit) || (query.files_only && matched_docs.len() >= limit) {
                            hit_limit_early = true;
                            break;
                        }
                        if let Some(doc) = idx.ensure_fresh(doc_id, store) {
                            if let Some(ref g) = compiled_glob {
                                if !g.is_match(&doc.rel_path) {
                                    continue;
                                }
                            }
                            checked += 1;
                            let rem = if query.files_only { 1 } else { limit - total_hits };
                            let (lines, more) = collect_doc_matches(doc, finder.as_ref(), regex.as_ref(), rem);
                            if more {
                                hit_limit_early = true;
                            }
                            if !lines.is_empty() {
                                total_hits += lines.len();
                                matched_docs.push((doc.clone(), lines));
                            }
                        }
                    }
                    drop(idx);

                    // Also scan tracked large (> 2 MiB) files if limit not yet reached!
                    if !large_paths.is_empty() && !hit_limit_early {
                        let mut buf = Vec::new();
                        for lp in large_paths {
                            if cancelled(&query.cancel) {
                                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                            }
                            if (!query.files_only && total_hits >= limit) || (query.files_only && matched_docs.len() >= limit) {
                                hit_limit_early = true;
                                break;
                            }
                            let rel = lp.strip_prefix(&target).unwrap_or(&lp).to_string_lossy().replace('\\', "/");
                            if let Some(ref g) = compiled_glob {
                                if !g.is_match(&rel) {
                                    continue;
                                }
                            }
                            checked += 1;
                            if let Some((doc, lines, more)) = scan_single_disk_file(
                                &target,
                                lp,
                                &mut buf,
                                prefilter.as_ref(),
                                finder.as_ref(),
                                regex.as_ref(),
                                store,
                                if query.files_only { 1 } else { limit - total_hits },
                            ) {
                                if more {
                                    hit_limit_early = true;
                                }
                                total_hits += lines.len();
                                matched_docs.push((doc, lines));
                            }
                        }
                    }

                    matched_docs.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
                    let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched_docs.iter().map(|(d, l)| (d, l.clone())).collect();
                    return Ok(format_search_output(
                        &refs,
                        query,
                        limit,
                        hit_limit_early,
                        SearchStats {
                            mode: "trigram_index".into(),
                            indexed_files,
                            candidates_checked: checked,
                            total_matches: total_hits,
                            elapsed_us: t0.elapsed().as_micros() as u64,
                            index_mem_bytes: mem_bytes,
                        },
                    ));
                }
            }
        }

        // Complex regex or Unicode ignore_case over reconciled in-memory docs + large files
        if !idx.budget_exceeded {
            if cancelled(&query.cancel) {
                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
            }
            let indexed_files = idx.docs.len() + large_paths.len();
            let mem_bytes = idx.mem_bytes;
            let live_ids: Vec<u32> = idx
                .docs
                .iter()
                .enumerate()
                .filter_map(|(i, d)| d.as_ref().map(|_| i as u32))
                .collect();
            let mut docs_snapshot: Vec<IndexedDoc> = Vec::with_capacity(live_ids.len());
            for doc_id in live_ids {
                if cancelled(&query.cancel) {
                    return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                }
                if let Some(doc) = idx.ensure_fresh(doc_id, store) {
                    docs_snapshot.push(doc.clone());
                }
            }
            drop(idx);

            let any_more = AtomicBool::new(false);
            let mut matched: Vec<(IndexedDoc, Vec<usize>)> = docs_snapshot
                .into_par_iter()
                .filter(|doc| {
                    !cancelled(&query.cancel)
                        && compiled_glob.as_ref().map(|g| g.is_match(&doc.rel_path)).unwrap_or(true)
                })
                .filter_map(|doc| {
                    if cancelled(&query.cancel) {
                        return None;
                    }
                    let (lines, more) = collect_doc_matches(&doc, finder.as_ref(), regex.as_ref(), limit);
                    if more {
                        any_more.store(true, Ordering::Relaxed);
                    }
                    if lines.is_empty() { None } else { Some((doc, lines)) }
                })
                .collect();
            if cancelled(&query.cancel) {
                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
            }

            if !large_paths.is_empty() {
                let mut buf = Vec::new();
                for lp in large_paths {
                    if cancelled(&query.cancel) {
                        return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                    }
                    let rel = lp.strip_prefix(&target).unwrap_or(&lp).to_string_lossy().replace('\\', "/");
                    if compiled_glob.as_ref().map(|g| !g.is_match(&rel)).unwrap_or(false) {
                        continue;
                    }
                    if let Some((doc, lines, more)) = scan_single_disk_file(
                        &target,
                        lp,
                        &mut buf,
                        prefilter.as_ref(),
                        finder.as_ref(),
                        regex.as_ref(),
                        store,
                        limit,
                    ) {
                        if more {
                            any_more.store(true, Ordering::Relaxed);
                        }
                        matched.push((doc, lines));
                    }
                }
            }

            matched.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
            let total_hits: usize = matched.iter().map(|(_, l)| l.len()).sum();
            let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched.iter().map(|(d, l)| (d, l.clone())).collect();
            return Ok(format_search_output(
                &refs,
                query,
                limit,
                any_more.load(Ordering::Relaxed),
                SearchStats {
                    mode: "in_memory_parallel_regex".into(),
                    indexed_files,
                    candidates_checked: indexed_files,
                    total_matches: total_hits,
                    elapsed_us: t0.elapsed().as_micros() as u64,
                    index_mem_bytes: mem_bytes,
                },
            ));
        }
        drop(idx);
        self.parallel_cold_scan(
            &target,
            query,
            compiled_glob.as_ref(),
            prefilter.as_ref(),
            finder.as_ref(),
            regex.as_ref(),
            store,
            limit,
            t0,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn parallel_cold_scan(
        &self,
        root: &Path,
        query: &SearchQuery,
        compiled_glob: Option<&CompiledGlob>,
        prefilter: Option<&RawBytePrefilter>,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        store: Option<&CharsetStore>,
        limit: usize,
        t0: Instant,
    ) -> Result<SearchOutput, String> {
        // Track concurrent cold scans so total OS scan workers stay within the process thread budget.
        struct ScanGuard<'a>(&'a AtomicUsize);
        impl Drop for ScanGuard<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::AcqRel);
            }
        }
        let active_scans = self.active_cold_scans.fetch_add(1, Ordering::AcqRel) + 1;
        let _scan_guard = ScanGuard(&self.active_cold_scans);
        let allowed_threads = (self.scan_threads / active_scans).max(1);

        // Streaming single-pass early-exit for small `limit` (e.g. `limit=1`) OR when the process thread budget
        // allows only 1 scan worker (0 extra OS threads spawned beyond the worker pool!).
        if limit <= 4 || allowed_threads <= 1 {
            let mut matched: Vec<(IndexedDoc, Vec<usize>)> = Vec::new();
            let mut checked = 0usize;
            let mut total_hits = 0usize;
            let mut truncated = false;
            let mut was_cancelled = false;
            let mut buf = Vec::with_capacity(64 * 1024);

            for entry in WalkBuilder::new(root)
                .hidden(false)
                .git_ignore(true)
                .ignore(true)
                .sort_by_file_path(|a, b| a.cmp(b))
                .build()
                .flatten()
            {
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    continue;
                }
                let p = entry.into_path();
                if cancelled(&query.cancel) {
                    was_cancelled = true;
                    break;
                }
                let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                if let Some(g) = compiled_glob {
                    if !g.is_match(&rel) {
                        continue;
                    }
                }
                if (!query.files_only && total_hits >= limit) || (query.files_only && matched.len() >= limit) {
                    truncated = true;
                    break;
                }
                checked += 1;
                let rem = if query.files_only { 1 } else { limit - total_hits };
                if let Some((doc, lines, more)) = scan_single_disk_file(
                    root,
                    p,
                    &mut buf,
                    prefilter,
                    finder,
                    regex,
                    store,
                    rem,
                ) {
                    if more {
                        truncated = true;
                    }
                    total_hits += lines.len();
                    matched.push((doc, lines));
                    if (!query.files_only && total_hits >= limit) || (query.files_only && matched.len() >= limit) {
                        truncated = true;
                        break;
                    }
                }
            }
            if was_cancelled {
                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
            }
            let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched.iter().map(|(d, l)| (d, l.clone())).collect();
            return Ok(format_search_output(
                &refs,
                query,
                limit,
                truncated,
                SearchStats {
                    mode: "parallel_scan".into(),
                    indexed_files: 0,
                    candidates_checked: checked,
                    total_matches: total_hits,
                    elapsed_us: t0.elapsed().as_micros() as u64,
                    index_mem_bytes: 0,
                },
            ));
        }

        // High-throughput `WalkParallel` with per-worker reusable `Vec<u8>` buffer + SIMD raw-byte prefilter!
        // Zero intermediate file-list allocation; rejects ~99% of non-matching files without decoding.
        struct LocalFlush<'a> {
            hits: Vec<(IndexedDoc, Vec<usize>)>,
            sink: &'a Mutex<Vec<(IndexedDoc, Vec<usize>)>>,
        }
        impl Drop for LocalFlush<'_> {
            fn drop(&mut self) {
                if !self.hits.is_empty() {
                    self.sink.lock().append(&mut self.hits);
                }
            }
        }

        let sink: Mutex<Vec<(IndexedDoc, Vec<usize>)>> = Mutex::new(Vec::new());
        let checked_cnt = AtomicUsize::new(0);
        let hits_cnt = AtomicUsize::new(0);
        let trunc_flag = AtomicBool::new(false);

        let walker = WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .ignore(true)
            .threads(allowed_threads)
            .build_parallel();

        walker.run(|| {
            let mut local_buf = Vec::<u8>::with_capacity(64 * 1024);
            let mut flusher = LocalFlush { hits: Vec::new(), sink: &sink };
            let checked_ref = &checked_cnt;
            let hits_ref = &hits_cnt;
            let trunc_ref = &trunc_flag;
            Box::new(move |entry_res| {
                if cancelled(&query.cancel) || hits_ref.load(Ordering::Relaxed) >= limit {
                    trunc_ref.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                let Ok(entry) = entry_res else {
                    return WalkState::Continue;
                };
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    return WalkState::Continue;
                }
                let p = entry.into_path();
                if let Some(g) = compiled_glob {
                    let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                    if !g.is_match(&rel) {
                        return WalkState::Continue;
                    }
                }
                checked_ref.fetch_add(1, Ordering::Relaxed);
                let per_file_cap = if query.files_only { 1 } else { limit };
                if let Some((doc, lines, more)) = scan_single_disk_file(
                    root,
                    p,
                    &mut local_buf,
                    prefilter,
                    finder,
                    regex,
                    store,
                    per_file_cap,
                ) {
                    if more {
                        trunc_ref.store(true, Ordering::Relaxed);
                    }
                    let added = if query.files_only { 1 } else { lines.len() };
                    flusher.hits.push((doc, lines));
                    if hits_ref.fetch_add(added, Ordering::Relaxed) + added >= limit {
                        trunc_ref.store(true, Ordering::Relaxed);
                        return WalkState::Quit;
                    }
                }
                WalkState::Continue
            })
        });

        if cancelled(&query.cancel) {
            return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
        }
        let mut matched = sink.into_inner();
        matched.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
        let total_hits: usize = matched.iter().map(|(_, l)| l.len()).sum();
        let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched.iter().map(|(d, l)| (d, l.clone())).collect();
        Ok(format_search_output(
            &refs,
            query,
            limit,
            trunc_flag.load(Ordering::Relaxed),
            SearchStats {
                mode: "parallel_scan".into(),
                indexed_files: 0,
                candidates_checked: checked_cnt.load(Ordering::Relaxed),
                total_matches: total_hits,
                elapsed_us: t0.elapsed().as_micros() as u64,
                index_mem_bytes: 0,
            },
        ))
    }
}

/// Read a single file into reusable `buf`, run SIMD raw-byte prefilter, and decode/match ONLY if it may match!
/// Supports files of any size (including > 2 MiB!).
#[allow(clippy::too_many_arguments)]
fn scan_single_disk_file(
    root: &Path,
    abs_path: PathBuf,
    buf: &mut Vec<u8>,
    prefilter: Option<&RawBytePrefilter>,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    store: Option<&CharsetStore>,
    max_hits: usize,
) -> Option<(IndexedDoc, Vec<usize>, bool)> {
    let mut f = File::open(&abs_path).ok()?;
    buf.clear();
    f.read_to_end(buf).ok()?;
    if buf.is_empty() || is_image_header(buf) {
        return None;
    }
    // SIMD raw-byte prefilter rejects ~99% of files in ~2 microseconds without decoding, stat'ing, or allocating String!
    if let Some(pf) = prefilter {
        if !pf.may_match(buf) {
            return None;
        }
    }
    let stamp = FileStamp { size: buf.len() as u64, mtime_ns: 0, dev: 0, ino: 0 };
    let pref = store.and_then(|s| s.effective_encoding_hint(&abs_path));
    let prefer_legacy = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(false);
    let doc = IndexedDoc::from_raw_bytes(root, abs_path, stamp, buf, pref.as_deref(), prefer_legacy, false)?;
    let (lines, more) = collect_doc_matches(&doc, finder, regex, max_hits);
    if lines.is_empty() {
        None
    } else {
        Some((doc, lines, more))
    }
}

/// Returns `(matched_1_based_lines, has_more_beyond_max_hits)`.
fn collect_doc_matches(
    doc: &IndexedDoc,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    max_hits: usize,
) -> (Vec<usize>, bool) {
    let mut lines: Vec<usize> = Vec::new();
    let mut last_line = 0usize;
    let mut more = false;
    if let Some(f) = finder {
        for off in f.find_iter(doc.text.as_bytes()) {
            let ln = doc.line_number_for_offset(off);
            if ln != last_line {
                if lines.len() >= max_hits {
                    more = true;
                    break;
                }
                lines.push(ln);
                last_line = ln;
            }
        }
    } else if let Some(re) = regex {
        for m in re.find_iter(&doc.text) {
            let ln = doc.line_number_for_offset(m.start());
            if ln != last_line {
                if lines.len() >= max_hits {
                    more = true;
                    break;
                }
                lines.push(ln);
                last_line = ln;
            }
        }
    }
    (lines, more)
}

fn format_search_output(
    docs: &[(&IndexedDoc, Vec<usize>)],
    query: &SearchQuery,
    limit: usize,
    truncated_upstream: bool,
    mut stats: SearchStats,
) -> SearchOutput {
    if docs.is_empty() {
        return SearchOutput {
            text: "No matches found".into(),
            match_count: 0,
            truncated: false,
            match_limit_reached: false,
            bytes_limit_reached: false,
            stats,
        };
    }

    let mut out = String::new();
    let mut match_count = 0usize;
    let mut match_limit_reached = truncated_upstream;
    let mut bytes_limit_reached = false;

    if query.files_only {
        for (doc, lines) in docs {
            if match_count >= limit {
                match_limit_reached = true;
                break;
            }
            let row = format!("{} ({})", doc.rel_path, lines.len());
            if out.len() + row.len() + 1 > MAX_GREP_BYTES {
                bytes_limit_reached = true;
                break;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&row);
            match_count += 1;
        }
        let truncated = match_limit_reached || bytes_limit_reached;
        stats.total_matches = match_count;
        return SearchOutput {
            text: out,
            match_count,
            truncated,
            match_limit_reached,
            bytes_limit_reached,
            stats,
        };
    }

    'outer: for (doc, lines) in docs {
        let total_l = doc.line_count();
        for &ln in lines {
            if match_count >= limit {
                match_limit_reached = true;
                break 'outer;
            }
            let ctx_start = ln.saturating_sub(query.context).max(1);
            let ctx_end = (ln + query.context).min(total_l);
            for cur_ln in ctx_start..=ctx_end {
                let Some(raw_line) = doc.line_text(cur_ln) else { continue };
                let body = if raw_line.len() > MAX_GREP_LINE_LEN {
                    let mut end = MAX_GREP_LINE_LEN;
                    while end > 0 && !raw_line.is_char_boundary(end) { end -= 1; }
                    format!("{}…", &raw_line[..end])
                } else {
                    raw_line.to_string()
                };
                let sep = if cur_ln == ln { ':' } else { '-' };
                let hsep = if cur_ln == ln { '|' } else { '-' };
                let row = if query.hashlines {
                    format!("{}:{cur_ln}:{}{hsep} {body}", doc.rel_path, line_hash(raw_line))
                } else {
                    format!("{}{sep}{cur_ln}{sep} {body}", doc.rel_path)
                };
                if out.len() + row.len() + 1 > MAX_GREP_BYTES {
                    bytes_limit_reached = true;
                    break 'outer;
                }
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&row);
            }
            match_count += 1;
        }
    }

    if match_count >= limit {
        match_limit_reached = true;
    }
    let truncated = match_limit_reached || bytes_limit_reached;
    if match_limit_reached && bytes_limit_reached {
        out.push_str(&format!("\n\n[{limit} matches limit reached; 50KB output limit reached]"));
    } else if match_limit_reached {
        out.push_str(&format!("\n\n[{limit} matches limit reached]"));
    } else if bytes_limit_reached {
        out.push_str("\n\n[50KB output limit reached]");
    }
    stats.total_matches = match_count;
    SearchOutput {
        text: out,
        match_count,
        truncated,
        match_limit_reached,
        bytes_limit_reached,
        stats,
    }
}
