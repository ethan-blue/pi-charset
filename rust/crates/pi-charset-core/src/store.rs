//! Unified snapshot store, in-flight cold-read coalescing, Gate 1/2/3 verified atomic writes,
//! per-caller read receipts, zero-config sibling inference, and identity-verified undo journaling.

use crate::config::{EffectiveRule, UnmappablePolicy};
use crate::encoding::{
    classify_bytes, decode_strict, detect_line_ending, dominant_line_ending, encode_strict, exact_round_trip,
    is_image_header, leading_bom_len, normalize_encoding, restore_line_endings, EncodeError, FileKind,
    LineEndingKind, Verdict,
};
use crate::lock::{
    canonical_lock_key, canonical_lock_path, file_identity_for_file, file_identity_for_path,
    normalize_path_key, validate_writable_path, with_path_locks, FileIdentity,
};
use crate::read_view::{extract_all_symbols, SymbolEntry};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use sha1::{Digest as Sha1Digest, Sha1};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 4096;
const MAX_SINGLE_CACHE_BYTES: usize = 4 * 1024 * 1024;
const CONFIG_CACHE_TTL: Duration = Duration::from_millis(250);
pub const MAX_UNDO_ENTRIES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ns: u128,
    pub dev: u64,
    pub ino: u64,
}

impl FileStamp {
    pub fn from_meta_and_id(meta: &fs::Metadata, id: Option<FileIdentity>) -> Self {
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let (dev, ino) = id.map(|i| (i.dev, i.ino)).unwrap_or((0, 0));
        Self {
            size: meta.len(),
            mtime_ns,
            dev,
            ino,
        }
    }

    pub fn from_meta(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            Self {
                size: meta.len(),
                mtime_ns,
                dev: meta.dev(),
                ino: meta.ino(),
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // Zero extra syscalls on Windows NTFS: WIN32_FILE_ATTRIBUTE_DATA already carries
            // 100ns last_write_time, creation_time, file_size, and file_attributes.
            Self {
                size: meta.len(),
                mtime_ns: meta.last_write_time() as u128,
                dev: meta.file_attributes() as u64,
                ino: meta.creation_time(),
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            Self::from_meta_and_id(meta, None)
        }
    }

    pub fn for_path(_path: &Path, meta: &fs::Metadata) -> Self {
        Self::from_meta(meta)
    }
}

#[derive(Debug, Clone)]
pub struct FileSnapshot {
    pub abs_path: PathBuf,
    pub key: String,
    pub stamp: FileStamp,
    pub identity: Option<FileIdentity>,
    pub raw: Arc<Vec<u8>>,
    pub text: Arc<String>,
    pub sha1: String,
    pub verdict: Verdict,
    pub encoding: String,
    pub bom: bool,
    pub eol: LineEndingKind,
    pub config_hint: Option<String>,
    /// Lazily populated symbol table validated against this exact snapshot's `stamp` & `sha1`.
    pub symbols: Arc<Mutex<Option<Arc<Vec<SymbolEntry>>>>>,
}

impl FileSnapshot {
    pub fn symbols(&self) -> Arc<Vec<SymbolEntry>> {
        let mut guard = self.symbols.lock();
        if let Some(cached) = guard.as_ref() {
            return Arc::clone(cached);
        }
        let (_, syms) = extract_all_symbols(&self.text, &self.abs_path);
        let arc = Arc::new(syms);
        *guard = Some(Arc::clone(&arc));
        arc
    }
}

/// Pre-validated write payload prepared entirely in memory before touching disk.
pub struct PreparedWrite {
    pub abs_path: PathBuf,
    pub key: String,
    pub existed: bool,
    pub prev_raw: Option<Vec<u8>>,
    pub encoded: Vec<u8>,
    pub target_enc: String,
    pub add_bom: bool,
    pub final_eol: LineEndingKind,
    pub changed: bool,
    pub new_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteOutcome {
    pub applied: bool,
    pub changed: bool,
    pub verified: bool,
    pub committed: bool,
    pub version: String,
    pub encoding: String,
    pub bom: bool,
    pub eol: String,
    pub bytes_on_disk: usize,
    pub undo_id: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoEntry {
    pub id: u64,
    pub batch_id: Option<u64>,
    pub op: String,
    pub abs_path: PathBuf,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
    pub after_identity: Option<FileIdentity>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoOutcomeItem {
    pub id: u64,
    pub op: String,
    pub action: String,
    pub path: String,
}

type InFlightSlot = Arc<(Mutex<Option<Result<Arc<FileSnapshot>, String>>>, Condvar)>;

pub struct CharsetStore {
    cache: Mutex<HashMap<String, Arc<FileSnapshot>>>,
    cache_bytes: AtomicU64,
    in_flight: Mutex<HashMap<String, InFlightSlot>>,
    /// Short-lived per-directory `.pi-charset.json` lookup cache (invalidated immediately on `.pi-charset.json` writes).
    config_cache: Mutex<HashMap<PathBuf, (Instant, Option<String>)>>,
    /// Full `.pi-charset.json` policy (overrides, writeEncoding, force) resolved per path.
    config: crate::config::ConfigResolver,
    /// Global observed SHA-1 baselines per canonical path key.
    baselines: Mutex<HashMap<String, String>>,
    /// Per-caller isolated SHA-1 baselines (`callerId -> pathKey -> sha1`).
    caller_baselines: Mutex<HashMap<String, HashMap<String, String>>>,
    /// Bounded undo journal (evicts whole batch groups atomically).
    journal: Mutex<Vec<UndoEntry>>,
    next_undo_id: AtomicU64,
    next_batch_id: AtomicU64,
    /// Optional runtime defaults (e.g. CLI `--encoding GBK --eol CRLF`).
    pub default_encoding: Option<String>,
    pub default_eol: Option<LineEndingKind>,
    pub prefer_legacy_over_utf8: bool,
}

impl Default for CharsetStore {
    fn default() -> Self {
        Self::new()
    }
}

/// Assert target is a regular, non-symlink, single-link, writable file before mutating or unlinking.
pub fn assert_writable_regular_target(abs_path: &Path) -> Result<(fs::Metadata, Option<FileIdentity>), String> {
    let meta = fs::symlink_metadata(abs_path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display())
            } else {
                format!("[WRITE_FAILED; not_applied] Cannot inspect {}: {e}", abs_path.display())
            }
        })?;
    if meta.file_type().is_symlink() {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display()));
    }
    if !meta.is_file() {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
    }
    if meta.permissions().readonly() {
        return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o222) == 0 {
            return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
        }
    }
    let id = file_identity_for_path(abs_path);
    if let Some(ident) = id {
        if ident.nlink > 1 {
            return Err(format!(
                "[UNSUPPORTED_FILE; not_applied] Refused to modify multi-hardlink file (nlink={}): {}",
                ident.nlink,
                abs_path.display()
            ));
        }
    }
    Ok((meta, id))
}

impl CharsetStore {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(HashMap::new()),
            cache_bytes: AtomicU64::new(0),
            in_flight: Mutex::new(HashMap::new()),
            config_cache: Mutex::new(HashMap::new()),
            config: crate::config::ConfigResolver::new(CONFIG_CACHE_TTL),
            baselines: Mutex::new(HashMap::new()),
            caller_baselines: Mutex::new(HashMap::new()),
            journal: Mutex::new(Vec::new()),
            next_undo_id: AtomicU64::new(1),
            next_batch_id: AtomicU64::new(1),
            default_encoding: None,
            default_eol: None,
            prefer_legacy_over_utf8: false,
        }
    }

    pub fn allocate_undo_id(&self) -> u64 {
        self.next_undo_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn allocate_batch_id(&self) -> u64 {
        self.next_batch_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn record_baseline(&self, key: &str, version: &str, caller_id: Option<&str>) {
        self.baselines.lock().insert(key.to_string(), version.to_string());
        if let Some(cid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) {
            self.caller_baselines
                .lock()
                .entry(cid.to_string())
                .or_default()
                .insert(key.to_string(), version.to_string());
        }
    }

    pub fn remove_baseline(&self, key: &str, caller_id: Option<&str>) {
        self.baselines.lock().remove(key);
        if let Some(cid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(m) = self.caller_baselines.lock().get_mut(cid) {
                m.remove(key);
            }
        }
    }

    /// Look up observed SHA-1 baseline. When `caller_id` is explicit, consult ONLY that caller's own
    /// receipt map — never fall back to shared `baselines` that another caller may have refreshed.
    pub fn lookup_baseline(&self, key: &str, caller_id: Option<&str>) -> Option<String> {
        if let Some(cid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) {
            return self
                .caller_baselines
                .lock()
                .get(cid)
                .and_then(|m| m.get(key))
                .cloned();
        }
        self.baselines.lock().get(key).cloned()
    }

    pub fn invalidate_config_cache(&self) {
        self.config.invalidate();
        self.config_cache.lock().clear();
    }

    pub fn invalidate_path(&self, abs_path: &Path) {
        if abs_path.file_name().and_then(|n| n.to_str()) == Some(".pi-charset.json") {
            self.config_cache.lock().clear();
        }
        let key1 = normalize_path_key(abs_path);
        let key2 = canonical_lock_key(abs_path);
        let mut cache = self.cache.lock();
        for k in [key1, key2] {
            if let Some(old) = cache.remove(&k) {
                let sz = (old.raw.len() + old.text.len()) as u64;
                self.cache_bytes
                    .fetch_sub(sz.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
            }
        }
    }

    fn insert_cache(&self, key: String, snap: Arc<FileSnapshot>) {
        if snap.raw.len() > MAX_SINGLE_CACHE_BYTES {
            return;
        }
        let mem = (snap.raw.len() + snap.text.len()) as u64;
        let mut cache = self.cache.lock();
        if let Some(old) = cache.remove(&key) {
            let old_mem = (old.raw.len() + old.text.len()) as u64;
            self.cache_bytes
                .fetch_sub(old_mem.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
        }
        if cache.len() >= MAX_CACHE_ENTRIES
            || self.cache_bytes.load(Ordering::Relaxed) + mem > MAX_CACHE_BYTES as u64
        {
            cache.clear();
            self.cache_bytes.store(0, Ordering::Relaxed);
        }
        cache.insert(key, snap);
        self.cache_bytes.fetch_add(mem, Ordering::Relaxed);
    }

    /// Read a text file for `charset_read` (records caller/global read baseline).
    pub fn read_snapshot(
        &self,
        abs_path: &Path,
        caller_id: Option<&str>,
    ) -> Result<Arc<FileSnapshot>, String> {
        let snap = self.inspect_snapshot_cached(abs_path)?;
        self.record_baseline(&snap.key, &snap.sha1, caller_id);
        Ok(snap)
    }

    /// Fast `FileStamp` + config-validated read for read-only inspection (`charset_check` / `charset_read`).
    /// NEVER mutates caller or global read baselines!
    pub fn inspect_snapshot_cached(&self, abs_path: &Path) -> Result<Arc<FileSnapshot>, String> {
        let meta = fs::metadata(abs_path)
            .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot stat {}: {e}", abs_path.display()))?;
        if !meta.is_file() {
            return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
        }
        let stamp = FileStamp::for_path(abs_path, &meta);
        let key = normalize_path_key(abs_path);
        let cfg = self.find_config_hint(abs_path.parent().unwrap_or(abs_path));

        // 1. Warm cache fast path (requires matching FileStamp AND effective config hint), then a live-byte
        // check: a same-length edit that restores mtime keeps the stamp but changes the bytes, and a reader
        // must never be shown text that is no longer on disk. The read costs one syscall; the decode is
        // reused only when the bytes really match.
        if let Some(hit) = self.cache.lock().get(&key).cloned() {
            if hit.stamp == stamp && hit.config_hint == cfg {
                match fs::read(abs_path) {
                    Ok(live) if live == *hit.raw => return Ok(hit),
                    Ok(_) => {}
                    Err(e) => return Err(format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display())),
                }
            }
        }

        // 2. In-flight coalescing key (path + size + mtime_ns + ino + cfg)
        let inflight_key = format!(
            "{key}\0{}\0{}\0{}\0{}",
            stamp.size,
            stamp.mtime_ns,
            stamp.ino,
            cfg.as_deref().unwrap_or("")
        );
        let (slot, is_leader) = {
            let mut map = self.in_flight.lock();
            if let Some(existing) = map.get(&inflight_key) {
                (Arc::clone(existing), false)
            } else {
                let s = Arc::new((Mutex::new(None), Condvar::new()));
                map.insert(inflight_key.clone(), Arc::clone(&s));
                (s, true)
            }
        };

        if !is_leader {
            let (lock, cvar) = &*slot;
            let mut guard = lock.lock();
            while guard.is_none() {
                cvar.wait(&mut guard);
            }
            return guard.as_ref().unwrap().clone();
        }

        // Leader executes the actual single disk read + classify + decode + SHA-1
        let result = self.load_snapshot_uncached(abs_path, stamp, cfg);
        if let Ok(ref snap) = result {
            self.insert_cache(key, Arc::clone(snap));
        }

        self.in_flight.lock().remove(&inflight_key);
        let (lock, cvar) = &*slot;
        *lock.lock() = Some(result.clone());
        cvar.notify_all();
        result
    }

    /// Always reads live bytes from disk for write/edit/patch authorization (immune to same-size restored-mtime tampering),
    /// while reusing cached `verdict`/`eol`/`sha1`/`text` ONLY when exact raw bytes AND config match.
    /// NEVER mutates caller or global baselines!
    pub fn inspect_live_for_mutation(&self, abs_path: &Path) -> Result<Arc<FileSnapshot>, String> {
        let (meta, id) = assert_writable_regular_target(abs_path)?;
        let stamp = FileStamp::from_meta_and_id(&meta, id);
        let raw = fs::read(abs_path)
            .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
        let cfg = self.find_config_hint(abs_path.parent().unwrap_or(abs_path));
        let norm_key = normalize_path_key(abs_path);

        // Reuse cached classification/decoding/SHA-1 ONLY when exact live bytes AND config match!
        if let Some(hit) = self.cache.lock().get(&norm_key).cloned() {
            if *hit.raw == raw && hit.config_hint == cfg {
                return Ok(hit);
            }
        }

        let snap = self.build_snapshot_from_raw(abs_path, raw, stamp, id, cfg)?;
        self.insert_cache(norm_key, Arc::clone(&snap));
        Ok(snap)
    }

    fn load_snapshot_uncached(
        &self,
        abs_path: &Path,
        stamp: FileStamp,
        cfg: Option<String>,
    ) -> Result<Arc<FileSnapshot>, String> {
        let raw = fs::read(abs_path)
            .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
        let id = file_identity_for_path(abs_path);
        self.build_snapshot_from_raw(abs_path, raw, stamp, id, cfg)
    }

    fn build_snapshot_from_raw(
        &self,
        abs_path: &Path,
        raw: Vec<u8>,
        stamp: FileStamp,
        identity: Option<FileIdentity>,
        cfg: Option<String>,
    ) -> Result<Arc<FileSnapshot>, String> {
        if is_image_header(&raw) {
            return Err(format!(
                "[BINARY_FILE; not_applied] {} ({}B) is an image file; use a binary reader.",
                abs_path.display(),
                raw.len()
            ));
        }
        let pref = cfg.as_deref().or(self.default_encoding.as_deref());
        let verdict = classify_bytes(&raw, pref, self.prefer_legacy_over_utf8);
        if verdict.kind == FileKind::Binary {
            return Err(format!(
                "[BINARY_FILE; not_applied] {} ({}B) contains NUL bytes and cannot be displayed as text.",
                abs_path.display(),
                raw.len()
            ));
        }
        let enc = if verdict.kind == FileKind::Unknown {
            "UTF-8".to_string()
        } else {
            verdict.encoding.clone()
        };
        let text = decode_strict(&raw, &enc)
            .unwrap_or_else(|| String::from_utf8_lossy(&raw).into_owned());
        let eol = detect_line_ending(&raw, &enc);
        let sha1 = sha1_hex(&raw);
        let bom = verdict.bom;
        let canon = canonical_lock_path(abs_path);
        let key = normalize_path_key(&canon);

        Ok(Arc::new(FileSnapshot {
            abs_path: canon,
            key,
            stamp,
            identity,
            raw: Arc::new(raw),
            text: Arc::new(text),
            sha1,
            verdict,
            encoding: enc,
            bom,
            eol,
            config_hint: cfg,
            symbols: Arc::new(Mutex::new(None)),
        }))
    }

    /// Lightweight `.pi-charset.json` discovery walking up from `start_dir`, backed by a short-TTL
    /// per-directory cache (cleared immediately whenever `.pi-charset.json` is mutated).
    pub fn find_config_hint(&self, start_dir: &Path) -> Option<String> {
        let now = Instant::now();
        {
            let guard = self.config_cache.lock();
            if let Some((ts, cached)) = guard.get(start_dir) {
                if now.duration_since(*ts) <= CONFIG_CACHE_TTL {
                    return cached.clone();
                }
            }
        }
        let mut cur = start_dir.to_path_buf();
        let mut found: Option<String> = None;
        loop {
            let cfg_path = cur.join(".pi-charset.json");
            // Fast `fs::metadata` (GetFileAttributesExW on Windows) avoids CreateFileW on missing configs.
            if let Ok(meta) = fs::metadata(&cfg_path) {
                if meta.is_file() {
                    if let Ok(content) = fs::read_to_string(&cfg_path) {
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                            if let Some(enc) = val.get("sourceEncoding").and_then(|v| v.as_str()) {
                                if let Ok(norm) = normalize_encoding(enc) {
                                    found = Some(norm.to_string());
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            if !cur.pop() {
                break;
            }
        }
        let mut guard = self.config_cache.lock();
        if guard.len() >= 1024 {
            guard.clear();
        }
        guard.insert(start_dir.to_path_buf(), (now, found.clone()));
        found
    }

    /// Effective encoding policy for a path (`.pi-charset.json` > CLI `--encoding`), shared with `SearchEngine`.
    pub fn effective_encoding_hint(&self, file_or_dir: &Path) -> Option<String> {
        let dir = if file_or_dir.is_dir() {
            file_or_dir
        } else {
            file_or_dir.parent().unwrap_or(file_or_dir)
        };
        self.find_config_hint(dir).or_else(|| self.default_encoding.clone())
    }

    /// Infer dominant legacy encoding and EOL from sibling files in `dir` for new/pure-ASCII files.
    pub fn infer_sibling_convention(&self, dir: &Path, ext: &str) -> (String, Option<LineEndingKind>) {
        if matches!(
            ext,
            "json" | "jsonc" | "toml" | "yaml" | "yml" | "ts" | "tsx" | "mjs" | "rs" | "go" | "md" | "svg"
        ) {
            return ("UTF-8".into(), None);
        }
        if let Some(cfg_enc) = self.find_config_hint(dir).or_else(|| self.default_encoding.clone()) {
            return (cfg_enc, self.default_eol);
        }
        let entries = match fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(_) => return ("UTF-8".into(), self.default_eol),
        };
        let mut enc_votes: HashMap<String, usize> = HashMap::new();
        let mut crlf_votes = 0usize;
        let mut lf_votes = 0usize;
        let mut sampled = 0usize;
        for entry in entries.flatten() {
            if sampled >= 12 {
                break;
            }
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let ok_len = fs::metadata(&p)
                .map(|m| m.len() > 0 && m.len() <= 256 * 1024)
                .unwrap_or(false);
            if !ok_len {
                continue;
            }
            if let Ok(raw) = fs::read(&p) {
                let v = classify_bytes(&raw, None, false);
                if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                    continue;
                }
                sampled += 1;
                if v.kind != FileKind::Ascii {
                    *enc_votes.entry(v.encoding.clone()).or_insert(0) += 1;
                }
                match detect_line_ending(&raw, &v.encoding) {
                    LineEndingKind::CRLF => crlf_votes += 1,
                    LineEndingKind::LF => lf_votes += 1,
                    _ => {}
                }
            }
        }
        let best_enc = enc_votes
            .into_iter()
            .max_by_key(|(_, n)| *n)
            .map(|(e, _)| e)
            .unwrap_or_else(|| "UTF-8".into());
        let best_eol = if crlf_votes > lf_votes {
            Some(LineEndingKind::CRLF)
        } else if lf_votes > 0 {
            Some(LineEndingKind::LF)
        } else {
            self.default_eol
        };
        (best_enc, best_eol)
    }

    /// Gate 1/2/3 encoding-safe atomic write with cooperative cross-process locking.
    pub fn write_file_safe(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
    ) -> Result<WriteOutcome, String> {
        let validated = validate_writable_path(abs_path)?;
        with_path_locks(&[validated.clone()], || {
            self.write_file_locked(&validated, utf8_content, expected_version, caller_id, batch_id, op_name)
        })
    }

    /// Prepare a write completely in memory (version check, caller baseline check, Gate 3, Gate 1 encoding)
    /// without mutating disk. Optionally accepts an already-loaded live `FileSnapshot` to avoid a second read!
    pub(crate) fn prepare_write_locked(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        live_snap: Option<Arc<FileSnapshot>>,
    ) -> Result<PreparedWrite, String> {
        let validated = validate_writable_path(abs_path)?;
        let (existed, snap_opt, key, actual_version, prev_raw) = if let Some(snap) = live_snap {
            let k = snap.key.clone();
            let v = snap.sha1.clone();
            let r = (*snap.raw).clone();
            (true, Some(snap), k, v, Some(r))
        } else {
            match fs::symlink_metadata(&validated) {
                Ok(_) => {
                    let snap = self.inspect_live_for_mutation(&validated)?;
                    let k = snap.key.clone();
                    let v = snap.sha1.clone();
                    let r = (*snap.raw).clone();
                    (true, Some(snap), k, v, Some(r))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    (false, None, canonical_lock_key(&validated), "absent".to_string(), None)
                }
                Err(e) => {
                    return Err(format!("[WRITE_FAILED; not_applied] Cannot inspect {}: {e}", validated.display()));
                }
            }
        };

        // Request-level `expectedVersion` and strict per-caller baseline check
        if let Some(exp) = expected_version {
            if actual_version != exp {
                return Err(format!(
                    "[STALE_VERSION; not_applied] Refused to write {}: expectedVersion={exp} does not match on-disk version ({actual_version}). Re-read before writing.",
                    validated.display()
                ));
            }
        } else if let Some(obs) = self.lookup_baseline(&key, caller_id) {
            if obs != actual_version {
                return Err(format!(
                    "[STALE_READ; not_applied] File {} changed externally since last read (expected {obs}, disk {actual_version}). Re-read before writing.",
                    validated.display()
                ));
            }
        }

        // Effective policy: the nearest `.pi-charset.json` rule when one applies, otherwise an
        // adaptive rule from the file's own bytes (zero-config). One write contract with the Node
        // reference: detected encodings are kept unless a migration intent is declared, and only `force`
        // authorizes a rewrite the existing bytes cannot survive losslessly.
        let ext = validated.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        let ascii_or_new = snap_opt.as_ref().map(|s| s.verdict.kind == FileKind::Ascii).unwrap_or(true);
        let (sib_enc, sib_eol) = if ascii_or_new {
            let (e, l) = self.infer_sibling_convention(validated.parent().unwrap_or(&validated), &ext);
            (Some(e), l)
        } else {
            (None, None)
        };
        let pref = self.config.effective_rule(&validated).or_else(|| {
            let source = match &snap_opt {
                Some(s) if s.verdict.kind != FileKind::Ascii => s.verdict.encoding.clone(),
                _ => sib_enc.clone().filter(|e| e != "UTF-8").or_else(|| self.default_encoding.clone()).unwrap_or_else(|| "UTF-8".to_string()),
            };
            Some(EffectiveRule::adaptive(&source, if snap_opt.is_none() { sib_eol.or(self.default_eol) } else { None }))
        });
        let rule = pref.unwrap_or_else(|| EffectiveRule::adaptive("UTF-8", self.default_eol));
        let is_adaptive = rule.config_dir.is_none() && self.default_encoding.is_none();
        let target = rule
            .write_encoding
            .clone()
            .or_else(|| rule.source_encoding.clone())
            .or_else(|| self.default_encoding.clone())
            .unwrap_or_else(|| "UTF-8".to_string());

        // Gate 3: binary, unknown, cross-family ambiguous (under a declared preference) and mixed EOL.
        let (target_enc, add_bom, target_eol) = match &snap_opt {
            None => {
                let utf8_target = target == "UTF-8";
                (target.clone(), content_starts_with_bom(utf8_content) && utf8_target, rule.new_file_line_ending.unwrap_or(LineEndingKind::NONE))
            }
            Some(snap) => {
                let v = &snap.verdict;
                if v.kind == FileKind::Binary {
                    return Err(format!("[BINARY_FILE; not_applied] Gate 3 refused binary file: {}", validated.display()));
                }
                if v.kind == FileKind::Unknown {
                    return Err(format!("[UNKNOWN_ENCODING; not_applied] Gate 3 refused unknown encoding: {}", validated.display()));
                }
                let non_ascii_changed = snap
                    .text
                    .chars()
                    .filter(|c| !c.is_ascii())
                    .ne(utf8_content.chars().filter(|c| !c.is_ascii()));
                if v.cross_family_ambiguous && is_adaptive && non_ascii_changed && !rule.force {
                    return Err(format!(
                        "[AMBIGUOUS_ENCODING; not_applied] Gate 3 refused cross-family ambiguous file ({}): {}",
                        v.candidates.join("/"),
                        validated.display()
                    ));
                }
                if snap.eol == LineEndingKind::MIXED {
                    return Err(format!(
                        "[MIXED_EOL; not_applied] Refused to write {}: file contains mixed CRLF and LF line endings. Normalize via charset_fix(action='normalize_eol') first.",
                        validated.display()
                    ));
                }
                match v.kind {
                    FileKind::Ascii => (target.clone(), bom_flag_for(&target, false, utf8_content), snap.eol),
                    FileKind::Utf8 | FileKind::Utf8Bom => {
                        let wants_other = target != "UTF-8";
                        let may_convert = rule.force || !rule.protect_utf8;
                        if wants_other && may_convert {
                            reject_if_bom_into_gb(utf8_content, &target, rule.force)?;
                            (target.clone(), false, snap.eol)
                        } else {
                            ("UTF-8".to_string(), v.kind == FileKind::Utf8Bom, snap.eol)
                        }
                    }
                    FileKind::Utf16le | FileKind::Utf16be => {
                        let keep = v.encoding.clone();
                        let force_convert = rule.force && target != keep;
                        let enc = if force_convert { target.clone() } else { keep };
                        let bom = matches!(enc.as_str(), "UTF-16LE" | "UTF-16BE");
                        (enc, bom, snap.eol)
                    }
                    FileKind::Cjk => {
                        let detected = if rule.write_intent.is_none() { Some(v.encoding.clone()) } else { None };
                        let enc = detected.clone().unwrap_or_else(|| target.clone());
                        if !rule.force && !exact_round_trip(prev_raw.as_deref().unwrap_or(&[]), &enc) {
                            return Err(format!(
                                "[GATE3_REJECTED; not_applied] 拒写 {}：磁盘字节判定为 {}，目标写编码 {}{}无法无损表示原文件字节（逐字节回环不相等）。若需强制转换，请在该 pattern 上设置 \"force\": true。",
                                validated.display(),
                                v.encoding,
                                enc,
                                rule.matched_pattern.as_deref().map(|p| format!("（来自 override \"{p}\"）")).unwrap_or_default()
                            ));
                        }
                        (enc, v.bom, snap.eol)
                    }
                    _ => (v.encoding.clone(), v.bom, snap.eol),
                }
            }
        };

        // Gate 1: restore EOL & strict lossless encoding under the configured unmappable policy.
        let restored = match target_eol {
            LineEndingKind::CRLF => restore_line_endings(utf8_content, LineEndingKind::CRLF),
            LineEndingKind::LF => restore_line_endings(utf8_content, LineEndingKind::LF),
            _ => utf8_content.to_string(),
        };
        let (target_enc, encoded) = self.encode_with_policy(&restored, &target_enc, add_bom, &rule).map_err(|e| {
            format!("[UNMAPPABLE; not_applied] Gate 1 refused write to {} ({target_enc}): {e}", validated.display())
        })?;

        let changed = match &prev_raw {
            Some(prev) => *prev != encoded,
            None => true,
        };
        let new_version = if !changed {
            actual_version
        } else {
            sha1_hex(&encoded)
        };
        let final_eol = if !changed {
            target_eol
        } else {
            detect_line_ending(&encoded, &target_enc)
        };

        Ok(PreparedWrite {
            abs_path: validated,
            key,
            existed,
            prev_raw,
            encoded,
            target_enc,
            add_bom,
            final_eol,
            changed,
            new_version,
        })
    }

    /// Commit an already-validated `PreparedWrite` atomically with `sync_all`, Gate 2 read-back verification,
    /// and identity-recorded undo journaling.
    pub(crate) fn commit_prepared_write_locked(
        &self,
        plan: PreparedWrite,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
    ) -> Result<WriteOutcome, String> {
        if !plan.changed {
            self.record_baseline(&plan.key, &plan.new_version, caller_id);
            return Ok(WriteOutcome {
                applied: false,
                changed: false,
                verified: true,
                committed: false,
                version: plan.new_version,
                encoding: plan.target_enc,
                bom: plan.add_bom,
                eol: plan.final_eol.as_str().to_string(),
                bytes_on_disk: plan.encoded.len(),
                undo_id: None,
            });
        }

        if !plan.existed {
            if let Some(parent) = plan.abs_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("[WRITE_FAILED; not_applied] Failed creating parent dir: {e}"))?;
            }
        }
        atomic_replace_with_retries(&plan.abs_path, &plan.encoded)?;

        // Gate 2 post-write verification (single handle read + OS FileIdentity query)
        let after_identity = verify_written_bytes_and_identity(&plan.abs_path, &plan.encoded).map_err(|e| {
            self.invalidate_path(&plan.abs_path);
            e
        })?;
        let undo_id = self.push_undo(UndoEntry {
            id: self.allocate_undo_id(),
            batch_id,
            op: op_name.to_string(),
            abs_path: canonical_lock_path(&plan.abs_path),
            before: plan.prev_raw,
            after: Some(plan.encoded.clone()),
            after_identity,
        });
        self.invalidate_path(&plan.abs_path);
        self.record_baseline(&plan.key, &plan.new_version, caller_id);

        Ok(WriteOutcome {
            applied: true,
            changed: true,
            verified: true,
            committed: false,
            version: plan.new_version,
            encoding: plan.target_enc,
            bom: plan.add_bom,
            eol: plan.final_eol.as_str().to_string(),
            bytes_on_disk: plan.encoded.len(),
            undo_id: Some(undo_id),
        })
    }

    pub(crate) fn write_file_locked(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
    ) -> Result<WriteOutcome, String> {
        let plan = self.prepare_write_locked(abs_path, utf8_content, expected_version, caller_id, None)?;
        self.commit_prepared_write_locked(plan, caller_id, batch_id, op_name)
    }

    pub fn normalize_eol(
        &self,
        abs_path: &Path,
        target: LineEndingKind,
        dry_run: bool,
    ) -> Result<(bool, String), String> {
        let validated = validate_writable_path(abs_path)?;
        with_path_locks(&[validated.clone()], || {
            let _ = assert_writable_regular_target(&validated)?;
            let raw = fs::read(&validated)
                .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot read {}: {e}", validated.display()))?;
            let cfg = self.find_config_hint(validated.parent().unwrap_or(&validated));
            let pref = cfg.as_deref().or(self.default_encoding.as_deref());
            let v = classify_bytes(&raw, pref, self.prefer_legacy_over_utf8);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                return Err(format!("[BINARY_FILE; not_applied] Cannot normalize non-text file: {}", validated.display()));
            }
            let cur_eol = detect_line_ending(&raw, &v.encoding);
            if cur_eol == target || cur_eol == LineEndingKind::NONE {
                return Ok((false, format!("{} already uses {} (no change).", validated.display(), cur_eol.as_str())));
            }
            let text = decode_strict(&raw, &v.encoding)
                .ok_or_else(|| format!("[UNKNOWN_ENCODING; not_applied] Cannot decode {}", validated.display()))?;
            let normalized = restore_line_endings(&text, target);
            let encoded = encode_strict(&normalized, &v.encoding, v.bom)
                .map_err(|e| format!("[UNMAPPABLE; not_applied] {e}"))?;
            if dry_run {
                return Ok((true, format!("[dry-run] Would normalize {} from {} to {}", validated.display(), cur_eol.as_str(), target.as_str())));
            }
            atomic_replace_with_retries(&validated, &encoded)?;
            // Gate 2 read-back verification (single handle read + OS FileIdentity query)
            let after_identity = verify_written_bytes_and_identity(&validated, &encoded).map_err(|e| {
                self.invalidate_path(&validated);
                e
            })?;
            self.push_undo(UndoEntry {
                id: self.allocate_undo_id(),
                batch_id: None,
                op: "normalize_eol".into(),
                abs_path: canonical_lock_path(&validated),
                before: Some(raw),
                after: Some(encoded.clone()),
                after_identity,
            });
            self.invalidate_path(&validated);
            let key = canonical_lock_key(&validated);
            self.record_baseline(&key, &sha1_hex(&encoded), None);
            Ok((true, format!("Normalized {} to {} ({}, BOM={}).", validated.display(), target.as_str(), v.encoding, v.bom)))
        })
    }

    pub fn convert_encoding(
        &self,
        abs_path: &Path,
        target_enc_label: &str,
        bom_override: Option<bool>,
        dry_run: bool,
    ) -> Result<(bool, String), String> {
        let target_enc = normalize_encoding(target_enc_label)
            .map_err(|e| format!("[INVALID_INPUT; not_applied] {e}"))?;
        let validated = validate_writable_path(abs_path)?;
        with_path_locks(&[validated.clone()], || {
            let _ = assert_writable_regular_target(&validated)?;
            let raw = fs::read(&validated)
                .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot read {}: {e}", validated.display()))?;
            let cfg = self.find_config_hint(validated.parent().unwrap_or(&validated));
            let pref = cfg.as_deref().or(self.default_encoding.as_deref());
            let v = classify_bytes(&raw, pref, self.prefer_legacy_over_utf8);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                return Err(format!("[BINARY_FILE; not_applied] Cannot convert non-text file: {}", validated.display()));
            }
            if detect_line_ending(&raw, &v.encoding) == LineEndingKind::MIXED {
                return Err(format!("[MIXED_EOL; not_applied] Normalize mixed line endings before converting {}.", validated.display()));
            }
            let text = decode_strict(&raw, &v.encoding)
                .ok_or_else(|| format!("[UNKNOWN_ENCODING; not_applied] Cannot decode {}", validated.display()))?;
            let add_bom = bom_override.unwrap_or(target_enc == "UTF-16LE" || target_enc == "UTF-16BE");
            let encoded = encode_strict(&text, target_enc, add_bom)
                .map_err(|e| format!("[UNMAPPABLE; not_applied] Gate 1 refused conversion to {target_enc}: {e}"))?;
            if encoded == raw {
                return Ok((false, format!("{} is already {target_enc} (no change).", validated.display())));
            }
            if dry_run {
                return Ok((true, format!("[dry-run] Would convert {} from {} to {target_enc} ({}B -> {}B)", validated.display(), v.encoding, raw.len(), encoded.len())));
            }
            atomic_replace_with_retries(&validated, &encoded)?;
            // Gate 2 read-back verification (single handle read + OS FileIdentity query)
            let after_identity = verify_written_bytes_and_identity(&validated, &encoded).map_err(|e| {
                self.invalidate_path(&validated);
                e
            })?;
            self.push_undo(UndoEntry {
                id: self.allocate_undo_id(),
                batch_id: None,
                op: "convert".into(),
                abs_path: canonical_lock_path(&validated),
                before: Some(raw),
                after: Some(encoded.clone()),
                after_identity,
            });
            self.invalidate_path(&validated);
            let key = canonical_lock_key(&validated);
            self.record_baseline(&key, &sha1_hex(&encoded), None);
            Ok((true, format!("Converted {} from {} to {target_enc} (BOM={add_bom}).", validated.display(), v.encoding)))
        })
    }

    /// Pre-check undo capacity before committing a batch (`Move` consumes 2 entries).
    pub fn ensure_undo_capacity(&self, needed: usize) -> Result<(), String> {
        if needed > MAX_UNDO_ENTRIES {
            return Err(format!(
                "[UNDO_LIMIT; not_applied] Batch requires {needed} undo entries, exceeding limit ({MAX_UNDO_ENTRIES})."
            ));
        }
        Ok(())
    }

    /// Verify on-disk state matches recorded `after` bytes & identity before modifying disk or consuming journal!
    pub fn undo_last(&self, target_spec: Option<&str>, base_cwd: &Path, dry_run: bool) -> Result<Vec<UndoOutcomeItem>, String> {
        // Phase 1: Select candidate entries WITHOUT removing them from the journal yet.
        let (selected_ids, targets): (Vec<u64>, Vec<UndoEntry>) = {
            let j = self.journal.lock();
            if j.is_empty() {
                return Err("[NOT_FOUND; not_applied] Undo journal is empty.".into());
            }
            let spec = target_spec.map(str::trim).filter(|s| !s.is_empty());
            let entries: Vec<UndoEntry> = if let Some(s) = spec {
                if let Some(bid_str) = s.strip_prefix('b') {
                    if let Ok(bid) = bid_str.parse::<u64>() {
                        let list: Vec<UndoEntry> = j.iter().rev().filter(|e| e.batch_id == Some(bid)).cloned().collect();
                        if list.is_empty() {
                            return Err(format!("[NOT_FOUND; not_applied] No undo batch b{bid} found."));
                        }
                        list
                    } else {
                        let tk = canonical_lock_key(&base_cwd.join(s));
                        let idx = j.iter().rposition(|e| canonical_lock_key(&e.abs_path) == tk)
                            .ok_or_else(|| "[NOT_FOUND; not_applied] No matching undo entry.".to_string())?;
                        vec![j[idx].clone()]
                    }
                } else if let Some(id_str) = s.strip_prefix('#') {
                    let uid = id_str.parse::<u64>()
                        .map_err(|_| format!("[INVALID_INPUT; not_applied] Invalid undo id: {s}"))?;
                    let idx = j.iter().rposition(|e| e.id == uid)
                        .ok_or_else(|| format!("[NOT_FOUND; not_applied] No undo entry #{uid} found."))?;
                    vec![j[idx].clone()]
                } else {
                    let tk = canonical_lock_key(&base_cwd.join(s));
                    let idx = j.iter().rposition(|e| canonical_lock_key(&e.abs_path) == tk)
                        .ok_or_else(|| "[NOT_FOUND; not_applied] No matching undo entry.".to_string())?;
                    vec![j[idx].clone()]
                }
            } else {
                let last = &j[j.len() - 1];
                if let Some(bid) = last.batch_id {
                    j.iter().rev().filter(|e| e.batch_id == Some(bid)).cloned().collect()
                } else {
                    vec![last.clone()]
                }
            };
            let ids = entries.iter().map(|e| e.id).collect();
            (ids, entries)
        };

        let paths: Vec<PathBuf> = targets.iter().map(|e| e.abs_path.clone()).collect();
        with_path_locks(&paths, || {
            // Phase 2: Pre-verify ALL targets against expected post-write bytes & identity BEFORE mutating disk or consuming journal!
            for entry in &targets {
                match &entry.after {
                    Some(expected_after) => {
                        let (_, live_id) = assert_writable_regular_target(&entry.abs_path)?;
                        if let (Some(exp_id), Some(cur_id)) = (entry.after_identity, live_id) {
                            if exp_id.dev != cur_id.dev || exp_id.ino != cur_id.ino {
                                return Err(format!(
                                    "[CONFLICT; not_applied] Refused undo for {}: file identity (dev/ino) changed externally; journal entry preserved.",
                                    entry.abs_path.display()
                                ));
                            }
                        }
                        let live_bytes = fs::read(&entry.abs_path).map_err(|e| {
                            format!("[CONFLICT; not_applied] Cannot verify {} before undo: {e}", entry.abs_path.display())
                        })?;
                        if live_bytes != *expected_after {
                            return Err(format!(
                                "[CONFLICT; not_applied] Refused undo for {}: file was modified externally after recorded write; journal entry preserved.",
                                entry.abs_path.display()
                            ));
                        }
                    }
                    None => {
                        // Recorded op was a delete; target must still be absent before restoring `before`.
                        if fs::symlink_metadata(&entry.abs_path).is_ok() {
                            return Err(format!(
                                "[CONFLICT; not_applied] Refused undo restore for {}: a new file now exists at that path; journal entry preserved.",
                                entry.abs_path.display()
                            ));
                        }
                    }
                }
            }

            let mut items = Vec::with_capacity(targets.len());
            if dry_run {
                for entry in &targets {
                    let action = if entry.before.is_some() { "restored" } else { "removed" };
                    items.push(UndoOutcomeItem {
                        id: entry.id,
                        op: entry.op.clone(),
                        action: action.to_string(),
                        path: entry.abs_path.to_string_lossy().into_owned(),
                    });
                }
                return Ok(items);
            }

            // Phase 3: Apply undo entries and consume only completed entries from the journal.
            let mut completed_ids: Vec<u64> = Vec::with_capacity(targets.len());
            for entry in &targets {
                let action = if entry.before.is_some() { "restored" } else { "removed" };
                let step_res: Result<(), String> = if let Some(ref before) = entry.before {
                    if let Some(parent) = entry.abs_path.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    atomic_replace_with_retries(&entry.abs_path, before).and_then(|()| {
                        let written = fs::read(&entry.abs_path).map_err(|e| {
                            format!("[ROLLBACK_FAILED; uncertain] Undo read-back failed for {}: {e}", entry.abs_path.display())
                        })?;
                        if written != *before {
                            return Err(format!("[ROLLBACK_FAILED; uncertain] Undo read-back mismatch for {}.", entry.abs_path.display()));
                        }
                        let new_id = file_identity_for_path(&entry.abs_path);
                        let k = canonical_lock_key(&entry.abs_path);
                        self.record_baseline(&k, &sha1_hex(before), None);
                        // Refresh immediately preceding journal entry's after_identity so chained undos stay valid!
                        let mut j = self.journal.lock();
                        for prev in j.iter_mut().rev() {
                            if prev.id != entry.id
                                && canonical_lock_key(&prev.abs_path) == k
                                && prev.after.as_deref() == Some(before.as_slice())
                            {
                                prev.after_identity = new_id;
                                break;
                            }
                        }
                        Ok(())
                    })
                } else {
                    fs::remove_file(&entry.abs_path)
                        .map_err(|e| format!("[ROLLBACK_FAILED; uncertain] Undo remove failed for {}: {e}", entry.abs_path.display()))
                        .map(|()| {
                            let k = canonical_lock_key(&entry.abs_path);
                            self.remove_baseline(&k, None);
                        })
                };

                if let Err(err) = step_res {
                    // Remove only already-completed entries from journal, preserve un-undone ones!
                    if !completed_ids.is_empty() {
                        self.journal.lock().retain(|e| !completed_ids.contains(&e.id));
                        return Err(format!(
                            "[ROLLBACK_FAILED; uncertain] Partial undo ({} completed): {err}",
                            completed_ids.len()
                        ));
                    }
                    return Err(err);
                }

                self.invalidate_path(&entry.abs_path);
                completed_ids.push(entry.id);
                items.push(UndoOutcomeItem {
                    id: entry.id,
                    op: entry.op.clone(),
                    action: action.to_string(),
                    path: entry.abs_path.to_string_lossy().into_owned(),
                });
            }

            self.journal.lock().retain(|e| !selected_ids.contains(&e.id));
            Ok(items)
        })
    }

    /// Push an undo entry, evicting by WHOLE `batch_id` group whenever journal capacity is reached
    /// so a multi-file batch is never left partially evicted.
    pub fn push_undo(&self, entry: UndoEntry) -> u64 {
        let id = entry.id;
        let mut j = self.journal.lock();
        while j.len() >= MAX_UNDO_ENTRIES {
            let oldest_batch = j[0].batch_id;
            if let Some(bid) = oldest_batch {
                j.retain(|e| e.batch_id != Some(bid));
            } else {
                j.remove(0);
            }
        }
        j.push(entry);
        id
    }

    pub fn auto_fix_mixed_eol(&self, root: &Path, dry_run: bool) -> Result<(usize, Vec<String>), String> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        for entry in ignore::WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .build()
            .flatten()
        {
            if candidates.len() >= 500 {
                break;
            }
            if entry.file_type().map(|t| t.is_file() && !t.is_symlink()).unwrap_or(false) {
                candidates.push(entry.into_path());
            }
        }
        candidates.sort();
        let mut fixed = Vec::new();
        for p in candidates {
            let Ok(raw) = fs::read(&p) else { continue };
            if raw.is_empty() || raw.len() > 2 * 1024 * 1024 || is_image_header(&raw) {
                continue;
            }
            let cfg = self.find_config_hint(p.parent().unwrap_or(&p));
            let pref = cfg.as_deref().or(self.default_encoding.as_deref());
            let v = classify_bytes(&raw, pref, self.prefer_legacy_over_utf8);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                continue;
            }
            if detect_line_ending(&raw, &v.encoding) == LineEndingKind::MIXED {
                let dom = dominant_line_ending(&raw, &v.encoding);
                let (changed, _) = self.normalize_eol(&p, dom, dry_run)?;
                if changed {
                    let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                    fixed.push(format!("{rel} -> {}", dom.as_str()));
                }
            }
        }
        Ok((fixed.len(), fixed))
    }
}


fn content_starts_with_bom(text: &str) -> bool {
    text.chars().next() == Some('\u{feff}')
}

/// Mirrors `bomFlagFor` in src/resolve.ts.
fn bom_flag_for(encoding: &str, had_bom: bool, content: &str) -> bool {
    match encoding {
        "UTF-16LE" | "UTF-16BE" => true,
        "UTF-8" => had_bom || content_starts_with_bom(content),
        _ => false,
    }
}

/// Mirrors `rejectIfBomIntoGB`: a leading U+FEFF headed for a GB-family codec would become '?'.
fn reject_if_bom_into_gb(content: &str, encoding: &str, force: bool) -> Result<(), String> {
    if !content_starts_with_bom(content) || force || !matches!(encoding, "GBK" | "GB18030" | "GB2312") {
        return Ok(());
    }
    Err(format!("[GATE3_REJECTED; not_applied] 拒写：内容含前导 U+FEFF（BOM），目标编码 {encoding} 会将其写成 '?'。请去掉 BOM 字符或设置 \"force\": true。"))
}

impl CharsetStore {
    /// Gate 1 encoding under the configured unmappable policy, mirroring src/operations.ts::applyGate1.
    fn encode_with_policy(&self, text: &str, encoding: &str, add_bom: bool, rule: &EffectiveRule) -> Result<(String, Vec<u8>), String> {
        let enc = normalize_encoding(encoding).map_err(|e| e.to_string())?;
        let attempt = |t: &str, e: &str| encode_strict(t, e, add_bom && e == enc).map(|b| (e.to_string(), b));
        match attempt(text, enc) {
            Ok(ok) => return Ok(ok),
            Err(err @ EncodeError::ContainsNul) => return Err(err.to_string()),
            Err(err @ EncodeError::UnsupportedEncoding(_)) => return Err(err.to_string()),
            Err(EncodeError::Unmappable(_)) => {}
        }
        match rule.unmappable {
            UnmappablePolicy::Escape => match escape_unmappable(text, enc) {
                Ok(escaped) => attempt(&escaped, enc).map_err(|err| err.to_string()),
                Err(e) => Err(e.to_string()),
            },
            UnmappablePolicy::DropToGb18030 if matches!(enc, "GBK" | "GB2312") => attempt(text, "GB18030").map_err(|err| err.to_string()),
            _ => attempt(text, enc).map_err(|err| err.to_string()),
        }
    }
}

/// Replace code points the codec cannot represent with `\uXXXX` escapes (Node `escapeUnmappable`).
fn escape_unmappable(text: &str, norm: &str) -> Result<String, EncodeError> {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let mut probe = [0u8; 4];
        let encodable = encode_strict(ch.encode_utf8(&mut probe), norm, false).is_ok();
        if encodable {
            out.push(ch);
        } else {
            // Node writes lowercase hex and UTF-16 surrogate pairs for astral code points.
            let c = ch as u32;
            if c > 0xFFFF {
                let hi = 0xD800 + ((c - 0x10000) >> 10);
                let lo = 0xDC00 + ((c - 0x10000) & 0x3FF);
                out.push_str(&format!("\\u{hi:04x}\\u{lo:04x}"));
            } else {
                out.push_str(&format!("\\u{c:04x}"));
            }
        }
    }
    Ok(out)
}

pub fn sha1_hex(bytes: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(bytes);
    let digest = h.finalize();
    let mut s = String::with_capacity(40);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// Atomic same-directory temp file + `sync_all` + Windows transient-lock retry rename.
pub fn atomic_replace_with_retries(abs_path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = abs_path
        .parent()
        .ok_or_else(|| format!("Target path has no parent directory: {}", abs_path.display()))?;
    let base = abs_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_path = dir.join(format!(".{base}.pi-charset.{}.{nonce}.tmp", std::process::id()));

    // A replacement inherits the directory's default mode, not the target's; carry the original permission
    // bits over so a 0750 script does not silently become 0644 (Node keeps them the same way).
    #[cfg(unix)]
    let original_mode: Option<u32> = fs::metadata(abs_path).ok().map(|m| {
        use std::os::unix::fs::MetadataExt;
        m.mode() & 0o7777
    });

    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("[TEMP_WRITE_FAILED; not_applied] Cannot create temp file {}: {e}", tmp_path.display()))?;
        if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
            drop(f);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("[TEMP_WRITE_FAILED; not_applied] Failed writing temp file: {e}"));
        }
    }
    #[cfg(unix)]
    if let Some(mode) = original_mode {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode));
    }

    let retry_ms = [0u64, 8, 16, 32, 64, 128];
    let mut last_err = None;
    for &delay in &retry_ms {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        match fs::rename(&tmp_path, abs_path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                use std::io::ErrorKind;
                let transient = matches!(
                    e.kind(),
                    ErrorKind::PermissionDenied | ErrorKind::AlreadyExists
                );
                last_err = Some(e);
                if !transient {
                    break;
                }
            }
        }
    }
    let _ = fs::remove_file(&tmp_path);
    Err(format!(
        "[WRITE_FAILED; not_applied] Atomic rename failed for {}: {}",
        abs_path.display(),
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

/// Gate 2 verification: open target once, verify exact bytes match `expected`, and capture true OS `FileIdentity`
/// from the same open file handle (zero extra `CreateFileW` on Windows).
fn verify_written_bytes_and_identity(
    abs_path: &Path,
    expected: &[u8],
) -> Result<Option<FileIdentity>, String> {
    let mut f = fs::File::open(abs_path).map_err(|e| {
        format!(
            "[WRITE_VERIFY_FAILED; uncertain] Gate 2 cannot re-read {}: {e}",
            abs_path.display()
        )
    })?;
    let mut written = Vec::with_capacity(expected.len());
    f.read_to_end(&mut written).map_err(|e| {
        format!(
            "[WRITE_VERIFY_FAILED; uncertain] Gate 2 failed reading {}: {e}",
            abs_path.display()
        )
    })?;
    if written != expected {
        return Err(format!(
            "[WRITE_VERIFY_FAILED; uncertain] Gate 2 mismatch on {} ({}B vs {}B); preserved disk state without rollback.",
            abs_path.display(),
            written.len(),
            expected.len()
        ));
    }
    Ok(file_identity_for_file(&f))
}

pub fn strip_bom_len_from_raw(raw: &[u8], norm_enc: &str) -> usize {
    leading_bom_len(raw, norm_enc)
}
