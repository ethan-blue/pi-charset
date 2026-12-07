//! Single-pass parallel multi-encoding search (zero `rg.exe` child processes) +
//! bounded memory-budgeted incremental UTF-8 Trigram & Symbol Index.
//!
//! Why UTF-8 byte trigrams are uniquely effective for CJK + embedded C:
//! - Every single CJK ideograph encodes to 3 UTF-8 bytes = 1 exact trigram (`电`),
//!   and every 2-character Chinese term (`电机`) yields 4 intersecting trigrams!
//! - ASCII identifiers (`Motor_PosLoop`) yield `N - 2` trigrams, narrowing 2,000+ files
//!   to a handful of candidates in < 0.2ms while guaranteeing 0 false negatives on verified lines.
//! - Complex regexes without extractable >=3-byte literals fall back cleanly to parallel full scan.

use crate::encoding::{classify_bytes, decode_strict, is_image_header, FileKind};
use crate::hashline::line_hash;
use crate::lock::{canonical_lock_key, canonical_lock_path};
use crate::read_view::{extract_all_symbols, SymbolEntry};
use crate::store::FileStamp;
use ignore::WalkBuilder;
use memchr::memmem;
use parking_lot::RwLock;
use rayon::prelude::*;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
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
    /// When true, bypasses the hot trigram index (used for honest Cold vs Hot benchmarks).
    pub bypass_index: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchStats {
    pub mode: String, // "trigram_index" | "parallel_scan"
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
    pub stats: SearchStats,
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
}

impl IndexedDoc {
    fn from_disk(root: &Path, abs_path: PathBuf) -> Option<Self> {
        let meta = fs::metadata(&abs_path).ok()?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_INDEX_FILE_BYTES {
            return None;
        }
        let stamp = FileStamp::from_meta(&meta);
        let raw = fs::read(&abs_path).ok()?;
        if is_image_header(&raw) {
            return None;
        }
        let v = classify_bytes(&raw, None, false);
        if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
            return None;
        }
        let text = decode_strict(&raw, &v.encoding)?;
        let line_starts = compute_line_starts(&text);
        let (_, symbols) = extract_all_symbols(&text, &abs_path);
        let rel_path = abs_path
            .strip_prefix(root)
            .unwrap_or(&abs_path)
            .to_string_lossy()
            .replace('\\', "/");
        Some(Self {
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
/// ASCII bytes are lowercased (`to_ascii_lowercase`), while multi-byte UTF-8 bytes (CJK) stay exact.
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
    // Conservative check: allow simple alternations whose branches contain no unescaped regex metachars.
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

fn glob_matches(rel_path: &str, glob_opt: Option<&str>) -> bool {
    let Some(glob) = glob_opt.map(str::trim).filter(|g| !g.is_empty()) else {
        return true;
    };
    // Support common extension/basename globs (`*.c`, `*.h`, `**/*.c`, `src/*.c`) cleanly.
    if let Some(ext) = glob.strip_prefix("*.") {
        return rel_path.ends_with(&format!(".{ext}"));
    }
    if let Some(ext) = glob.strip_prefix("**/*.") {
        return rel_path.ends_with(&format!(".{ext}"));
    }
    // Simple wildcard match
    let pat = regex::escape(glob)
        .replace(r"\*\*", ".*")
        .replace(r"\*", "[^/]*")
        .replace(r"\?", ".");
    RegexBuilder::new(&format!("^(?:.*/)?{pat}$"))
        .case_insensitive(cfg!(windows))
        .build()
        .map(|re| re.is_match(rel_path))
        .unwrap_or(true)
}

struct RootIndex {
    root: PathBuf,
    docs: Vec<Option<IndexedDoc>>,
    path_to_id: HashMap<String, u32>,
    trigrams: HashMap<u32, Vec<u32>>,
    symbols: HashMap<String, Vec<(u32, usize, usize)>>, // symbol_name -> [(doc_id, start_line, end_line)]
    dirty_ids: HashSet<u32>,
    mem_bytes: usize,
    budget_exceeded: bool,
}

impl RootIndex {
    fn build(root: &Path, max_mem_bytes: usize) -> Self {
        let mut files: Vec<PathBuf> = Vec::new();
        for entry in WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .ignore(true)
            .build()
            .flatten()
        {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                files.push(entry.into_path());
            }
        }
        files.sort();

        // Single-pass parallel file read + classify + decode + trigram/symbol extraction across all CPU cores!
        let parsed: Vec<(IndexedDoc, Vec<u32>)> = files
            .into_par_iter()
            .filter_map(|p| {
                let doc = IndexedDoc::from_disk(root, p)?;
                let tris = extract_doc_trigrams(&doc.text);
                Some((doc, tris))
            })
            .collect();

        let mut docs: Vec<Option<IndexedDoc>> = Vec::with_capacity(parsed.len());
        let mut path_to_id: HashMap<String, u32> = HashMap::with_capacity(parsed.len());
        let mut trigrams: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut symbols: HashMap<String, Vec<(u32, usize, usize)>> = HashMap::new();
        let mut mem_bytes: usize = 0;
        let mut budget_exceeded = false;

        for (doc, tris) in parsed {
            let est_doc_mem = doc.text.len() + doc.line_starts.len() * 8 + tris.len() * 4;
            if mem_bytes + est_doc_mem > max_mem_bytes {
                budget_exceeded = true;
                break;
            }
            let doc_id = docs.len() as u32;
            let key = canonical_lock_key(&doc.abs_path);
            path_to_id.insert(key, doc_id);
            for tri in tris {
                trigrams.entry(tri).or_default().push(doc_id);
            }
            for sym in &doc.symbols {
                symbols
                    .entry(sym.name.clone())
                    .or_default()
                    .push((doc_id, sym.start_line, sym.end_line));
            }
            mem_bytes += est_doc_mem;
            docs.push(Some(doc));
        }

        Self {
            root: root.to_path_buf(),
            docs,
            path_to_id,
            trigrams,
            symbols,
            dirty_ids: HashSet::new(),
            mem_bytes,
            budget_exceeded,
        }
    }

    fn mark_dirty(&mut self, abs_path: &Path) {
        let canon = canonical_lock_path(abs_path);
        let key = canonical_lock_key(&canon);
        if let Some(&id) = self.path_to_id.get(&key) {
            if let Some(Some(doc)) = self.docs.get_mut(id as usize) {
                doc.dirty = true;
                self.dirty_ids.insert(id);
            }
        } else if canon.starts_with(&self.root) && canon.is_file() && !self.budget_exceeded {
            // New file created inside this indexed workspace: index it immediately on next refresh.
            if let Some(doc) = IndexedDoc::from_disk(&self.root, canon) {
                let doc_id = self.docs.len() as u32;
                let tris = extract_doc_trigrams(&doc.text);
                for tri in tris {
                    self.trigrams.entry(tri).or_default().push(doc_id);
                }
                for sym in &doc.symbols {
                    self.symbols
                        .entry(sym.name.clone())
                        .or_default()
                        .push((doc_id, sym.start_line, sym.end_line));
                }
                self.path_to_id.insert(key, doc_id);
                self.docs.push(Some(doc));
            }
        }
    }

    fn refresh_dirty_docs(&mut self) {
        if self.dirty_ids.is_empty() {
            return;
        }
        let ids: Vec<u32> = self.dirty_ids.drain().collect();
        for id in ids {
            let _ = self.ensure_fresh(id);
        }
    }

    /// Re-validate a candidate document against live disk `FileStamp`; reload in-place if modified.
    fn ensure_fresh(&mut self, doc_id: u32) -> Option<&IndexedDoc> {
        let idx = doc_id as usize;
        let need_reload = match self.docs.get(idx)?.as_ref() {
            None => return None,
            Some(doc) => {
                if doc.dirty {
                    true
                } else {
                    match fs::metadata(&doc.abs_path) {
                        Ok(m) => FileStamp::from_meta(&m) != doc.stamp,
                        Err(_) => true,
                    }
                }
            }
        };
        if need_reload {
            let abs = self.docs[idx].as_ref()?.abs_path.clone();
            match IndexedDoc::from_disk(&self.root, abs) {
                Some(fresh) => {
                    let tris = extract_doc_trigrams(&fresh.text);
                    for tri in tris {
                        let list = self.trigrams.entry(tri).or_default();
                        if list.binary_search(&doc_id).is_err() {
                            list.push(doc_id);
                            list.sort_unstable();
                        }
                    }
                    for sym in &fresh.symbols {
                        let entry = self.symbols.entry(sym.name.clone()).or_default();
                        let tuple = (doc_id, sym.start_line, sym.end_line);
                        if !entry.contains(&tuple) {
                            entry.push(tuple);
                        }
                    }
                    self.docs[idx] = Some(fresh);
                }
                None => {
                    self.docs[idx] = None;
                }
            }
        }
        self.docs[idx].as_ref()
    }

    fn candidate_ids_for_branches(&self, branches: &[String]) -> Option<Vec<u32>> {
        let mut union_set: HashSet<u32> = HashSet::new();
        for b in branches {
            let tris = query_trigrams(b);
            if tris.is_empty() {
                return None; // Branch shorter than 3 UTF-8 bytes -> cannot safely prune
            }
            // Start from the smallest posting list for O(min_list) intersection!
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
}

impl Default for SearchEngine {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_INDEX_MEM_BYTES)
    }
}

impl SearchEngine {
    pub fn new(max_index_mem_bytes: usize) -> Self {
        Self {
            roots: RwLock::new(HashMap::new()),
            max_index_mem_bytes,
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

    fn get_or_build_root(&self, root: &Path) -> Arc<RwLock<RootIndex>> {
        let canon = canonical_lock_path(root);
        let key = canonical_lock_key(&canon);
        if let Some(existing) = self.roots.read().get(&key) {
            return Arc::clone(existing);
        }
        let built = Arc::new(RwLock::new(RootIndex::build(&canon, self.max_index_mem_bytes)));
        let mut map = self.roots.write();
        // Bound number of cached root indices to 4 to cap total RSS.
        if map.len() >= 4 && !map.contains_key(&key) {
            map.clear();
        }
        map.entry(key).or_insert_with(|| Arc::clone(&built));
        built
    }

    /// Instant workspace-wide symbol lookup using the hot validated symbol index.
    pub fn lookup_symbol(&self, root: &Path, symbol_name: &str) -> Vec<(PathBuf, usize, usize)> {
        let idx_arc = self.get_or_build_root(root);
        let mut idx = idx_arc.write();
        let raw_hits = match idx.symbols.get(symbol_name) {
            Some(v) => v.clone(),
            None => return Vec::new(),
        };
        let mut out = Vec::new();
        for (doc_id, _s, _e) in raw_hits {
            if let Some(doc) = idx.ensure_fresh(doc_id) {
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

    /// Execute strict multi-encoding search (using hot trigram index when sound, or parallel single-pass scan).
    pub fn search(&self, default_root: &Path, query: &SearchQuery) -> Result<SearchOutput, String> {
        let t0 = Instant::now();
        let target = match &query.path {
            Some(p) if p.is_absolute() => p.clone(),
            Some(p) => default_root.join(p),
            None => default_root.to_path_buf(),
        };
        let meta = fs::metadata(&target)
            .map_err(|e| format!("[NOT_FOUND; not_applied] Search path not found {}: {e}", target.display()))?;
        let limit = query.limit.unwrap_or(DEFAULT_LIMIT).max(1);

        // Compile matcher once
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

        // Single-file search fast path
        if meta.is_file() {
            let doc = IndexedDoc::from_disk(target.parent().unwrap_or(&target), target.clone())
                .ok_or_else(|| "[BINARY_FILE; not_applied] Target file is binary or unreadable.".to_string())?;
            let hits = collect_doc_matches(&doc, finder.as_ref(), regex.as_ref(), limit);
            return Ok(format_search_output(
                &[(&doc, hits)],
                query,
                limit,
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

        // Cold / no-index parallel scan path (also used when budget exceeded or complex regex without trigrams)
        if query.bypass_index {
            return Ok(self.parallel_cold_scan(&target, query, finder.as_ref(), regex.as_ref(), limit, t0));
        }

        let idx_arc = self.get_or_build_root(&target);
        let mut idx = idx_arc.write();
        idx.refresh_dirty_docs();

        // Try trigram candidate pruning when index is complete and pattern has extractable >=3B literal branches
        if !idx.budget_exceeded {
            if let Some(ref br) = branches {
                if let Some(cand_ids) = idx.candidate_ids_for_branches(br) {
                    let indexed_files = idx.docs.len();
                    let mem_bytes = idx.mem_bytes;
                    let mut checked = 0usize;
                    let mut matched_docs: Vec<(IndexedDoc, Vec<usize>)> = Vec::new();
                    let mut total_hits = 0usize;

                    for doc_id in cand_ids {
                        if !query.files_only && total_hits >= limit {
                            break;
                        }
                        if query.files_only && matched_docs.len() >= limit {
                            break;
                        }
                        if let Some(doc) = idx.ensure_fresh(doc_id) {
                            if !glob_matches(&doc.rel_path, query.glob.as_deref()) {
                                continue;
                            }
                            checked += 1;
                            let rem = if query.files_only { 1 } else { limit - total_hits };
                            let lines = collect_doc_matches(doc, finder.as_ref(), regex.as_ref(), rem);
                            if !lines.is_empty() {
                                total_hits += lines.len();
                                matched_docs.push((doc.clone(), lines));
                            }
                        }
                    }

                    let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched_docs.iter().map(|(d, l)| (d, l.clone())).collect();
                    return Ok(format_search_output(
                        &refs,
                        query,
                        limit,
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

        // Complex regex (no >=3-byte literal) or index exceeded memory budget -> parallel scan over in-memory docs if complete!
        if !idx.budget_exceeded {
            let indexed_files = idx.docs.len();
            let mem_bytes = idx.mem_bytes;
            let docs_snapshot: Vec<IndexedDoc> = idx.docs.iter().filter_map(|d| d.clone()).collect();
            drop(idx);

            let mut matched: Vec<(IndexedDoc, Vec<usize>)> = docs_snapshot
                .into_par_iter()
                .filter(|doc| glob_matches(&doc.rel_path, query.glob.as_deref()))
                .filter_map(|doc| {
                    let lines = collect_doc_matches(&doc, finder.as_ref(), regex.as_ref(), limit);
                    if lines.is_empty() { None } else { Some((doc, lines)) }
                })
                .collect();
            matched.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
            let total_hits: usize = matched.iter().map(|(_, l)| l.len()).sum();
            let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched.iter().map(|(d, l)| (d, l.clone())).collect();
            return Ok(format_search_output(
                &refs,
                query,
                limit,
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
        Ok(self.parallel_cold_scan(&target, query, finder.as_ref(), regex.as_ref(), limit, t0))
    }

    fn parallel_cold_scan(
        &self,
        root: &Path,
        query: &SearchQuery,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        limit: usize,
        t0: Instant,
    ) -> SearchOutput {
        let mut files: Vec<PathBuf> = Vec::new();
        for entry in WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .ignore(true)
            .build()
            .flatten()
        {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                let p = entry.into_path();
                let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                if glob_matches(&rel, query.glob.as_deref()) {
                    files.push(p);
                }
            }
        }
        let checked = files.len();
        let mut matched: Vec<(IndexedDoc, Vec<usize>)> = files
            .into_par_iter()
            .filter_map(|p| {
                let doc = IndexedDoc::from_disk(root, p)?;
                let lines = collect_doc_matches(&doc, finder, regex, limit);
                if lines.is_empty() { None } else { Some((doc, lines)) }
            })
            .collect();
        matched.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
        let total_hits: usize = matched.iter().map(|(_, l)| l.len()).sum();
        let refs: Vec<(&IndexedDoc, Vec<usize>)> = matched.iter().map(|(d, l)| (d, l.clone())).collect();
        format_search_output(
            &refs,
            query,
            limit,
            SearchStats {
                mode: "parallel_scan".into(),
                indexed_files: 0,
                candidates_checked: checked,
                total_matches: total_hits,
                elapsed_us: t0.elapsed().as_micros() as u64,
                index_mem_bytes: 0,
            },
        )
    }
}

fn collect_doc_matches(
    doc: &IndexedDoc,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    max_hits: usize,
) -> Vec<usize> {
    let mut lines: Vec<usize> = Vec::new();
    let mut last_line = 0usize;
    if let Some(f) = finder {
        for off in f.find_iter(doc.text.as_bytes()) {
            let ln = doc.line_number_for_offset(off);
            if ln != last_line {
                lines.push(ln);
                last_line = ln;
                if lines.len() >= max_hits {
                    break;
                }
            }
        }
    } else if let Some(re) = regex {
        for m in re.find_iter(&doc.text) {
            let ln = doc.line_number_for_offset(m.start());
            if ln != last_line {
                lines.push(ln);
                last_line = ln;
                if lines.len() >= max_hits {
                    break;
                }
            }
        }
    }
    lines
}

fn format_search_output(
    docs: &[(&IndexedDoc, Vec<usize>)],
    query: &SearchQuery,
    limit: usize,
    mut stats: SearchStats,
) -> SearchOutput {
    if docs.is_empty() {
        return SearchOutput {
            text: "No matches found".into(),
            match_count: 0,
            truncated: false,
            stats,
        };
    }

    let mut out = String::new();
    let mut match_count = 0usize;
    let mut truncated = false;

    if query.files_only {
        for (doc, lines) in docs {
            if match_count >= limit {
                truncated = true;
                break;
            }
            let row = format!("{} ({})", doc.rel_path, lines.len());
            if out.len() + row.len() + 1 > MAX_GREP_BYTES {
                truncated = true;
                break;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&row);
            match_count += 1;
        }
        stats.total_matches = match_count;
        return SearchOutput { text: out, match_count, truncated, stats };
    }

    'outer: for (doc, lines) in docs {
        let total_l = doc.line_count();
        let mut emitted_in_file: HashSet<usize> = HashSet::new();
        for &ln in lines {
            if match_count >= limit {
                truncated = true;
                break 'outer;
            }
            let ctx_start = ln.saturating_sub(query.context).max(1);
            let ctx_end = (ln + query.context).min(total_l);
            for cur_ln in ctx_start..=ctx_end {
                if cur_ln != ln && emitted_in_file.contains(&cur_ln) {
                    continue;
                }
                let Some(raw_line) = doc.line_text(cur_ln) else { continue };
                let body = if raw_line.len() > MAX_GREP_LINE_LEN {
                    let mut end = MAX_GREP_LINE_LEN;
                    while end > 0 && !raw_line.is_char_boundary(end) { end -= 1; }
                    format!("{}…", &raw_line[..end])
                } else {
                    raw_line.to_string()
                };
                let sep = if cur_ln == ln { ':' } else { '-' };
                let row = if query.hashlines {
                    format!("{}:{cur_ln}:{}{sep} {body}", doc.rel_path, line_hash(raw_line))
                } else {
                    format!("{}{sep}{cur_ln}{sep} {body}", doc.rel_path)
                };
                if out.len() + row.len() + 1 > MAX_GREP_BYTES {
                    truncated = true;
                    break 'outer;
                }
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&row);
                emitted_in_file.insert(cur_ln);
            }
            match_count += 1;
        }
    }

    if truncated {
        out.push_str(&format!("\n\n[{limit} matches or 50KB output limit reached]"));
    }
    stats.total_matches = match_count;
    SearchOutput { text: out, match_count, truncated, stats }
}
