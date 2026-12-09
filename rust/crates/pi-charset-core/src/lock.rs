//! Cooperative cross-process single-file `wx` lock 100% interoperable with Node `src/file-lock.ts`.
//!
//! - Uses the exact same `<lockRoot>/<sha256(canonicalKey)[..32]>.lock` path as Node `src/file-lock.ts`.
//! - Derives lock-root user identity from OS APIs (`GetUserNameW` / `geteuid`+`getpwuid_r`) instead of spoofable env vars.
//! - Uses `OpenOptions::create_new(true)` (`O_CREAT | O_EXCL` / `CREATE_NEW`) for atomic claim.
//! - Pins single-file identities and closes batch descriptors before entering the critical section.
//! - Verifies exact 64-bit OS `FileIdentity` `(dev, ino)` AND exact owner bytes before unlinking on release.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEFAULT_LOCK_TIMEOUT_MS: u64 = 10_000;

static IN_PROCESS_LOCKS: std::sync::OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    std::sync::OnceLock::new();

fn process_locks() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    IN_PROCESS_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Exact 64-bit OS file identity `(dev, ino)` plus hardlink count `nlink` (matches Node `BigInt` stat identity).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FileIdentity {
    pub dev: u64,
    pub ino: u64,
    pub nlink: u64,
}

#[cfg(unix)]
pub fn file_identity_for_file(file: &fs::File) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    Some(FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        nlink: meta.nlink(),
    })
}

#[cfg(windows)]
pub fn file_identity_for_file(file: &fs::File) -> Option<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let handle = file.as_raw_handle();
    if handle.is_null() {
        return None;
    }
    unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        if GetFileInformationByHandle(handle as _, &mut info) == 0 {
            return None;
        }
        let ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        Some(FileIdentity {
            dev: info.dwVolumeSerialNumber as u64,
            ino,
            nlink: info.nNumberOfLinks as u64,
        })
    }
}

#[cfg(not(any(unix, windows)))]
pub fn file_identity_for_file(_file: &fs::File) -> Option<FileIdentity> {
    None
}

#[cfg(unix)]
pub fn file_identity_for_path(path: &Path) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() {
        return None;
    }
    Some(FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        nlink: meta.nlink(),
    })
}

#[cfg(windows)]
pub fn file_identity_for_path(path: &Path) -> Option<FileIdentity> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    // Never follow symlinks when querying target identity.
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() {
        return None;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        let handle = CreateFileW(
            wide.as_ptr(),
            0, // metadata-only query requires zero read/write access rights
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return None;
        }
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        let ok = GetFileInformationByHandle(handle, &mut info);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        Some(FileIdentity {
            dev: info.dwVolumeSerialNumber as u64,
            ino,
            nlink: info.nNumberOfLinks as u64,
        })
    }
}

#[cfg(not(any(unix, windows)))]
pub fn file_identity_for_path(_path: &Path) -> Option<FileIdentity> {
    None
}

pub fn normalize_path_key(path: &Path) -> String {
    let raw = strip_windows_verbatim(path);
    #[cfg(windows)]
    {
        raw.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw.to_string_lossy().into_owned()
    }
}

pub fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

/// Reject write paths that traverse `..` through a missing parent directory (`missing/../file`),
/// which could otherwise produce an ambiguous lock key relative to the resolved target.
/// Normal resolvable `existing/../file` paths are normalized and permitted.
pub fn validate_writable_path(abs_path: &Path) -> Result<PathBuf, String> {
    let mut prefix = PathBuf::new();
    let comps: Vec<Component<'_>> = abs_path.components().collect();
    for (idx, comp) in comps.iter().enumerate() {
        match comp {
            Component::Prefix(p) => prefix.push(p.as_os_str()),
            Component::RootDir => prefix.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::Normal(seg) => {
                prefix.push(seg);
            }
            Component::ParentDir => {
                // If any ancestor preceding `..` does not exist on disk (or is a symlink we cannot safely resolve),
                // refuse the ambiguous traversal before acquiring locks or mutating disk.
                let meta = fs::symlink_metadata(&prefix).map_err(|_| {
                    format!(
                        "[AMBIGUOUS_PATH; not_applied] Refused path with unresolvable parent traversal before '..': {}",
                        abs_path.display()
                    )
                })?;
                if !meta.is_dir() && !meta.file_type().is_symlink() {
                    return Err(format!(
                        "[AMBIGUOUS_PATH; not_applied] Refused path traversing '..' through non-directory: {}",
                        abs_path.display()
                    ));
                }
                let resolved = fs::canonicalize(&prefix).map_err(|_| {
                    format!(
                        "[AMBIGUOUS_PATH; not_applied] Cannot resolve parent directory before '..': {}",
                        abs_path.display()
                    )
                })?;
                prefix = strip_windows_verbatim(&resolved);
                if !prefix.pop() && idx + 1 < comps.len() {
                    return Err(format!(
                        "[AMBIGUOUS_PATH; not_applied] Invalid '..' above filesystem root: {}",
                        abs_path.display()
                    ));
                }
            }
        }
    }
    Ok(prefix)
}

/// Resolve the deepest existing ancestor via `canonicalize` and re-attach remaining segments,
/// matching `canonicalLockPath` in `src/file-lock.ts`.
pub fn canonical_lock_path(abs_path: &Path) -> PathBuf {
    let normalized = validate_writable_path(abs_path).unwrap_or_else(|_| abs_path.to_path_buf());
    let mut cur = normalized.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(real) = fs::canonicalize(&cur) {
            let mut out = strip_windows_verbatim(&real);
            for seg in tail.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
        match (cur.file_name().map(|s| s.to_os_string()), cur.parent().map(|p| p.to_path_buf())) {
            (Some(name), Some(parent)) if parent != cur => {
                tail.push(name);
                cur = parent;
            }
            _ => return strip_windows_verbatim(&normalized),
        }
    }
}

pub fn canonical_lock_key(abs_path: &Path) -> String {
    normalize_path_key(&canonical_lock_path(abs_path))
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    let digest = h.finalize();
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// Query OS-authoritative `username:uid` tag matching Node's `os.userInfo()` (`uid=-1` on Windows).
fn os_user_tag() -> String {
    #[cfg(unix)]
    {
        unsafe {
            let uid = libc::geteuid();
            let mut pwd: libc::passwd = std::mem::zeroed();
            let mut buf = vec![0u8; 4096];
            let mut result: *mut libc::passwd = std::ptr::null_mut();
            let rc = libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
                &mut result,
            );
            if rc == 0 && !result.is_null() && !pwd.pw_name.is_null() {
                let name = std::ffi::CStr::from_ptr(pwd.pw_name)
                    .to_string_lossy()
                    .into_owned();
                return format!("{name}:{uid}");
            }
            return format!("uid:{uid}");
        }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;
        let mut buf = vec![0u16; 256];
        let mut len: u32 = buf.len() as u32;
        let ok = unsafe { GetUserNameW(buf.as_mut_ptr(), &mut len) };
        if ok != 0 && len > 1 {
            let name = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
            return format!("{name}:-1");
        }
        let user = std::env::var("USERNAME").unwrap_or_else(|_| "user".into());
        format!("{user}:-1")
    }
    #[cfg(not(any(unix, windows)))]
    {
        let user = std::env::var("USER").unwrap_or_else(|_| "user".into());
        format!("{user}:-1")
    }
}

/// Query cached OS-authoritative `<digest16>` tag matching Node's `os.userInfo()` (`uid=-1` on Windows).
fn os_user_root_suffix() -> &'static str {
    static DIGEST: OnceLock<String> = OnceLock::new();
    DIGEST.get_or_init(|| sha256_hex(&os_user_tag())[..16].to_string())
}

/// Exact lock root directory matching Node `getCrossProcessLockRoot()` in `src/file-lock.ts`.
pub fn cross_process_lock_root() -> PathBuf {
    if let Ok(v) = std::env::var("PI_CHARSET_LOCK_DIR") {
        let t = v.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    std::env::temp_dir().join(format!("pi-charset-locks-{}", os_user_root_suffix()))
}

pub fn lock_claim_path_for_key(canonical_key: &str) -> PathBuf {
    let hash = &sha256_hex(canonical_key)[..32];
    cross_process_lock_root().join(format!("{hash}.lock"))
}

#[derive(Debug, Serialize, Deserialize)]
struct LockOwnerRecord {
    pid: u32,
    token: String,
    #[serde(rename = "createdAt")]
    created_at: u64,
}

struct HeldOsLock {
    claim_path: PathBuf,
    owner_bytes: Vec<u8>,
    _pin: Option<fs::File>,
    identity: FileIdentity,
}

impl Drop for HeldOsLock {
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{AsRawHandle, FromRawHandle};
            use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
            use windows_sys::Win32::Storage::FileSystem::{
                CreateFileW, FileDispositionInfo, FileDispositionInfoEx,
                GetFileInformationByHandle, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
                DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
                FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
                FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX, FILE_FLAG_OPEN_REPARSE_POINT,
                FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ,
                FILE_SHARE_WRITE, OPEN_EXISTING,
            };

            let mut reopened;
            let f = if let Some(pin) = self._pin.as_mut() {
                // The descriptor pins the inode and deletion is bound to that same handle.
                if file_identity_for_path(&self.claim_path) != Some(self.identity) {
                    return;
                }
                pin
            } else {
                let wide: Vec<u16> = self.claim_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
                let handle = unsafe {
                    CreateFileW(
                        wide.as_ptr(),
                        FILE_READ_DATA | FILE_READ_ATTRIBUTES | DELETE,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        std::ptr::null(),
                        OPEN_EXISTING,
                        FILE_FLAG_OPEN_REPARSE_POINT,
                        std::ptr::null_mut(),
                    )
                };
                if handle == INVALID_HANDLE_VALUE || handle.is_null() {
                    return;
                }
                // Take immediate ownership so the handle closes on every exit path.
                reopened = unsafe { fs::File::from_raw_handle(handle as _) };
                &mut reopened
            };
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            let ok = unsafe { GetFileInformationByHandle(f.as_raw_handle() as _, &mut info) };
            if ok == 0 {
                return;
            }
            if (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0 {
                return;
            }
            let cur_dev = info.dwVolumeSerialNumber as u64;
            let cur_ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
            if self.identity.dev != cur_dev || self.identity.ino != cur_ino {
                return;
            }
            let mut cur_bytes = Vec::with_capacity(self.owner_bytes.len());
            if f.read_to_end(&mut cur_bytes).is_ok() && cur_bytes == self.owner_bytes {
                let disp_ex = FILE_DISPOSITION_INFO_EX {
                    Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
                };
                let marked = unsafe {
                    SetFileInformationByHandle(
                        f.as_raw_handle() as _,
                        FileDispositionInfoEx,
                        &disp_ex as *const _ as *const _,
                        std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
                    )
                };
                if marked == 0 {
                    let disp = FILE_DISPOSITION_INFO { DeleteFile: 1 };
                    unsafe {
                        SetFileInformationByHandle(
                            f.as_raw_handle() as _,
                            FileDispositionInfo,
                            &disp as *const _ as *const _,
                            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
                        )
                    };
                }
                // Preserve the path if both handle-bound deletion methods fail.
            }
        }
        #[cfg(not(windows))]
        {
            #[cfg(unix)]
            let opened = {
                use std::os::unix::fs::OpenOptionsExt;
                OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&self.claim_path)
            };
            #[cfg(not(unix))]
            let opened = fs::File::open(&self.claim_path);
            if let Ok(mut f) = opened {
                let is_reg = f.metadata().map(|m| m.is_file()).unwrap_or(false);
                let id_ok = file_identity_for_file(&f)
                    .is_some_and(|cur| self.identity.dev == cur.dev && self.identity.ino == cur.ino);
                if is_reg && id_ok {
                    let mut cur_bytes = Vec::with_capacity(self.owner_bytes.len());
                    if f.read_to_end(&mut cur_bytes).is_ok() && cur_bytes == self.owner_bytes {
                        drop(f);
                        let _ = fs::remove_file(&self.claim_path);
                    }
                }
            }
        }
    }
}

// Stable records can be reused while an open descriptor pins the original file identity.
// Batch claims use an acquisition counter so the callback can run with zero lock descriptors.
static PROCESS_OWNER: OnceLock<(u64, u64)> = OnceLock::new();
static CLAIM_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn process_owner() -> (u64, u64) {
    use std::hash::{BuildHasher, Hasher};
    *PROCESS_OWNER.get_or_init(|| {
        let nonce = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let epoch_ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        (nonce, epoch_ms)
    })
}

static ENSURED_LOCK_ROOT: std::sync::OnceLock<Mutex<std::collections::HashSet<PathBuf>>> =
    std::sync::OnceLock::new();

fn ensure_lock_root_cached(root: &Path) -> Result<(), String> {
    let set = ENSURED_LOCK_ROOT.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    if set.lock().contains(root) {
        if let Ok(meta) = fs::symlink_metadata(root) {
            if meta.is_dir() && !meta.file_type().is_symlink() {
                return Ok(());
            }
        }
        set.lock().remove(root);
    }
    fs::create_dir_all(root).map_err(|e| format!("Failed creating lock root {}: {e}", root.display()))?;
    let meta = fs::symlink_metadata(root)
        .map_err(|e| format!("Cannot inspect lock root {}: {e}", root.display()))?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(format!("[LOCK_INVARIANT_FAILED; not_applied] Unsafe lock root: {}", root.display()));
    }
    set.lock().insert(root.to_path_buf());
    Ok(())
}

fn acquire_os_lock(canonical_key: &str, timeout_ms: u64, pin_identity: bool) -> Result<HeldOsLock, String> {
    let root = cross_process_lock_root();
    ensure_lock_root_cached(&root)?;
    let hash = sha256_hex(canonical_key);
    let claim_path = root.join(format!("{}.lock", &hash[..32]));
    let (nonce, epoch_ms) = process_owner();
    let sequence = if pin_identity { 0 } else { CLAIM_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed) };
    let token = sha256_hex(&format!("{}:{nonce}:{sequence}:{canonical_key}", std::process::id()))[..24].to_string();
    let rec = LockOwnerRecord {
        pid: std::process::id(),
        token,
        created_at: epoch_ms,
    };
    let owner_bytes = serde_json::to_vec(&rec).map_err(|e| e.to_string())?;

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut backoff_ms: u64 = 2;

    loop {
        #[allow(unused_mut)]
        let mut open_opts = OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_TEMPORARY;
            open_opts.attributes(FILE_ATTRIBUTE_TEMPORARY);
        }
        match open_opts.open(&claim_path) {
            Ok(mut f) => {
                let identity = file_identity_for_file(&f)
                    .filter(|id| id.ino != 0)
                    .ok_or_else(|| format!("Cannot verify lock file identity: {}", claim_path.display()))?;
                #[cfg(windows)]
                let pin = if pin_identity {
                    use std::os::windows::fs::OpenOptionsExt;
                    use windows_sys::Win32::Foundation::GENERIC_READ;
                    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_FLAG_OPEN_REPARSE_POINT};
                    let opened = OpenOptions::new().access_mode(GENERIC_READ | DELETE)
                        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(&claim_path);
                    match opened {
                        Ok(pin) if file_identity_for_file(&pin) == Some(identity) => Some(pin),
                        _ => {
                            if file_identity_for_path(&claim_path) == Some(identity) {
                                let _ = fs::remove_file(&claim_path);
                            }
                            return Err(format!("Cannot pin lock file identity: {}", claim_path.display()));
                        }
                    }
                } else {
                    None
                };
                if let Err(e) = f.write_all(&owner_bytes) {
                    if file_identity_for_path(&claim_path) == Some(identity) {
                        let _ = fs::remove_file(&claim_path);
                    }
                    return Err(format!("Failed writing lock claim: {e}"));
                }
                #[cfg(not(windows))]
                let pin = pin_identity.then_some(f);
                return Ok(HeldOsLock { claim_path, owner_bytes, identity, _pin: pin });
            }
            Err(e) => {
                use std::io::ErrorKind;
                let retryable = matches!(
                    e.kind(),
                    ErrorKind::AlreadyExists | ErrorKind::PermissionDenied
                );
                if e.kind() == ErrorKind::NotFound {
                    let _ = fs::create_dir_all(&root);
                    continue;
                }
                if !retryable {
                    return Err(format!("Lock acquisition failed for {}: {e}", claim_path.display()));
                }
                if Instant::now() >= deadline {
                    return Err(format!(
                        "[LOCK_BUSY; not_applied] Timed out after {timeout_ms}ms waiting for cooperative lock ({}).",
                        claim_path.file_name().unwrap_or_default().to_string_lossy()
                    ));
                }
                std::thread::sleep(Duration::from_millis(backoff_ms));
                backoff_ms = (backoff_ms * 16 / 10).clamp(2, 40);
            }
        }
    }
}

fn lock_timeout_ms() -> u64 {
    std::env::var("PI_CHARSET_LOCK_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_LOCK_TIMEOUT_MS)
}

/// Acquire in-process + cross-process cooperative locks in strict sorted canonical-key order (deadlock-free).
pub fn with_locked_canonical_keys<T, F>(raw_keys: &[String], f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    let mut keys = raw_keys.to_vec();
    keys.sort();
    keys.dedup();

    // Acquire in-process mutexes in sorted order first so intra-process contention doesn't hit disk.
    let arcs: Vec<Arc<Mutex<()>>> = {
        let mut map = process_locks().lock();
        keys.iter()
            .map(|k| map.entry(k.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone())
            .collect()
    };
    let mut _in_proc_guards = Vec::with_capacity(arcs.len());
    for a in &arcs {
        _in_proc_guards.push(a.lock());
    }

    let timeout = lock_timeout_ms();
    let mut _os_guards = Vec::with_capacity(keys.len());
    for k in &keys {
        _os_guards.push(acquire_os_lock(k, timeout, keys.len() == 1)?);
    }

    f()
}

/// Acquire in-process + cross-process cooperative locks in strict sorted canonical-key order (deadlock-free).
pub fn with_path_locks<T, F>(paths: &[PathBuf], f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    let mut keys: Vec<String> = Vec::with_capacity(paths.len());
    for p in paths {
        let validated = validate_writable_path(p)?;
        keys.push(canonical_lock_key(&validated));
    }
    with_locked_canonical_keys(&keys, f)
}
