//! Cooperative cross-process single-file `wx` lock 100% interoperable with Node `src/file-lock.ts`.
//!
//! - Uses the exact same `<lockRoot>/<sha256(canonicalKey)[..32]>.lock` path as Node v0.1.12–v0.1.17.
//! - Uses `OpenOptions::create_new(true)` (`O_CREAT | O_EXCL` / `CREATE_NEW`) for atomic claim.
//! - Closes the claim file descriptor immediately after writing owner JSON so multi-file locks hold 0 FDs.
//! - Verifies exact owner bytes before unlinking on release (never steals or clobbers another process's lock).

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEFAULT_LOCK_TIMEOUT_MS: u64 = 10_000;

static IN_PROCESS_LOCKS: std::sync::OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    std::sync::OnceLock::new();

fn process_locks() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    IN_PROCESS_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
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

/// Resolve the deepest existing ancestor via `canonicalize` and re-attach remaining segments,
/// matching `canonicalLockPath` in `src/file-lock.ts`.
pub fn canonical_lock_path(abs_path: &Path) -> PathBuf {
    let mut cur = abs_path.to_path_buf();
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
            _ => return strip_windows_verbatim(abs_path),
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

/// Exact lock root directory matching Node `getCrossProcessLockRoot()` in `src/file-lock.ts`.
pub fn cross_process_lock_root() -> PathBuf {
    if let Ok(v) = std::env::var("PI_CHARSET_LOCK_DIR") {
        let t = v.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    // Match Node's `os.userInfo()` tag (`username:uid`, where Windows uid is `-1`).
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "user".into());
    #[cfg(windows)]
    let user_tag = format!("{user}:-1");
    #[cfg(not(windows))]
    let user_tag = {
        let uid = std::env::var("UID").unwrap_or_else(|_| "1000".into());
        format!("{user}:{uid}")
    };
    let digest = &sha256_hex(&user_tag)[..16];
    std::env::temp_dir().join(format!("pi-charset-locks-{digest}"))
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
}

impl Drop for HeldOsLock {
    fn drop(&mut self) {
        if let Ok(meta) = fs::symlink_metadata(&self.claim_path) {
            if meta.is_file() && !meta.file_type().is_symlink() {
                if let Ok(cur_bytes) = fs::read(&self.claim_path) {
                    if cur_bytes == self.owner_bytes {
                        let _ = fs::remove_file(&self.claim_path);
                    }
                }
            }
        }
    }
}

static ENSURED_LOCK_ROOT: std::sync::OnceLock<Mutex<std::collections::HashSet<PathBuf>>> =
    std::sync::OnceLock::new();

fn ensure_lock_root_cached(root: &Path) -> Result<(), String> {
    let set = ENSURED_LOCK_ROOT.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    if set.lock().contains(root) {
        return Ok(());
    }
    fs::create_dir_all(root).map_err(|e| format!("Failed creating lock root {}: {e}", root.display()))?;
    set.lock().insert(root.to_path_buf());
    Ok(())
}

fn acquire_os_lock(canonical_key: &str, timeout_ms: u64) -> Result<HeldOsLock, String> {
    let root = cross_process_lock_root();
    ensure_lock_root_cached(&root)?;
    let claim_path = lock_claim_path_for_key(canonical_key);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let token = sha256_hex(&format!("{}:{}:{canonical_key}", std::process::id(), nonce))[..24].to_string();
    let rec = LockOwnerRecord {
        pid: std::process::id(),
        token,
        created_at: now_ms,
    };
    let owner_bytes = serde_json::to_vec(&rec).map_err(|e| e.to_string())?;

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut backoff_ms: u64 = 2;

    loop {
        match OpenOptions::new().write(true).create_new(true).open(&claim_path) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(&owner_bytes) {
                    drop(f);
                    let _ = fs::remove_file(&claim_path);
                    return Err(format!("Failed writing lock claim: {e}"));
                }
                drop(f); // Close FD before entering critical section.
                return Ok(HeldOsLock { claim_path, owner_bytes });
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
pub fn with_path_locks<T, F>(paths: &[PathBuf], f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    let mut keys: Vec<String> = paths.iter().map(|p| canonical_lock_key(p)).collect();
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
        _os_guards.push(acquire_os_lock(k, timeout)?);
    }

    f()
}
