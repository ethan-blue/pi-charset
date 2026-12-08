//! Unified snapshot store, in-flight cold-read coalescing, Gate 1/2/3 verified atomic writes,
//! per-caller read receipts, zero-config sibling inference, and identity-verified undo journaling.

use crate::config::{EffectiveRule, UnmappablePolicy};
use crate::encoding::{
    classify_bytes, decode_strict, detect_line_ending, dominant_line_ending, encode_strict, exact_round_trip,
    is_image_header, leading_bom_len, normalize_encoding, restore_line_endings_cow, EncodeError, FileKind,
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
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
        #[cfg(windows)]
        {
            let _ = id;
            Self::from_meta(meta)
        }
        #[cfg(not(windows))]
        {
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
    }

    #[cfg(windows)]
    pub fn from_win_handle_info(
        info: &windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION,
    ) -> Self {
        let size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
        let lwt = (((info.ftLastWriteTime.dwHighDateTime as u64) << 32)
            | (info.ftLastWriteTime.dwLowDateTime as u64)) as u128;
        let ct = ((info.ftCreationTime.dwHighDateTime as u64) << 32)
            | (info.ftCreationTime.dwLowDateTime as u64);
        Self {
            size,
            mtime_ns: lwt,
            dev: info.dwFileAttributes as u64,
            ino: ct,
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
    pub canon_path: PathBuf,
    pub key: String,
    pub existed: bool,
    pub prev_raw: Option<Arc<Vec<u8>>>,
    pub prev_identity: Option<FileIdentity>,
    pub encoded: Vec<u8>,
    pub final_text: Option<String>,
    pub config_hint: Option<String>,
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

#[derive(Debug, Clone)]
pub struct UndoEntry {
    pub id: u64,
    pub batch_id: Option<u64>,
    pub op: String,
    pub abs_path: PathBuf,
    pub before: Option<Arc<Vec<u8>>>,
    pub after: Option<Arc<Vec<u8>>>,
    pub after_identity: Option<FileIdentity>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoOutcomeItem {
    pub id: u64,
    pub op: String,
    pub action: String,
    pub path: String,
}

pub(crate) struct PendingUndo<'a> {
    store: &'a CharsetStore,
    entries: Vec<UndoEntry>,
}

impl<'a> PendingUndo<'a> {
    pub(crate) fn new(store: &'a CharsetStore, capacity: usize) -> Self {
        Self { store, entries: Vec::with_capacity(capacity) }
    }

    pub(crate) fn record(&mut self, entry: UndoEntry) {
        self.entries.push(entry);
    }
}

impl Drop for PendingUndo<'_> {
    fn drop(&mut self) {
        // Publish the completed prefix even when a later operation fails.
        self.store.append_undo_entries(self.entries.drain(..));
    }
}

type InFlightSlot = Arc<(Mutex<Option<Result<Arc<FileSnapshot>, String>>>, Condvar)>;

struct SiblingCacheEntry {
    stamps: Vec<(std::ffi::OsString, u64, u128)>,
    encoding: String,
    eol: Option<LineEndingKind>,
}

pub struct CharsetStore {
    cache: Mutex<HashMap<String, Arc<FileSnapshot>>>,
    cache_bytes: AtomicU64,
    in_flight: Mutex<HashMap<String, InFlightSlot>>,
    /// Full `.pi-charset.json` policy (overrides, writeEncoding, force) resolved per path.
    config: crate::config::ConfigResolver,
    /// Stamp-validated cache for zero-config sibling inference per `(dirKey, ext)`.
    sibling_cache: Mutex<HashMap<(String, String), SiblingCacheEntry>>,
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

/// Open a regular, non-symlink, single-link, writable target ONCE and capture both its `FileStamp`
/// and OS `FileIdentity` from the open handle (1 kernel open total, zero redundant `stat` or `CreateFileW`).
pub fn open_writable_regular_handle(abs_path: &Path) -> Result<(fs::File, FileStamp, Option<FileIdentity>), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::{
            GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
        };

        let wide: Vec<u16> = abs_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            let err = unsafe { GetLastError() };
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                return Err(format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display()));
            }
            let _ = assert_writable_regular_target(abs_path)?;
            let os_err = std::io::Error::from_raw_os_error(err as i32);
            return Err(format!("[READ_FAILED; not_applied] Cannot open {}: {os_err}", abs_path.display()));
        }
        let file = unsafe { fs::File::from_raw_handle(handle as _) };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(handle as _, &mut info) } == 0 {
            let os_err = std::io::Error::last_os_error();
            return Err(format!("[READ_FAILED; not_applied] Cannot inspect {}: {os_err}", abs_path.display()));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            if let Ok(meta) = fs::symlink_metadata(abs_path) {
                if meta.file_type().is_symlink() {
                    return Err(format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display()));
                }
                if !meta.is_file() {
                    return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
                }
            } else {
                return Err(format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display()));
            }
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_READONLY) != 0 {
            return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
        }
        if info.nNumberOfLinks > 1 {
            return Err(format!(
                "[UNSUPPORTED_FILE; not_applied] Refused to modify multi-hardlink file (nlink={}): {}",
                info.nNumberOfLinks,
                abs_path.display()
            ));
        }
        let stamp = FileStamp::from_win_handle_info(&info);
        let id = FileIdentity {
            dev: info.dwVolumeSerialNumber as u64,
            ino: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
            nlink: info.nNumberOfLinks as u64,
        };
        Ok((file, stamp, Some(id)))
    }
    #[cfg(not(windows))]
    {
        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(abs_path).map_err(|e| {
                if e.raw_os_error() == Some(libc::ELOOP) {
                    format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display())
                } else if e.kind() == std::io::ErrorKind::NotFound {
                    format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display())
                } else if let Err(msg) = assert_writable_regular_target(abs_path) {
                    msg
                } else {
                    format!("[READ_FAILED; not_applied] Cannot open {}: {e}", abs_path.display())
                }
            })?
        };
        #[cfg(not(unix))]
        let file = fs::File::open(abs_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display())
            } else {
                format!("[READ_FAILED; not_applied] Cannot open {}: {e}", abs_path.display())
            }
        })?;
        let meta = file
            .metadata()
            .map_err(|e| format!("[WRITE_FAILED; not_applied] Cannot inspect {}: {e}", abs_path.display()))?;
        if !meta.is_file() {
            return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
        }
        if meta.permissions().readonly() {
            return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if (meta.permissions().mode() & 0o222) == 0 {
                return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
            }
            if meta.nlink() > 1 {
                return Err(format!(
                    "[UNSUPPORTED_FILE; not_applied] Refused to modify multi-hardlink file (nlink={}): {}",
                    meta.nlink(),
                    abs_path.display()
                ));
            }
        }
        let id = file_identity_for_file(&file);
        let stamp = FileStamp::from_meta_and_id(&meta, id);
        Ok((file, stamp, id))
    }
}

/// Single-handle open + writability/regular-file guard + preallocated full read.
pub fn open_and_read_writable_regular(abs_path: &Path) -> Result<(Vec<u8>, FileStamp, Option<FileIdentity>), String> {
    let (mut file, stamp, id) = open_writable_regular_handle(abs_path)?;
    let mut raw = Vec::with_capacity(stamp.size as usize);
    file.read_to_end(&mut raw)
        .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
    Ok((raw, stamp, id))
}

impl CharsetStore {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(HashMap::new()),
            cache_bytes: AtomicU64::new(0),
            in_flight: Mutex::new(HashMap::new()),
            config: crate::config::ConfigResolver::new(CONFIG_CACHE_TTL),
            sibling_cache: Mutex::new(HashMap::new()),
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
    }

    pub fn invalidate_path(&self, abs_path: &Path) {
        if abs_path.file_name().and_then(|n| n.to_str()) == Some(".pi-charset.json") {
            self.config.invalidate();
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
        let key = normalize_path_key(abs_path);
        let cfg = self.config.effective_source_encoding_for_file(abs_path);

        // 1. Warm cache fast path: single File::open + fstat + live byte validation (0 separate stat syscalls).
        let cached = self.cache.lock().get(&key).cloned();
        if let Some(hit) = cached {
            if hit.config_hint == cfg {
                let mut file = fs::File::open(abs_path).map_err(|e| {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        format!("[NOT_FOUND; not_applied] Cannot open {}: {e}", abs_path.display())
                    } else {
                        format!("[READ_FAILED; not_applied] Cannot open {}: {e}", abs_path.display())
                    }
                })?;
                let meta = file
                    .metadata()
                    .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot stat {}: {e}", abs_path.display()))?;
                if !meta.is_file() {
                    return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
                }
                let stamp = FileStamp::from_meta(&meta);
                let mut live = Vec::with_capacity(meta.len() as usize);
                file.read_to_end(&mut live)
                    .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
                if hit.stamp == stamp && live == *hit.raw {
                    return Ok(hit);
                }
                let id = file_identity_for_file(&file);
                let snap = self.build_snapshot_from_raw(abs_path, live, stamp, id, cfg)?;
                self.insert_cache(key, Arc::clone(&snap));
                return Ok(snap);
            }
        }

        let meta = fs::metadata(abs_path)
            .map_err(|e| format!("[NOT_FOUND; not_applied] Cannot stat {}: {e}", abs_path.display()))?;
        if !meta.is_file() {
            return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
        }
        let stamp = FileStamp::for_path(abs_path, &meta);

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

    /// Always reads live bytes from disk via ONE handle for write/edit/patch authorization
    /// (immune to same-size restored-mtime tampering), while reusing cached `verdict`/`eol`/`sha1`/`text`
    /// ONLY when exact live stamp, bytes, AND config match.
    /// NEVER mutates caller or global baselines!
    pub fn inspect_live_for_mutation(&self, abs_path: &Path) -> Result<Arc<FileSnapshot>, String> {
        let cfg = self.config.effective_source_encoding_for_file(abs_path);
        self.inspect_live_for_mutation_with_hint(abs_path, cfg)
    }

    fn inspect_live_for_mutation_with_hint(
        &self,
        abs_path: &Path,
        cfg: Option<String>,
    ) -> Result<Arc<FileSnapshot>, String> {
        let (raw, stamp, id) = open_and_read_writable_regular(abs_path)?;
        let norm_key = normalize_path_key(abs_path);

        // Reuse cached classification/decoding/SHA-1 ONLY when exact live stamp, bytes, AND config match!
        if let Some(hit) = self.cache.lock().get(&norm_key).cloned() {
            if hit.stamp == stamp && *hit.raw == raw && hit.config_hint == cfg {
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
        let mut file = fs::File::open(abs_path)
            .map_err(|e| format!("[READ_FAILED; not_applied] Cannot open {}: {e}", abs_path.display()))?;
        let mut raw = Vec::with_capacity(stamp.size as usize);
        file.read_to_end(&mut raw)
            .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
        let id = file_identity_for_file(&file);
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

    /// Effective `.pi-charset.json` source encoding discovery backed by `ConfigResolver`
    /// (deterministically revalidated via config file mtime+size and honoring `overrides`).
    pub fn find_config_hint(&self, path_or_dir: &Path) -> Option<String> {
        self.config.effective_source_encoding(path_or_dir)
    }

    /// Effective encoding policy for a path (`.pi-charset.json` + `overrides` > CLI `--encoding`), shared with `SearchEngine`.
    pub fn effective_encoding_hint(&self, file_or_dir: &Path) -> Option<String> {
        self.config
            .effective_source_encoding(file_or_dir)
            .or_else(|| self.default_encoding.clone())
    }

    pub(crate) fn config_hint_for_file(&self, abs_file: &Path) -> Option<String> {
        self.config.effective_source_encoding_for_file(abs_file)
    }

    pub fn effective_encoding_hint_for_file(&self, abs_file: &Path) -> Option<String> {
        self.config
            .effective_source_encoding_for_file(abs_file)
            .or_else(|| self.default_encoding.clone())
    }

    pub fn effective_encoding_hint_for_dir(&self, abs_dir: &Path) -> Option<String> {
        self.config
            .effective_source_encoding_for_dir(abs_dir)
            .or_else(|| self.default_encoding.clone())
    }

    pub fn has_overrides_for_dir(&self, dir: &Path) -> bool {
        self.config.has_overrides_for_dir(dir)
    }

    /// Infer dominant legacy encoding and EOL from sibling files in `dir` for new/pure-ASCII files.
    pub fn infer_sibling_convention(&self, dir: &Path, ext: &str) -> (String, Option<LineEndingKind>) {
        if matches!(
            ext,
            "json" | "jsonc" | "toml" | "yaml" | "yml" | "ts" | "tsx" | "mjs" | "rs" | "go" | "md" | "svg"
        ) {
            return ("UTF-8".into(), None);
        }
        if let Some(cfg_enc) = self.effective_encoding_hint_for_dir(dir) {
            return (cfg_enc, self.default_eol);
        }
        let entries = match fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(_) => return ("UTF-8".into(), self.default_eol),
        };
        let mut candidates: Vec<(PathBuf, std::ffi::OsString, u64, u128)> = Vec::with_capacity(16);
        for entry in entries.flatten() {
            if candidates.len() >= 16 {
                break;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let len = meta.len();
            if len == 0 || len > 256 * 1024 {
                continue;
            }
            let stamp = FileStamp::from_meta(&meta);
            candidates.push((entry.path(), entry.file_name(), len, stamp.mtime_ns));
        }

        let cache_key = (normalize_path_key(dir), ext.to_string());
        let stamps: Vec<(std::ffi::OsString, u64, u128)> = candidates
            .iter()
            .map(|(_, name, len, mtime)| (name.clone(), *len, *mtime))
            .collect();
        if let Some(hit) = self.sibling_cache.lock().get(&cache_key) {
            if hit.stamps == stamps {
                return (hit.encoding.clone(), hit.eol);
            }
        }

        let mut enc_votes: HashMap<String, usize> = HashMap::new();
        let mut crlf_votes = 0usize;
        let mut lf_votes = 0usize;
        let mut sampled = 0usize;
        for (p, ..) in &candidates {
            if sampled >= 12 {
                break;
            }
            if let Ok(raw) = fs::read(p) {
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
        let mut sc = self.sibling_cache.lock();
        if sc.len() >= 512 {
            sc.clear();
        }
        sc.insert(
            cache_key,
            SiblingCacheEntry {
                stamps,
                encoding: best_enc.clone(),
                eol: best_eol,
            },
        );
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
        let canon = canonical_lock_path(&validated);
        let key = normalize_path_key(&canon);
        crate::lock::with_locked_canonical_keys(&[key], || {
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
        let configured = self.config.effective_rule(&validated);
        let config_hint = configured.as_ref().and_then(|r| r.source_encoding.clone());
        let (existed, snap_opt, canon_path, key, actual_version, prev_raw) = if let Some(snap) = live_snap {
            let c = snap.abs_path.clone();
            let k = snap.key.clone();
            let v = snap.sha1.clone();
            let r = Arc::clone(&snap.raw);
            (true, Some(snap), c, k, v, Some(r))
        } else {
            match self.inspect_live_for_mutation_with_hint(&validated, config_hint.clone()) {
                Ok(snap) => {
                    let c = snap.abs_path.clone();
                    let k = snap.key.clone();
                    let v = snap.sha1.clone();
                    let r = Arc::clone(&snap.raw);
                    (true, Some(snap), c, k, v, Some(r))
                }
                Err(e) if e.starts_with("[NOT_FOUND;") => {
                    let c = canonical_lock_path(&validated);
                    let k = normalize_path_key(&c);
                    (false, None, c, k, "absent".to_string(), None)
                }
                Err(e) => return Err(e),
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
        let (sib_enc, sib_eol) = if ascii_or_new && configured.is_none() {
            let (e, l) = self.infer_sibling_convention(validated.parent().unwrap_or(&validated), &ext);
            (Some(e), l)
        } else {
            (None, None)
        };
        let pref = configured.or_else(|| {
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
            None => (target.clone(), bom_flag_for(&target, false, utf8_content), rule.new_file_line_ending.unwrap_or(LineEndingKind::NONE)),
            Some(snap) => {
                let v = &snap.verdict;
                if v.kind == FileKind::Binary {
                    return Err(format!("[BINARY_FILE; not_applied] Gate 3 refused binary file: {}", validated.display()));
                }
                if v.kind == FileKind::Unknown {
                    return Err(format!("[UNKNOWN_ENCODING; not_applied] Gate 3 refused unknown encoding: {}", validated.display()));
                }
                if v.cross_family_ambiguous && is_adaptive && !rule.force
                    && snap.text.chars().filter(|c| !c.is_ascii()).ne(utf8_content.chars().filter(|c| !c.is_ascii()))
                {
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
                            (target.clone(), bom_flag_for(&target, false, utf8_content), snap.eol)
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
                        let already_verified_codec = enc == v.encoding || v.candidates.iter().any(|c| c == &enc);
                        if !rule.force && !already_verified_codec && !exact_round_trip(prev_raw.as_deref().map(Vec::as_slice).unwrap_or(&[]), &enc) {
                            return Err(format!(
                                "[GATE3_REJECTED; not_applied] 拒写 {}：磁盘字节判定为 {}，目标写编码 {}{}无法无损表示原文件字节（逐字节回环不相等）。若需强制转换，请在该 pattern 上设置 \"force\": true。",
                                validated.display(),
                                v.encoding,
                                enc,
                                rule.matched_pattern.as_deref().map(|p| format!("（来自 override \"{p}\"）")).unwrap_or_default()
                            ));
                        }
                        let bom = bom_flag_for(&enc, v.bom, utf8_content);
                        (enc, bom, snap.eol)
                    }
                    _ => (v.encoding.clone(), v.bom, snap.eol),
                }
            }
        };

        // Gate 3: reject leading U+FEFF (BOM) headed into a GB-family codec across ALL branches unless forced;
        // always strip leading U+FEFF before encoding when add_bom is true (re-added at byte level by encode_strict)
        // or when force-converting into GB so callers never get double BOMs or Gate 1 U+FEFF failures.
        reject_if_bom_into_gb(utf8_content, &target_enc, rule.force)?;
        let strip_leading_bom = content_starts_with_bom(utf8_content)
            && (add_bom || (rule.force && matches!(target_enc.as_str(), "GBK" | "GB18030" | "GB2312")));
        let content_for_encode = if strip_leading_bom {
            utf8_content.strip_prefix('\u{feff}').unwrap_or(utf8_content)
        } else {
            utf8_content
        };

        // Gate 1: restore EOL & strict lossless encoding under the configured unmappable policy.
        let restored = restore_line_endings_cow(content_for_encode, target_eol);
        let (target_enc, encoded, escaped_text) = self.encode_with_policy(&restored, &target_enc, add_bom, &rule).map_err(|e| {
            format!("[UNMAPPABLE; not_applied] Gate 1 refused write to {} ({target_enc}): {e}", validated.display())
        })?;

        let changed = match &prev_raw {
            Some(prev) => prev.as_slice() != encoded.as_slice(),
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
        let final_text = if changed {
            Some(escaped_text.unwrap_or_else(|| restored.into_owned()))
        } else {
            None
        };

        Ok(PreparedWrite {
            abs_path: validated,
            canon_path,
            key,
            existed,
            prev_raw,
            prev_identity: snap_opt.as_ref().and_then(|snap| snap.identity),
            encoded,
            final_text,
            config_hint,
            target_enc,
            add_bom,
            final_eol,
            changed,
            new_version,
        })
    }

    /// Commit an already-validated `PreparedWrite` atomically with `sync_all`, Gate 2 read-back verification,
    /// warm cache population, and identity-recorded undo journaling.
    pub(crate) fn commit_prepared_write_locked(
        &self,
        plan: PreparedWrite,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
        record_undo: impl FnOnce(UndoEntry),
    ) -> Result<WriteOutcome, String> {
        self.commit_staged_write_locked(plan, None, caller_id, batch_id, op_name, record_undo)
    }

    /// Commit an already-validated `PreparedWrite`, optionally reusing a pre-staged & synced temp file.
    pub(crate) fn commit_staged_write_locked(
        &self,
        plan: PreparedWrite,
        staged_tmp: Option<PathBuf>,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
        record_undo: impl FnOnce(UndoEntry),
    ) -> Result<WriteOutcome, String> {
        if !plan.changed {
            if let Some(tmp) = staged_tmp {
                let _ = fs::remove_file(tmp);
            }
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

        let prev_slice = plan.prev_raw.as_deref().map(Vec::as_slice);
        if let Some(tmp_path) = staged_tmp {
            finalize_staged_replace(&tmp_path, &plan.abs_path, prev_slice, plan.prev_identity)?;
        } else {
            if !plan.existed {
                if let Some(parent) = plan.abs_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("[WRITE_FAILED; not_applied] Failed creating parent dir: {e}"))?;
                }
            }
            atomic_replace_with_retries(&plan.abs_path, &plan.encoded, prev_slice, plan.prev_identity)?;
        }

        // Gate 2 post-write verification (single handle read + OS FileStamp & FileIdentity query)
        let (after_stamp, after_identity) = verify_written_bytes_and_identity(&plan.abs_path, &plan.encoded).map_err(|e| {
            self.invalidate_path(&plan.abs_path);
            e
        })?;
        let bytes_on_disk = plan.encoded.len();
        let encoded_arc = Arc::new(plan.encoded);
        let undo_id = self.allocate_undo_id();
        record_undo(UndoEntry {
            id: undo_id,
            batch_id,
            op: op_name.to_string(),
            abs_path: plan.canon_path.clone(),
            before: plan.prev_raw,
            after: Some(Arc::clone(&encoded_arc)),
            after_identity,
        });

        let is_config = plan.abs_path.file_name().and_then(|n| n.to_str()) == Some(".pi-charset.json");
        if is_config {
            self.invalidate_path(&plan.abs_path);
        } else {
            let pref = plan.config_hint.as_deref().or(self.default_encoding.as_deref());
            let verdict = classify_bytes(&encoded_arc, pref, self.prefer_legacy_over_utf8);
            if matches!(verdict.kind, FileKind::Binary | FileKind::Unknown) {
                self.invalidate_path(&plan.abs_path);
            } else {
                let enc = verdict.encoding.clone();
                let text_str = match plan.final_text {
                    Some(t) if verdict.bom == plan.add_bom && (verdict.kind == FileKind::Ascii || enc == plan.target_enc) => t,
                    _ => decode_strict(&encoded_arc, &enc)
                        .unwrap_or_else(|| String::from_utf8_lossy(&encoded_arc).into_owned()),
                };
                let snap = Arc::new(FileSnapshot {
                    abs_path: plan.canon_path,
                    key: plan.key.clone(),
                    stamp: after_stamp,
                    identity: after_identity,
                    raw: encoded_arc,
                    text: Arc::new(text_str),
                    sha1: plan.new_version.clone(),
                    bom: verdict.bom,
                    verdict,
                    encoding: enc,
                    eol: plan.final_eol,
                    config_hint: plan.config_hint,
                    symbols: Arc::new(Mutex::new(None)),
                });
                let raw_key = normalize_path_key(&plan.abs_path);
                self.insert_cache(raw_key.clone(), Arc::clone(&snap));
                if raw_key != plan.key {
                    if let Some(old) = self.cache.lock().remove(&plan.key) {
                        let sz = (old.raw.len() + old.text.len()) as u64;
                        self.cache_bytes
                            .fetch_sub(sz.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
                    }
                }
            }
        }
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
            bytes_on_disk,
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
        self.commit_prepared_write_locked(plan, caller_id, batch_id, op_name, |entry| {
            self.push_undo(entry);
        })
    }

    pub fn normalize_eol(
        &self,
        abs_path: &Path,
        target: LineEndingKind,
        dry_run: bool,
    ) -> Result<(bool, String), String> {
        let validated = validate_writable_path(abs_path)?;
        with_path_locks(&[validated.clone()], || {
            let (raw, _, identity) = open_and_read_writable_regular(&validated)?;
            let cfg = self.config.effective_source_encoding_for_file(&validated);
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
            let normalized = restore_line_endings_cow(&text, target);
            let encoded = encode_strict(&normalized, &v.encoding, v.bom)
                .map_err(|e| format!("[UNMAPPABLE; not_applied] {e}"))?;
            if dry_run {
                return Ok((true, format!("[dry-run] Would normalize {} from {} to {}", validated.display(), cur_eol.as_str(), target.as_str())));
            }
            atomic_replace_with_retries(&validated, &encoded, Some(&raw), identity)?;
            // Gate 2 read-back verification (single handle read + OS FileIdentity query)
            let (_, after_identity) = verify_written_bytes_and_identity(&validated, &encoded).map_err(|e| {
                self.invalidate_path(&validated);
                e
            })?;
            let new_ver = sha1_hex(&encoded);
            let canon = canonical_lock_path(&validated);
            let key = normalize_path_key(&canon);
            self.push_undo(UndoEntry {
                id: self.allocate_undo_id(),
                batch_id: None,
                op: "normalize_eol".into(),
                abs_path: canon,
                before: Some(Arc::new(raw)),
                after: Some(Arc::new(encoded)),
                after_identity,
            });
            self.invalidate_path(&validated);
            self.record_baseline(&key, &new_ver, None);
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
            let (raw, _, identity) = open_and_read_writable_regular(&validated)?;
            let cfg = self.config.effective_source_encoding_for_file(&validated);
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
            atomic_replace_with_retries(&validated, &encoded, Some(&raw), identity)?;
            // Gate 2 read-back verification (single handle read + OS FileIdentity query)
            let (_, after_identity) = verify_written_bytes_and_identity(&validated, &encoded).map_err(|e| {
                self.invalidate_path(&validated);
                e
            })?;
            let new_ver = sha1_hex(&encoded);
            let canon = canonical_lock_path(&validated);
            let key = normalize_path_key(&canon);
            self.push_undo(UndoEntry {
                id: self.allocate_undo_id(),
                batch_id: None,
                op: "convert".into(),
                abs_path: canon,
                before: Some(Arc::new(raw)),
                after: Some(Arc::new(encoded)),
                after_identity,
            });
            self.invalidate_path(&validated);
            self.record_baseline(&key, &new_ver, None);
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
                        let (live_bytes, _, live_id) = open_and_read_writable_regular(&entry.abs_path).map_err(|e| {
                            if e.starts_with("[NOT_FOUND;") || e.starts_with("[READ_FAILED;") {
                                format!("[CONFLICT; not_applied] Cannot verify {} before undo: {e}", entry.abs_path.display())
                            } else {
                                e
                            }
                        })?;
                        if let (Some(exp_id), Some(cur_id)) = (entry.after_identity, live_id) {
                            if exp_id.dev != cur_id.dev || exp_id.ino != cur_id.ino {
                                return Err(format!(
                                    "[CONFLICT; not_applied] Refused undo for {}: file identity (dev/ino) changed externally; journal entry preserved.",
                                    entry.abs_path.display()
                                ));
                            }
                        }
                        if live_bytes.as_slice() != expected_after.as_slice() {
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
                    let expected_after = entry.after.as_deref().map(Vec::as_slice);
                    atomic_replace_with_retries(&entry.abs_path, before.as_slice(), expected_after, entry.after_identity).and_then(|()| {
                        let (_, new_id) = verify_written_bytes_and_identity(&entry.abs_path, before.as_slice()).map_err(|_| {
                            format!("[ROLLBACK_FAILED; uncertain] Undo read-back failed for {}.", entry.abs_path.display())
                        })?;
                        let k = canonical_lock_key(&entry.abs_path);
                        self.record_baseline(&k, &sha1_hex(before), None);
                        // Refresh immediately preceding journal entry's after_identity so chained undos stay valid!
                        let mut j = self.journal.lock();
                        for prev in j.iter_mut().rev() {
                            if prev.id != entry.id
                                && canonical_lock_key(&prev.abs_path) == k
                                && prev.after.as_deref().map(Vec::as_slice) == Some(before.as_slice())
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
        self.append_undo_entries(std::iter::once(entry));
        id
    }

    fn append_undo_entries(&self, entries: impl ExactSizeIterator<Item = UndoEntry>) {
        let count = entries.len();
        if count == 0 {
            return;
        }
        debug_assert!(count <= MAX_UNDO_ENTRIES);
        let mut j = self.journal.lock();
        while j.len() + count > MAX_UNDO_ENTRIES && !j.is_empty() {
            let oldest_batch = j[0].batch_id;
            if let Some(bid) = oldest_batch {
                j.retain(|e| e.batch_id != Some(bid));
            } else {
                j.remove(0);
            }
        }
        j.extend(entries);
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
            let cfg = self.effective_encoding_hint_for_file(&p);
            let v = classify_bytes(&raw, cfg.as_deref(), self.prefer_legacy_over_utf8);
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
    fn encode_with_policy(
        &self,
        text: &str,
        encoding: &str,
        add_bom: bool,
        rule: &EffectiveRule,
    ) -> Result<(String, Vec<u8>, Option<String>), String> {
        let enc = normalize_encoding(encoding).map_err(|e| e.to_string())?;
        let attempt = |t: &str, e: &str| encode_strict(t, e, add_bom && e == enc).map(|b| (e.to_string(), b));
        let unmappable = match attempt(text, enc) {
            Ok((e, b)) => return Ok((e, b, None)),
            Err(err @ EncodeError::Unmappable(_)) => err,
            Err(err) => return Err(err.to_string()),
        };
        match rule.unmappable {
            UnmappablePolicy::Escape => match escape_unmappable(text, enc) {
                Ok(escaped) => {
                    let (e, b) = attempt(&escaped, enc).map_err(|err| err.to_string())?;
                    Ok((e, b, Some(escaped)))
                }
                Err(e) => Err(e.to_string()),
            },
            UnmappablePolicy::DropToGb18030 if matches!(enc, "GBK" | "GB2312") => {
                let (e, b) = attempt(text, "GB18030").map_err(|err| err.to_string())?;
                Ok((e, b, None))
            }
            _ => Err(unmappable.to_string()),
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

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Atomic single-handle verification before replacement (rejects symlink, read-only, multi-hardlink,
/// identity change, size change, or byte change in one kernel open).
fn verify_before_replace(abs_path: &Path, previous: Option<&[u8]>, identity: Option<FileIdentity>) -> Result<(), String> {
    let matches = if let Some(previous) = previous {
        let (mut file, cur_stamp, current_identity) = open_writable_regular_handle(abs_path).map_err(|e| {
            if e.starts_with("[NOT_FOUND;") || e.starts_with("[READ_FAILED;") {
                format!("[STALE_PLAN; not_applied] Cannot re-open {}: {e}", abs_path.display())
            } else {
                e
            }
        })?;
        let identity_matches = match (identity, current_identity) {
            (Some(a), Some(b)) => a.dev == b.dev && a.ino == b.ino,
            (Some(_), None) => false,
            _ => true,
        };
        if !identity_matches || cur_stamp.size as usize != previous.len() {
            false
        } else {
            let mut current = Vec::with_capacity(previous.len());
            file.read_to_end(&mut current).is_ok() && current == previous
        }
    } else {
        matches!(fs::symlink_metadata(abs_path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    };
    if !matches {
        return Err(format!("[STALE_PLAN; not_applied] Destination changed before replacement: {}", abs_path.display()));
    }
    Ok(())
}

/// Write & `sync_all` a uniquely named same-directory staging temp file prior to rename.
pub(crate) fn stage_temp_file(abs_path: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    let dir = abs_path
        .parent()
        .ok_or_else(|| format!("Target path has no parent directory: {}", abs_path.display()))?;
    let base = abs_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_path = dir.join(format!(".{base}.pi-charset.{}.{seq}.{nonce}.tmp", std::process::id()));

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

    Ok(tmp_path)
}

/// Re-verify destination state and atomically rename a pre-staged temp file over `abs_path`.
/// Always removes `tmp_path` on failure.
pub(crate) fn finalize_staged_replace(
    tmp_path: &Path,
    abs_path: &Path,
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
) -> Result<(), String> {
    let retry_ms = [0u64, 8, 16, 32, 64, 128];
    let mut last_err = None;
    for &delay in &retry_ms {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        if let Err(err) = verify_before_replace(abs_path, previous, identity) {
            let _ = fs::remove_file(tmp_path);
            return Err(err);
        }
        match fs::rename(tmp_path, abs_path) {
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
    let _ = fs::remove_file(tmp_path);
    Err(format!(
        "[WRITE_FAILED; not_applied] Atomic rename failed for {}: {}",
        abs_path.display(),
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

pub fn atomic_replace_with_retries(
    abs_path: &Path,
    bytes: &[u8],
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
) -> Result<(), String> {
    let tmp_path = stage_temp_file(abs_path, bytes)?;
    finalize_staged_replace(&tmp_path, abs_path, previous, identity)
}

/// Gate 2 verification: open target once, verify exact bytes match `expected`, and capture BOTH true OS
/// `FileStamp` and `FileIdentity` from the same open file handle (zero extra syscalls).
fn verify_written_bytes_and_identity(
    abs_path: &Path,
    expected: &[u8],
) -> Result<(FileStamp, Option<FileIdentity>), String> {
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
    let stamp = f
        .metadata()
        .map(|m| FileStamp::from_meta(&m))
        .unwrap_or(FileStamp {
            size: expected.len() as u64,
            mtime_ns: 0,
            dev: 0,
            ino: 0,
        });
    Ok((stamp, file_identity_for_file(&f)))
}

pub fn strip_bom_len_from_raw(raw: &[u8], norm_enc: &str) -> usize {
    leading_bom_len(raw, norm_enc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_journal_pressure_cannot_evict_part_of_pending_patch() {
        let store = CharsetStore::new();
        let entry = |batch_id| UndoEntry {
            id: store.allocate_undo_id(),
            batch_id,
            op: "test".into(),
            abs_path: PathBuf::new(),
            before: None,
            after: None,
            after_identity: None,
        };
        let batch_id = Some(store.allocate_batch_id());
        let mut pending = PendingUndo::new(&store, 2);
        pending.record(entry(batch_id));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                for _ in 0..MAX_UNDO_ENTRIES {
                    store.push_undo(entry(None));
                }
            }).join().unwrap();
        });
        assert!(store.journal.lock().iter().all(|e| e.batch_id != batch_id));

        pending.record(entry(batch_id));
        drop(pending);
        let journal = store.journal.lock();
        assert_eq!(journal.len(), MAX_UNDO_ENTRIES);
        assert_eq!(journal.iter().filter(|e| e.batch_id == batch_id).count(), 2);
    }

    #[test]
    fn open_and_read_writable_regular_stamp_matches_from_meta() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.c");
        fs::write(&path, b"// \xd6\xd0\xce\xc4\r\nint x = 1;\r\n").unwrap();
        let meta = fs::metadata(&path).unwrap();
        let expected = FileStamp::from_meta(&meta);
        let (raw, stamp, _id) = open_and_read_writable_regular(&path).unwrap();
        assert_eq!(raw.len(), meta.len() as usize);
        assert_eq!(stamp, expected);
    }

    #[test]
    fn warm_cache_after_write_still_catches_restored_mtime_tamper() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("motor.c");
        fs::write(&path, b"// \xb5\xe7\xbb\xfa\r\nint speed = 100;\r\n").unwrap();

        let store = CharsetStore::new();
        let r1 = store.read_snapshot(&path, Some("agent")).unwrap();
        assert!(r1.text.contains("speed = 100"));

        let w1 = store
            .write_file_safe(&path, "// 电机\nint speed = 200;\n", Some(&r1.sha1), Some("agent"), None, "write")
            .unwrap();
        assert!(w1.applied && w1.changed);

        // Warm cache read returns written version
        let r2 = store.read_snapshot(&path, Some("agent")).unwrap();
        assert_eq!(r2.sha1, w1.version);
        assert!(r2.text.contains("speed = 200"));

        // Identical write succeeds as unchanged no-op
        let w2 = store
            .write_file_safe(&path, "// 电机\nint speed = 200;\n", Some(&r2.sha1), Some("agent"), None, "write")
            .unwrap();
        assert!(!w2.changed);
        assert_eq!(w2.version, w1.version);

        // External same-length edit with restored mtime
        let meta = fs::metadata(&path).unwrap();
        fs::write(&path, b"// \xb5\xe7\xbb\xfa\r\nint speed = 999;\r\n").unwrap();
        let f = fs::File::options().write(true).open(&path).unwrap();
        f.set_times(fs::FileTimes::new().set_modified(meta.modified().unwrap())).unwrap();
        drop(f);

        let r3 = store.inspect_snapshot_cached(&path).unwrap();
        assert!(r3.text.contains("speed = 999"), "cache returned stale text: {}", r3.text);
        assert_ne!(r3.sha1, w1.version);

        // Baseline-guarded write without expectedVersion still refuses with STALE_READ
        let err = store
            .write_file_safe(&path, "// 电机\nint speed = 300;\n", None, Some("agent"), None, "write")
            .unwrap_err();
        assert!(err.contains("STALE_READ"), "expected STALE_READ, got: {err}");
    }

    #[test]
    fn utf8_write_with_leading_bom_caches_bom_stripped_text() {
        let dir = tempfile::tempdir().unwrap();
        let new_file = dir.path().join("new_bom.txt");
        let existing_file = dir.path().join("existing_nobom.txt");
        fs::write(&existing_file, b"plain\n").unwrap();

        let store = CharsetStore::new();
        let out_new = store
            .write_file_safe(&new_file, "\u{feff}hello\n", Some("absent"), Some("agent"), None, "write")
            .unwrap();
        assert!(out_new.applied && out_new.bom);
        let snap_new = store.inspect_snapshot_cached(&new_file).unwrap();
        assert!(snap_new.bom);
        assert_eq!(snap_new.text.as_str(), "hello\n");

        // Overwriting an existing non-BOM UTF-8 file with literal U+FEFF must also keep cached text BOM-free
        let r0 = store.read_snapshot(&existing_file, Some("agent")).unwrap();
        let out_ov = store
            .write_file_safe(&existing_file, "\u{feff}hello\n", Some(&r0.sha1), Some("agent"), None, "write")
            .unwrap();
        assert!(out_ov.applied);
        let snap_ov = store.inspect_snapshot_cached(&existing_file).unwrap();
        assert!(snap_ov.bom);
        assert_eq!(snap_ov.text.as_str(), "hello\n");
    }
}
