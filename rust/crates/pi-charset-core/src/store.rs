//! Unified snapshot store, in-flight cold-read coalescing, Gate 1/2/3 verified atomic writes,
//! per-caller read receipts, zero-config sibling inference, and undo journaling.

use crate::encoding::{
    classify_bytes, decode_strict, detect_line_ending, dominant_line_ending, encode_strict,
    is_image_header, leading_bom_len, normalize_encoding, restore_line_endings, FileKind,
    LineEndingKind, Verdict,
};
use crate::lock::{canonical_lock_key, canonical_lock_path, normalize_path_key, with_path_locks};
use crate::read_view::{extract_all_symbols, SymbolEntry};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use sha1::{Digest as Sha1Digest, Sha1};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_CACHE_BYTES: usize = 32 * 1024 * 1024;
const MAX_SINGLE_CACHE_BYTES: usize = 4 * 1024 * 1024;
const MAX_UNDO_ENTRIES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ns: u128,
}

impl FileStamp {
    pub fn from_meta(meta: &fs::Metadata) -> Self {
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        Self {
            size: meta.len(),
            mtime_ns,
        }
    }
}

#[derive(Debug, Clone)]
pub struct FileSnapshot {
    pub abs_path: PathBuf,
    pub key: String,
    pub stamp: FileStamp,
    pub raw: Arc<Vec<u8>>,
    pub text: Arc<String>,
    pub sha1: String,
    pub verdict: Verdict,
    pub encoding: String,
    pub bom: bool,
    pub eol: LineEndingKind,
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
    /// Global observed SHA-1 baselines per canonical path key.
    baselines: Mutex<HashMap<String, String>>,
    /// Per-caller isolated SHA-1 baselines (`callerId -> pathKey -> sha1`).
    caller_baselines: Mutex<HashMap<String, HashMap<String, String>>>,
    /// Bounded undo journal.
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

impl CharsetStore {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(HashMap::new()),
            cache_bytes: AtomicU64::new(0),
            in_flight: Mutex::new(HashMap::new()),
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

    pub fn lookup_baseline(&self, key: &str, caller_id: Option<&str>) -> Option<String> {
        if let Some(cid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(v) = self
                .caller_baselines
                .lock()
                .get(cid)
                .and_then(|m| m.get(key))
                .cloned()
            {
                return Some(v);
            }
        }
        self.baselines.lock().get(key).cloned()
    }

    pub fn invalidate_path(&self, abs_path: &Path) {
        let key1 = normalize_path_key(abs_path);
        let key2 = canonical_lock_key(abs_path);
        let mut cache = self.cache.lock();
        for k in [key1, key2] {
            if let Some(old) = cache.remove(&k) {
                let sz = (old.raw.len() + old.text.len()) as u64;
                self.cache_bytes.fetch_sub(sz.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
            }
        }
    }

    /// Read a text file with live `FileStamp` validation, bounded cache, and in-flight cold-read coalescing.
    /// N simultaneous cold reads of the exact same path+stamp share 1 disk read, 1 decode, and 1 SHA-1.
    pub fn read_snapshot(
        &self,
        abs_path: &Path,
        caller_id: Option<&str>,
    ) -> Result<Arc<FileSnapshot>, String> {
        let meta = fs::metadata(abs_path)
            .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot stat {}: {e}", abs_path.display()))?;
        if !meta.is_file() {
            return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
        }
        let stamp = FileStamp::from_meta(&meta);
        let key = normalize_path_key(abs_path);

        // 1. Warm cache fast path
        if let Some(hit) = self.cache.lock().get(&key).cloned() {
            if hit.stamp == stamp {
                self.record_baseline(&hit.key, &hit.sha1, caller_id);
                return Ok(hit);
            }
        }

        // 2. In-flight coalescing key (path + size + mtime_ns)
        let inflight_key = format!("{key}\0{}\0{}", stamp.size, stamp.mtime_ns);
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
            let res = guard.as_ref().unwrap().clone();
            if let Ok(ref snap) = res {
                self.record_baseline(&snap.key, &snap.sha1, caller_id);
            }
            return res;
        }

        // Leader executes the actual single disk read + classify + decode + SHA-1
        let result = self.load_snapshot_uncached(abs_path, stamp);
        if let Ok(ref snap) = result {
            self.record_baseline(&snap.key, &snap.sha1, caller_id);
            if snap.raw.len() <= MAX_SINGLE_CACHE_BYTES {
                let mem = (snap.raw.len() + snap.text.len()) as u64;
                let mut cache = self.cache.lock();
                if self.cache_bytes.load(Ordering::Relaxed) + mem > MAX_CACHE_BYTES as u64 {
                    cache.clear();
                    self.cache_bytes.store(0, Ordering::Relaxed);
                }
                cache.insert(key, Arc::clone(snap));
                self.cache_bytes.fetch_add(mem, Ordering::Relaxed);
            }
        }

        // Publish result to all coalesced waiters and remove from in_flight map
        self.in_flight.lock().remove(&inflight_key);
        let (lock, cvar) = &*slot;
        *lock.lock() = Some(result.clone());
        cvar.notify_all();
        result
    }

    fn load_snapshot_uncached(&self, abs_path: &Path, stamp: FileStamp) -> Result<Arc<FileSnapshot>, String> {
        let raw = fs::read(abs_path)
            .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
        if is_image_header(&raw) {
            return Err(format!(
                "[BINARY_FILE; not_applied] {} ({}B) is an image file; use a binary reader.",
                abs_path.display(),
                raw.len()
            ));
        }
        let cfg = self.find_config_hint(abs_path.parent().unwrap_or(abs_path));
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
        let canon = canonical_lock_path(abs_path);
        let key = normalize_path_key(&canon);

        Ok(Arc::new(FileSnapshot {
            abs_path: canon,
            key,
            stamp,
            raw: Arc::new(raw),
            text: Arc::new(text),
            sha1,
            verdict,
            encoding: enc,
            bom: false, // set accurately from verdict below
            eol,
            symbols: Arc::new(Mutex::new(None)),
        }))
        .map(|mut arc| {
            if let Some(inner) = Arc::get_mut(&mut arc) {
                inner.bom = inner.verdict.bom;
            }
            arc
        })
    }

    /// Lightweight `.pi-charset.json` discovery walking up from `start_dir`.
    pub fn find_config_hint(&self, start_dir: &Path) -> Option<String> {
        let mut cur = start_dir.to_path_buf();
        loop {
            let cfg_path = cur.join(".pi-charset.json");
            if let Ok(content) = fs::read_to_string(&cfg_path) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                    if let Some(enc) = val.get("sourceEncoding").and_then(|v| v.as_str()) {
                        if let Ok(norm) = normalize_encoding(enc) {
                            return Some(norm.to_string());
                        }
                    }
                }
            }
            if !cur.pop() {
                break;
            }
        }
        None
    }

    /// Infer dominant legacy encoding and EOL from sibling files in `dir` for new/pure-ASCII files.
    pub fn infer_sibling_convention(&self, dir: &Path, ext: &str) -> (String, Option<LineEndingKind>) {
        // UTF-8-native modern formats never inherit legacy CJK from C siblings.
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
            let meta = match fs::metadata(&p) {
                Ok(m) if m.len() > 0 && m.len() <= 256 * 1024 => m,
                _ => continue,
            };
            let _ = meta;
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

    /// Gate 1/2/3 encoding-safe atomic write with cooperative cross-process locking,
    /// `expectedVersion` / per-caller stale guard, validated no-op fast path, `sync_all`, Gate 2 verify, and undo journal.
    pub fn write_file_safe(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
    ) -> Result<WriteOutcome, String> {
        with_path_locks(&[abs_path.to_path_buf()], || {
            self.write_file_locked(abs_path, utf8_content, expected_version, caller_id, batch_id, op_name)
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
        // 1. Preflight symlink / regular-file / read-only check (single metadata call; reuse cached raw when stamp matches)
        let mut existed = false;
        let mut live_stamp: Option<FileStamp> = None;
        match fs::symlink_metadata(abs_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("[UNSUPPORTED_FILE; not_applied] Refused to write symbolic link: {}", abs_path.display()));
                }
                if !meta.is_file() {
                    return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
                }
                if meta.permissions().readonly() {
                    return Err(format!("[PERMISSION_DENIED; not_applied] Refused to write read-only file: {}", abs_path.display()));
                }
                existed = true;
                live_stamp = Some(FileStamp::from_meta(&meta));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("[WRITE_FAILED; not_applied] Cannot inspect {}: {e}", abs_path.display())),
        }

        // Reuse already-classified snapshot under the lock when FileStamp matches (saves redundant read + classify on edit & no-op!).
        let norm_key = normalize_path_key(abs_path);
        let cached_snap = live_stamp.and_then(|st| {
            self.cache.lock().get(&norm_key).cloned().filter(|s| s.stamp == st)
        });
        let prev_raw: Option<Vec<u8>> = if existed {
            if let Some(ref snap) = cached_snap {
                Some((*snap.raw).clone())
            } else {
                Some(fs::read(abs_path).map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?)
            }
        } else {
            None
        };

        let key = cached_snap.as_ref().map(|s| s.key.clone()).unwrap_or_else(|| canonical_lock_key(abs_path));
        let actual_version = if let Some(ref snap) = cached_snap {
            snap.sha1.clone()
        } else {
            match &prev_raw {
                Some(b) => sha1_hex(b),
                None => "absent".to_string(),
            }
        };

        // 2. Request-level `expectedVersion` and per-caller baseline conflict check
        if let Some(exp) = expected_version {
            if actual_version != exp {
                return Err(format!(
                    "[STALE_VERSION; not_applied] Refused to write {}: expectedVersion={exp} does not match on-disk version ({actual_version}). Re-read before writing.",
                    abs_path.display()
                ));
            }
        } else if let Some(obs) = self.lookup_baseline(&key, caller_id) {
            if obs != actual_version {
                return Err(format!(
                    "[STALE_READ; not_applied] File {} changed externally since last read (expected {obs}, disk {actual_version}). Re-read before writing.",
                    abs_path.display()
                ));
            }
        }

        // 3. Gate 3: classify existing bytes (reuse cached verdict when FileStamp matched; refuse binary/unknown/mixed EOL)
        let cfg = self.find_config_hint(abs_path.parent().unwrap_or(abs_path));
        let pref = cfg.as_deref().or(self.default_encoding.as_deref());
        let (target_enc, add_bom, target_eol) = if let Some(ref raw) = prev_raw {
            let v = if let Some(ref snap) = cached_snap {
                snap.verdict.clone()
            } else {
                classify_bytes(raw, pref, self.prefer_legacy_over_utf8)
            };
            if v.kind == FileKind::Binary {
                return Err(format!("[BINARY_FILE; not_applied] Gate 3 refused binary file: {}", abs_path.display()));
            }
            if v.kind == FileKind::Unknown {
                return Err(format!("[UNKNOWN_ENCODING; not_applied] Gate 3 refused unknown encoding: {}", abs_path.display()));
            }
            if v.cross_family_ambiguous && pref.is_some() {
                return Err(format!(
                    "[AMBIGUOUS_ENCODING; not_applied] Gate 3 refused cross-family ambiguous file ({}): {}",
                    v.candidates.join("/"),
                    abs_path.display()
                ));
            }
            let eol = if let Some(ref snap) = cached_snap {
                snap.eol
            } else {
                detect_line_ending(raw, &v.encoding)
            };
            if eol == LineEndingKind::MIXED {
                return Err(format!(
                    "[MIXED_EOL; not_applied] Refused to write {}: file contains mixed CRLF and LF line endings. Normalize via charset_fix(action='normalize_eol') first.",
                    abs_path.display()
                ));
            }
            let enc = if v.kind == FileKind::Ascii {
                let ext = abs_path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
                let (sib_enc, _) = self.infer_sibling_convention(abs_path.parent().unwrap_or(abs_path), &ext);
                sib_enc
            } else {
                v.encoding
            };
            (enc, v.bom, eol)
        } else {
            let ext = abs_path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            let (sib_enc, sib_eol) = self.infer_sibling_convention(abs_path.parent().unwrap_or(abs_path), &ext);
            (sib_enc, false, sib_eol.unwrap_or(LineEndingKind::NONE))
        };

        // 4. Restore original line endings and enforce Gate 1 strict encoding
        let restored = match target_eol {
            LineEndingKind::CRLF => restore_line_endings(utf8_content, LineEndingKind::CRLF),
            LineEndingKind::LF => restore_line_endings(utf8_content, LineEndingKind::LF),
            _ => utf8_content.to_string(),
        };
        let encoded = encode_strict(&restored, &target_enc, add_bom).map_err(|e| {
            format!("[UNMAPPABLE; not_applied] Gate 1 refused write to {} ({target_enc}): {e}", abs_path.display())
        })?;

        // 5. Validated no-op fast path (preserves mtime/ino and 0 undo bytes)
        if let Some(ref prev) = prev_raw {
            if *prev == encoded {
                let ver = sha1_hex(prev);
                self.record_baseline(&key, &ver, caller_id);
                let final_eol = detect_line_ending(prev, &target_enc);
                return Ok(WriteOutcome {
                    applied: false,
                    changed: false,
                    verified: true,
                    committed: false,
                    version: ver,
                    encoding: target_enc,
                    bom: add_bom,
                    eol: final_eol.as_str().to_string(),
                    bytes_on_disk: prev.len(),
                    undo_id: None,
                });
            }
        }

        // 6. Atomic replace (ensure parent dir only AFTER all gates passed)
        if !existed {
            if let Some(parent) = abs_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("[WRITE_FAILED; not_applied] Failed creating parent dir: {e}"))?;
            }
        }
        atomic_replace_with_retries(abs_path, &encoded)?;

        // 7. Gate 2 post-write verification (re-read and compare exact bytes)
        let written = fs::read(abs_path).map_err(|e| {
            self.invalidate_path(abs_path);
            format!("[WRITE_VERIFY_FAILED; uncertain] Gate 2 cannot re-read {}: {e}", abs_path.display())
        })?;
        if written != encoded {
            self.invalidate_path(abs_path);
            return Err(format!(
                "[WRITE_VERIFY_FAILED; uncertain] Gate 2 mismatch on {} ({}B vs {}B); preserved disk state without rollback.",
                abs_path.display(),
                written.len(),
                encoded.len()
            ));
        }

        // 8. Record undo entry, invalidate cache, and update SHA-1 baseline
        let undo_id = self.push_undo(UndoEntry {
            id: self.next_undo_id.fetch_add(1, Ordering::Relaxed),
            batch_id,
            op: op_name.to_string(),
            abs_path: canonical_lock_path(abs_path),
            before: prev_raw,
            after: Some(encoded.clone()),
        });
        self.invalidate_path(abs_path);
        let new_ver = sha1_hex(&encoded);
        self.record_baseline(&key, &new_ver, caller_id);
        let final_eol = detect_line_ending(&encoded, &target_enc);

        Ok(WriteOutcome {
            applied: true,
            changed: true,
            verified: true,
            committed: false,
            version: new_ver,
            encoding: target_enc,
            bom: add_bom,
            eol: final_eol.as_str().to_string(),
            bytes_on_disk: encoded.len(),
            undo_id: Some(undo_id),
        })
    }

    pub fn normalize_eol(
        &self,
        abs_path: &Path,
        target: LineEndingKind,
        dry_run: bool,
    ) -> Result<(bool, String), String> {
        with_path_locks(&[abs_path.to_path_buf()], || {
            let raw = fs::read(abs_path)
                .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot read {}: {e}", abs_path.display()))?;
            let cfg = self.find_config_hint(abs_path.parent().unwrap_or(abs_path));
            let v = classify_bytes(&raw, cfg.as_deref(), self.prefer_legacy_over_utf8);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                return Err(format!("[BINARY_FILE; not_applied] Cannot normalize non-text file: {}", abs_path.display()));
            }
            let cur_eol = detect_line_ending(&raw, &v.encoding);
            if cur_eol == target || cur_eol == LineEndingKind::NONE {
                return Ok((false, format!("{} already uses {} (no change).", abs_path.display(), cur_eol.as_str())));
            }
            let text = decode_strict(&raw, &v.encoding)
                .ok_or_else(|| format!("[UNKNOWN_ENCODING; not_applied] Cannot decode {}", abs_path.display()))?;
            let normalized = restore_line_endings(&text, target);
            let encoded = encode_strict(&normalized, &v.encoding, v.bom)
                .map_err(|e| format!("[UNMAPPABLE; not_applied] {e}"))?;
            if dry_run {
                return Ok((true, format!("[dry-run] Would normalize {} from {} to {}", abs_path.display(), cur_eol.as_str(), target.as_str())));
            }
            atomic_replace_with_retries(abs_path, &encoded)?;
            self.push_undo(UndoEntry {
                id: self.next_undo_id.fetch_add(1, Ordering::Relaxed),
                batch_id: None,
                op: "normalize_eol".into(),
                abs_path: canonical_lock_path(abs_path),
                before: Some(raw),
                after: Some(encoded.clone()),
            });
            self.invalidate_path(abs_path);
            let key = canonical_lock_key(abs_path);
            self.record_baseline(&key, &sha1_hex(&encoded), None);
            Ok((true, format!("Normalized {} to {} ({}, BOM={}).", abs_path.display(), target.as_str(), v.encoding, v.bom)))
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
        with_path_locks(&[abs_path.to_path_buf()], || {
            let raw = fs::read(abs_path)
                .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot read {}: {e}", abs_path.display()))?;
            let cfg = self.find_config_hint(abs_path.parent().unwrap_or(abs_path));
            let v = classify_bytes(&raw, cfg.as_deref(), self.prefer_legacy_over_utf8);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                return Err(format!("[BINARY_FILE; not_applied] Cannot convert non-text file: {}", abs_path.display()));
            }
            if detect_line_ending(&raw, &v.encoding) == LineEndingKind::MIXED {
                return Err(format!("[MIXED_EOL; not_applied] Normalize mixed line endings before converting {}.", abs_path.display()));
            }
            let text = decode_strict(&raw, &v.encoding)
                .ok_or_else(|| format!("[UNKNOWN_ENCODING; not_applied] Cannot decode {}", abs_path.display()))?;
            let add_bom = bom_override.unwrap_or(target_enc == "UTF-16LE" || target_enc == "UTF-16BE");
            let encoded = encode_strict(&text, target_enc, add_bom)
                .map_err(|e| format!("[UNMAPPABLE; not_applied] Gate 1 refused conversion to {target_enc}: {e}"))?;
            if encoded == raw {
                return Ok((false, format!("{} is already {target_enc} (no change).", abs_path.display())));
            }
            if dry_run {
                return Ok((true, format!("[dry-run] Would convert {} from {} to {target_enc} ({}B -> {}B)", abs_path.display(), v.encoding, raw.len(), encoded.len())));
            }
            atomic_replace_with_retries(abs_path, &encoded)?;
            self.push_undo(UndoEntry {
                id: self.next_undo_id.fetch_add(1, Ordering::Relaxed),
                batch_id: None,
                op: "convert".into(),
                abs_path: canonical_lock_path(abs_path),
                before: Some(raw),
                after: Some(encoded.clone()),
            });
            self.invalidate_path(abs_path);
            let key = canonical_lock_key(abs_path);
            self.record_baseline(&key, &sha1_hex(&encoded), None);
            Ok((true, format!("Converted {} from {} to {target_enc} (BOM={add_bom}).", abs_path.display(), v.encoding)))
        })
    }

    pub fn undo_last(&self, target_path: Option<&Path>, dry_run: bool) -> Result<Vec<UndoOutcomeItem>, String> {
        let targets: Vec<UndoEntry> = {
            let mut j = self.journal.lock();
            if j.is_empty() {
                return Err("[NOT_FOUND; not_applied] Undo journal is empty.".into());
            }
            let target_key = target_path.map(canonical_lock_key);
            let pos = if let Some(ref tk) = target_key {
                j.iter().rposition(|e| canonical_lock_key(&e.abs_path) == *tk)
            } else {
                Some(j.len() - 1)
            };
            let idx = pos.ok_or_else(|| "[NOT_FOUND; not_applied] No matching undo entry.".to_string())?;
            let batch = j[idx].batch_id;
            let entries: Vec<UndoEntry> = if let Some(bid) = batch {
                if target_key.is_none() {
                    if dry_run {
                        j.iter().filter(|e| e.batch_id == Some(bid)).cloned().collect()
                    } else {
                        let mut extracted = Vec::new();
                        let mut i = j.len();
                        while i > 0 {
                            i -= 1;
                            if j[i].batch_id == Some(bid) {
                                extracted.push(j.remove(i));
                            }
                        }
                        extracted
                    }
                } else {
                    vec![if dry_run { j[idx].clone() } else { j.remove(idx) }]
                }
            } else {
                vec![if dry_run { j[idx].clone() } else { j.remove(idx) }]
            };
            entries
        };

        let paths: Vec<PathBuf> = targets.iter().map(|e| e.abs_path.clone()).collect();
        with_path_locks(&paths, || {
            let mut items = Vec::with_capacity(targets.len());
            for entry in &targets {
                let action = if entry.before.is_some() { "restored" } else { "removed" };
                if !dry_run {
                    if let Some(ref before) = entry.before {
                        atomic_replace_with_retries(&entry.abs_path, before)?;
                        let k = canonical_lock_key(&entry.abs_path);
                        self.record_baseline(&k, &sha1_hex(before), None);
                    } else {
                        let _ = fs::remove_file(&entry.abs_path);
                        let k = canonical_lock_key(&entry.abs_path);
                        self.baselines.lock().remove(&k);
                    }
                    self.invalidate_path(&entry.abs_path);
                }
                items.push(UndoOutcomeItem {
                    id: entry.id,
                    op: entry.op.clone(),
                    action: action.to_string(),
                    path: entry.abs_path.to_string_lossy().into_owned(),
                });
            }
            Ok(items)
        })
    }

    pub fn push_undo(&self, entry: UndoEntry) -> u64 {
        let id = entry.id;
        let mut j = self.journal.lock();
        if j.len() >= MAX_UNDO_ENTRIES {
            j.remove(0);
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
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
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
            let v = classify_bytes(&raw, None, false);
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

pub fn strip_bom_len_from_raw(raw: &[u8], norm_enc: &str) -> usize {
    leading_bom_len(raw, norm_enc)
}
