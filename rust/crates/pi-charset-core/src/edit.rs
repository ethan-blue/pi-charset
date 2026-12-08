//! 4-mode exact editing (`edits`, `hashlines`, `patch`, `wholeFile`) and atomic-preflight
//! multi-file `apply_patch` (Codex `*** Begin Patch` / unified diff) preserving exact encoding, BOM, and EOL.

use crate::encoding::{encode_strict, restore_line_endings_cow, FileKind, LineEndingKind};
use crate::hashline::{line_hash, parse_anchor};
use crate::lock::{
    canonical_lock_key, canonical_lock_path, file_identity_for_path, normalize_path_key,
    validate_writable_path, with_locked_canonical_keys, FileIdentity,
};
use crate::store::{
    open_writable_regular_handle, stage_temp_file, CharsetStore, PendingUndo, PreparedWrite, UndoEntry,
    WriteOutcome,
};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Debug, Clone, Deserialize)]
pub struct ExactEdit {
    #[serde(rename = "oldText")]
    pub old_text: String,
    #[serde(rename = "newText")]
    pub new_text: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HashlineEditOp {
    pub op: String,
    pub start: Option<String>,
    pub end: Option<String>,
    pub anchor: Option<String>,
    pub content: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApplyPatchFileResult {
    pub action: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_to: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApplyPatchResult {
    pub files: Vec<ApplyPatchFileResult>,
    pub batch_id: Option<u64>,
    pub summary: String,
}

fn normalize_lf(s: &str) -> Cow<'_, str> {
    restore_line_endings_cow(s, LineEndingKind::LF)
}

/// Apply exact search-and-replace edits cleanly against LF-normalized text (rejecting non-unique or missing matches).
pub fn plan_exact_edits(before: &str, edits: &[ExactEdit]) -> Result<String, String> {
    if edits.is_empty() {
        return Err("[INVALID_INPUT; not_applied] edits[] must be non-empty.".into());
    }
    let lf = normalize_lf(before);
    let mut ranges: Vec<(usize, usize, Cow<'_, str>)> = Vec::with_capacity(edits.len());

    for (idx, ed) in edits.iter().enumerate() {
        if ed.old_text.is_empty() {
            return Err(format!("[INVALID_INPUT; not_applied] edits[{idx}].oldText cannot be empty."));
        }
        let needle = normalize_lf(&ed.old_text);
        let repl = normalize_lf(&ed.new_text);
        let first = lf.find(needle.as_ref()).ok_or_else(|| {
            format!("[NO_MATCH; not_applied] edits[{idx}].oldText not found in file.")
        })?;
        let step = needle.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        if lf[first + step..].contains(needle.as_ref()) {
            return Err(format!(
                "[AMBIGUOUS_MATCH; not_applied] edits[{idx}].oldText matched multiple locations; include more surrounding context."
            ));
        }
        ranges.push((first, first + needle.len(), repl));
    }

    ranges.sort_by_key(|r| r.0);
    for w in ranges.windows(2) {
        if w[0].1 > w[1].0 {
            return Err("[OVERLAPPING_EDITS; not_applied] Two edits overlap in the target file.".into());
        }
    }

    let mut out = String::with_capacity(lf.len());
    let mut cursor = 0usize;
    for (s, e, repl) in ranges {
        out.push_str(&lf[cursor..s]);
        out.push_str(&repl);
        cursor = e;
    }
    out.push_str(&lf[cursor..]);
    Ok(out)
}

/// Apply content-addressed Hashline edits (`replace`, `delete`, `insert_after`, `insert_before`).
pub fn plan_hashline_edits(before: &str, ops: &[HashlineEditOp]) -> Result<String, String> {
    if ops.is_empty() {
        return Err("[INVALID_INPUT; not_applied] hashlines[] must be non-empty.".into());
    }
    let lf = normalize_lf(before);
    let had_trailing_nl = lf.ends_with('\n');
    let mut lines: Vec<String> = if lf.is_empty() {
        Vec::new()
    } else {
        let mut v: Vec<String> = lf.split('\n').map(|s| s.to_string()).collect();
        if had_trailing_nl && v.last().map(String::is_empty).unwrap_or(false) {
            v.pop();
        }
        v
    };

    let verify_anchor = |a: &str| -> Result<usize, String> {
        let (ln, expected_hex) = parse_anchor(a)?;
        if ln > lines.len() {
            return Err(format!(
                "[HASH_MISMATCH; not_applied] Anchor {a} is out of range (file has {} lines).",
                lines.len()
            ));
        }
        let actual = line_hash(&lines[ln - 1]);
        if actual != expected_hex {
            return Err(format!(
                "[HASH_MISMATCH; not_applied] Line {ln} changed: expected {ln}:{expected_hex}, actual {ln}:{actual}|{}",
                lines[ln - 1]
            ));
        }
        Ok(ln)
    };

    // Collect validated line-index operations, then apply from bottom to top so line numbers don't shift.
    #[derive(Clone)]
    enum LinePatch {
        Replace(usize, usize, Vec<String>), // 0-based inclusive..exclusive
        InsertAt(usize, Vec<String>),
    }

    let mut patches: Vec<(usize, LinePatch)> = Vec::with_capacity(ops.len());
    for op in ops {
        let new_lines: Vec<String> = op
            .content
            .as_deref()
            .map(|c| {
                let c_lf = normalize_lf(c);
                let trimmed = c_lf.strip_suffix('\n').unwrap_or(&c_lf);
                trimmed.split('\n').map(|s| s.to_string()).collect()
            })
            .unwrap_or_default();

        match op.op.as_str() {
            "replace" => {
                let s_str = op.start.as_deref().or(op.anchor.as_deref())
                    .ok_or_else(|| "[INVALID_INPUT; not_applied] replace requires start anchor.".to_string())?;
                let s_ln = verify_anchor(s_str)?;
                let e_ln = if let Some(e_str) = op.end.as_deref() {
                    verify_anchor(e_str)?
                } else {
                    s_ln
                };
                if e_ln < s_ln {
                    return Err("[INVALID_INPUT; not_applied] end anchor must be >= start anchor.".into());
                }
                patches.push((s_ln - 1, LinePatch::Replace(s_ln - 1, e_ln, new_lines)));
            }
            "delete" => {
                let s_str = op.start.as_deref().or(op.anchor.as_deref())
                    .ok_or_else(|| "[INVALID_INPUT; not_applied] delete requires start anchor.".to_string())?;
                let s_ln = verify_anchor(s_str)?;
                let e_ln = if let Some(e_str) = op.end.as_deref() {
                    verify_anchor(e_str)?
                } else {
                    s_ln
                };
                if e_ln < s_ln {
                    return Err("[INVALID_INPUT; not_applied] end anchor must be >= start anchor.".into());
                }
                patches.push((s_ln - 1, LinePatch::Replace(s_ln - 1, e_ln, Vec::new())));
            }
            "insert_after" => {
                let a_str = op.anchor.as_deref().or(op.start.as_deref())
                    .ok_or_else(|| "[INVALID_INPUT; not_applied] insert_after requires anchor.".to_string())?;
                let ln = verify_anchor(a_str)?;
                patches.push((ln, LinePatch::InsertAt(ln, new_lines)));
            }
            "insert_before" => {
                let a_str = op.anchor.as_deref().or(op.start.as_deref())
                    .ok_or_else(|| "[INVALID_INPUT; not_applied] insert_before requires anchor.".to_string())?;
                let ln = verify_anchor(a_str)?;
                patches.push((ln - 1, LinePatch::InsertAt(ln - 1, new_lines)));
            }
            other => {
                return Err(format!("[INVALID_INPUT; not_applied] Unknown hashline op \"{other}\"."));
            }
        }
    }

    patches.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in patches {
        match p {
            LinePatch::Replace(s, e, repl) => {
                lines.splice(s..e, repl);
            }
            LinePatch::InsertAt(pos, ins) => {
                lines.splice(pos..pos, ins);
            }
        }
    }

    let mut out = lines.join("\n");
    if had_trailing_nl && !lines.is_empty() {
        out.push('\n');
    }
    Ok(out)
}

#[derive(Debug, Clone)]
pub enum PatchFileOp {
    Add { path: String, content: String },
    Delete { path: String },
    Update { path: String, move_to: Option<String>, hunks: Vec<Vec<String>> },
}

/// Parse Codex `*** Begin Patch` or standard unified diff multi-file patches cleanly in memory.
pub fn parse_multi_file_patch(patch_text: &str) -> Result<Vec<PatchFileOp>, String> {
    let lf = normalize_lf(patch_text);
    let raw_lines: Vec<&str> = lf.lines().collect();
    let mut ops: Vec<PatchFileOp> = Vec::new();
    let mut i = 0usize;

    // Codex `*** Begin Patch` envelope
    if raw_lines.iter().any(|l| l.trim() == "*** Begin Patch") {
        while i < raw_lines.len() && raw_lines[i].trim() != "*** Begin Patch" {
            i += 1;
        }
        i += 1;
        while i < raw_lines.len() {
            let line = raw_lines[i];
            if line.trim() == "*** End Patch" {
                break;
            }
            if let Some(p) = line.strip_prefix("*** Add File: ") {
                let path = p.trim().to_string();
                i += 1;
                let mut content_lines = Vec::new();
                while i < raw_lines.len() && !raw_lines[i].starts_with("*** ") {
                    let l = raw_lines[i];
                    content_lines.push(l.strip_prefix('+').unwrap_or(l));
                    i += 1;
                }
                let mut content = content_lines.join("\n");
                if !content.is_empty() {
                    content.push('\n');
                }
                ops.push(PatchFileOp::Add { path, content });
            } else if let Some(p) = line.strip_prefix("*** Delete File: ") {
                ops.push(PatchFileOp::Delete { path: p.trim().to_string() });
                i += 1;
            } else if let Some(p) = line.strip_prefix("*** Update File: ") {
                let path = p.trim().to_string();
                i += 1;
                let mut move_to = None;
                if i < raw_lines.len() {
                    if let Some(mp) = raw_lines[i].strip_prefix("*** Move to: ") {
                        move_to = Some(mp.trim().to_string());
                        i += 1;
                    }
                }
                let mut hunks: Vec<Vec<String>> = Vec::new();
                while i < raw_lines.len() && !raw_lines[i].starts_with("*** ") {
                    if raw_lines[i].starts_with("@@") {
                        i += 1;
                        let mut hunk = Vec::new();
                        while i < raw_lines.len()
                            && !raw_lines[i].starts_with("@@")
                            && !raw_lines[i].starts_with("*** ")
                        {
                            hunk.push(raw_lines[i].to_string());
                            i += 1;
                        }
                        if !hunk.is_empty() {
                            hunks.push(hunk);
                        }
                    } else {
                        i += 1;
                    }
                }
                ops.push(PatchFileOp::Update { path, move_to, hunks });
            } else {
                i += 1;
            }
        }
        return if ops.is_empty() {
            Err("[INVALID_INPUT; not_applied] Patch contains no file operations.".into())
        } else {
            Ok(ops)
        };
    }

    // Standard unified diff (`--- a/...` / `+++ b/...`)
    while i < raw_lines.len() {
        if raw_lines[i].starts_with("--- ") && i + 1 < raw_lines.len() && raw_lines[i + 1].starts_with("+++ ") {
            let old_p = raw_lines[i][4..].trim().trim_start_matches("a/");
            let new_p = raw_lines[i + 1][4..].trim().trim_start_matches("b/");
            i += 2;
            let mut hunks: Vec<Vec<String>> = Vec::new();
            while i < raw_lines.len() && !raw_lines[i].starts_with("--- ") && !raw_lines[i].starts_with("diff --git ") {
                if raw_lines[i].starts_with("@@") {
                    i += 1;
                    let mut hunk = Vec::new();
                    while i < raw_lines.len()
                        && !raw_lines[i].starts_with("@@")
                        && !raw_lines[i].starts_with("--- ")
                        && !raw_lines[i].starts_with("diff --git ")
                    {
                        hunk.push(raw_lines[i].to_string());
                        i += 1;
                    }
                    if !hunk.is_empty() {
                        hunks.push(hunk);
                    }
                } else {
                    i += 1;
                }
            }
            if old_p == "/dev/null" {
                let mut content: Vec<String> = Vec::new();
                for h in hunks {
                    for l in h {
                        if let Some(added) = l.strip_prefix('+') {
                            content.push(added.to_string());
                        }
                    }
                }
                let mut s = content.join("\n");
                if !s.is_empty() { s.push('\n'); }
                ops.push(PatchFileOp::Add { path: new_p.to_string(), content: s });
            } else if new_p == "/dev/null" {
                ops.push(PatchFileOp::Delete { path: old_p.to_string() });
            } else {
                ops.push(PatchFileOp::Update { path: new_p.to_string(), move_to: None, hunks });
            }
        } else {
            i += 1;
        }
    }

    if ops.is_empty() {
        Err("[INVALID_INPUT; not_applied] Unrecognized or empty patch format.".into())
    } else {
        Ok(ops)
    }
}

/// Apply parsed hunks to a single file's LF-normalized text.
pub fn apply_hunks_to_text(before: &str, hunks: &[Vec<String>]) -> Result<String, String> {
    let mut cur = normalize_lf(before);
    for (hi, hunk) in hunks.iter().enumerate() {
        let mut old_block = Vec::new();
        let mut new_block = Vec::new();
        for l in hunk {
            if l == "\\ No newline at end of file" {
                continue;
            }
            if let Some(rest) = l.strip_prefix('-') {
                old_block.push(rest);
            } else if let Some(rest) = l.strip_prefix('+') {
                new_block.push(rest);
            } else if let Some(rest) = l.strip_prefix(' ') {
                old_block.push(rest);
                new_block.push(rest);
            } else {
                old_block.push(l.as_str());
                new_block.push(l.as_str());
            }
        }
        let needle = old_block.join("\n");
        let repl = new_block.join("\n");
        if needle.is_empty() {
            let owned = cur.to_mut();
            owned.push_str(&repl);
            continue;
        }
        let pos = cur.find(&needle).ok_or_else(|| {
            format!("[NO_MATCH; not_applied] Hunk #{hi} context not found in target file.")
        })?;
        let step = needle.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        if cur[pos + step..].contains(&needle) {
            return Err(format!("[AMBIGUOUS_MATCH; not_applied] Hunk #{hi} matched multiple locations."));
        }
        let mut next = String::with_capacity(cur.len() + repl.len());
        next.push_str(&cur[..pos]);
        next.push_str(&repl);
        next.push_str(&cur[pos + needle.len()..]);
        cur = Cow::Owned(next);
    }
    Ok(cur.into_owned())
}

pub fn execute_single_edit(
    store: &CharsetStore,
    abs_path: &Path,
    edits: Option<&[ExactEdit]>,
    hashlines: Option<&[HashlineEditOp]>,
    patch: Option<&str>,
    whole_file: Option<&str>,
    expected_version: Option<&str>,
    caller_id: Option<&str>,
) -> Result<WriteOutcome, String> {
    let validated = validate_writable_path(abs_path)?;
    let lock_key = canonical_lock_key(&validated);
    with_locked_canonical_keys(&[lock_key], || {
        // Read live bytes ONCE without refreshing caller/global read baselines!
        let snap = store.inspect_live_for_mutation(&validated)?;
        if let Some(exp) = expected_version {
            if snap.sha1 != exp {
                return Err(format!(
                    "[STALE_VERSION; not_applied] Refused to edit {}: expectedVersion={exp} does not match on-disk version ({}).",
                    validated.display(),
                    snap.sha1
                ));
            }
        } else if let Some(obs) = store.lookup_baseline(&snap.key, caller_id) {
            if obs != snap.sha1 {
                return Err(format!(
                    "[STALE_READ; not_applied] File {} changed externally since last read (expected {obs}, disk {}). Re-read before editing.",
                    validated.display(),
                    snap.sha1
                ));
            }
        }
        let next_text = if let Some(ed) = edits {
            plan_exact_edits(&snap.text, ed)?
        } else if let Some(hl) = hashlines {
            plan_hashline_edits(&snap.text, hl)?
        } else if let Some(pt) = patch {
            let parsed = parse_multi_file_patch(pt)?;
            let mut cur = snap.text.as_str().to_string();
            for op in parsed {
                if let PatchFileOp::Update { hunks, .. } = op {
                    cur = apply_hunks_to_text(&cur, &hunks)?;
                }
            }
            cur
        } else if let Some(wf) = whole_file {
            wf.to_string()
        } else {
            return Err("[INVALID_INPUT; not_applied] Supply one of: edits, hashlines, patch, or wholeFile.".into());
        };
        // Reuse the already-verified live snapshot so prepare_write_locked performs ZERO extra disk reads!
        let exp_sha = snap.sha1.clone();
        let plan = store.prepare_write_locked(&validated, &next_text, Some(&exp_sha), caller_id, Some(snap))?;
        store.commit_prepared_write_locked(plan, caller_id, None, "edit", |entry| {
            store.push_undo(entry);
        })
    })
}

fn verify_before_unlink(abs: &Path, expected_bytes: &[u8], expected_id: Option<FileIdentity>) -> Result<(), String> {
    let (mut file, stamp, cur_id) = open_writable_regular_handle(abs).map_err(|e| {
        if e.starts_with("[NOT_FOUND;") || e.starts_with("[READ_FAILED;") {
            format!("[STALE_PLAN; not_applied] Cannot verify before delete {}: {e}", abs.display())
        } else {
            e
        }
    })?;
    if let (Some(exp), Some(cur)) = (expected_id, cur_id) {
        if exp.dev != cur.dev || exp.ino != cur.ino {
            return Err(format!(
                "[STALE_PLAN; not_applied] Target file identity (dev/ino) changed externally before delete: {}",
                abs.display()
            ));
        }
    }
    if stamp.size as usize != expected_bytes.len() {
        return Err(format!(
            "[STALE_PLAN; not_applied] Target file bytes changed externally before delete: {}",
            abs.display()
        ));
    }
    let mut live = Vec::with_capacity(expected_bytes.len());
    file.read_to_end(&mut live)
        .map_err(|e| format!("[STALE_PLAN; not_applied] Cannot re-read before delete {}: {e}", abs.display()))?;
    if live != expected_bytes {
        return Err(format!(
            "[STALE_PLAN; not_applied] Target file bytes changed externally before delete: {}",
            abs.display()
        ));
    }
    Ok(())
}

/// All-or-nothing pre-flight multi-file `apply_patch` holding sorted cross-process locks across all targets.
pub fn execute_apply_patch(
    store: &CharsetStore,
    cwd: &Path,
    patch_text: &str,
    expected_versions: Option<&HashMap<String, String>>,
    caller_id: Option<&str>,
) -> Result<ApplyPatchResult, String> {
    let ops = parse_multi_file_patch(patch_text)?;

    struct ResolvedTarget {
        abs: PathBuf,
        key: String,
        dest: Option<(PathBuf, PathBuf, String)>,
    }

    // Validate and canonicalize every target ONCE up front.
    let mut lock_keys: Vec<String> = Vec::with_capacity(ops.len() * 2);
    let mut resolved_targets: Vec<ResolvedTarget> = Vec::with_capacity(ops.len());
    let mut seen_keys: HashSet<String> = HashSet::with_capacity(ops.len() * 2);
    let mut undo_slots_needed: usize = 0;

    for op in &ops {
        match op {
            PatchFileOp::Add { path, .. } | PatchFileOp::Delete { path } => {
                let abs = validate_writable_path(&cwd.join(path))?;
                let canon = canonical_lock_path(&abs);
                let k = normalize_path_key(&canon);
                if !seen_keys.insert(k.clone()) {
                    return Err(format!("[INVALID_INPUT; not_applied] Patch targets the same path more than once: {path}"));
                }
                lock_keys.push(k.clone());
                resolved_targets.push(ResolvedTarget { abs, key: k, dest: None });
                undo_slots_needed += 1;
            }
            PatchFileOp::Update { path, move_to, .. } => {
                let abs = validate_writable_path(&cwd.join(path))?;
                let canon = canonical_lock_path(&abs);
                let k = normalize_path_key(&canon);
                if !seen_keys.insert(k.clone()) {
                    return Err(format!("[INVALID_INPUT; not_applied] Patch targets the same path more than once: {path}"));
                }
                lock_keys.push(k.clone());
                let dest = if let Some(m) = move_to {
                    let dest_abs = validate_writable_path(&cwd.join(m))?;
                    let dest_canon = canonical_lock_path(&dest_abs);
                    let dk = normalize_path_key(&dest_canon);
                    if !seen_keys.insert(dk.clone()) {
                        return Err(format!("[INVALID_INPUT; not_applied] Patch destination conflicts with another target: {m}"));
                    }
                    lock_keys.push(dk.clone());
                    undo_slots_needed += 2; // Move records destination add + source delete
                    Some((dest_abs, dest_canon, dk))
                } else {
                    undo_slots_needed += 1;
                    None
                };
                resolved_targets.push(ResolvedTarget { abs, key: k, dest });
            }
        }
    }
    store.ensure_undo_capacity(undo_slots_needed)?;

    // Normalize expectedVersions keys for reliable lookup
    let mut exp_map: HashMap<String, String> = HashMap::new();
    if let Some(m) = expected_versions {
        for (k, v) in m {
            let trimmed = v.trim();
            if trimmed.is_empty() {
                return Err(format!("[INVALID_INPUT; not_applied] expectedVersions[{k}] must be a non-empty SHA-1 or \"absent\"."));
            }
            let canon = canonical_lock_key(&cwd.join(k));
            if let Some(prev) = exp_map.get(&canon) {
                if prev != trimmed {
                    return Err(format!("[INVALID_INPUT; not_applied] Conflicting expectedVersions entries for path: {k}"));
                }
            }
            exp_map.insert(canon, trimmed.to_string());
        }
    }

    with_locked_canonical_keys(&lock_keys, || {
        // Phase 1: Complete all-or-nothing pre-flight planning (including Gate 1/3 encoding & version checks)
        // BEFORE mutating a single file on disk!
        enum PlannedOp {
            Add {
                display: String,
                plan: PreparedWrite,
            },
            Delete {
                display: String,
                abs: PathBuf,
                canon: PathBuf,
                key: String,
                prev_raw: std::sync::Arc<Vec<u8>>,
                identity: Option<FileIdentity>,
            },
            Update {
                display: String,
                plan: PreparedWrite,
            },
            Move {
                display: String,
                move_to_display: String,
                src_abs: PathBuf,
                src_canon: PathBuf,
                src_key: String,
                src_raw: std::sync::Arc<Vec<u8>>,
                src_identity: Option<FileIdentity>,
                dest_plan: PreparedWrite,
            },
        }

        let mut planned = Vec::with_capacity(ops.len());
        for (op, target) in ops.iter().zip(resolved_targets.into_iter()) {
            match op {
                PatchFileOp::Add { path, content } => {
                    let ResolvedTarget { abs, key, .. } = target;
                    let exp = exp_map.get(&key).map(String::as_str);
                    if fs::symlink_metadata(&abs).is_ok() {
                        return Err(format!("[STALE_VERSION; not_applied] Cannot add existing file: {path}"));
                    }
                    if let Some(e) = exp {
                        if e != "absent" {
                            return Err(format!("[STALE_VERSION; not_applied] Expected {e} for new file {path}, found absent."));
                        }
                    }
                    let plan = store.prepare_write_locked(&abs, content, exp, caller_id, None)?;
                    planned.push(PlannedOp::Add { display: path.clone(), plan });
                }
                PatchFileOp::Delete { path } => {
                    let ResolvedTarget { abs, .. } = target;
                    let snap = store.inspect_live_for_mutation(&abs)?;
                    let exp = exp_map.get(&snap.key).map(String::as_str);
                    if let Some(e) = exp {
                        if snap.sha1 != e {
                            return Err(format!(
                                "[STALE_VERSION; not_applied] Delete version mismatch for {path} (expected {e}, actual {}).",
                                snap.sha1
                            ));
                        }
                    } else if let Some(obs) = store.lookup_baseline(&snap.key, caller_id) {
                        if obs != snap.sha1 {
                            return Err(format!(
                                "[STALE_READ; not_applied] File {path} changed externally since last read (expected {obs}, disk {}).",
                                snap.sha1
                            ));
                        }
                    }
                    planned.push(PlannedOp::Delete {
                        display: path.clone(),
                        abs: snap.abs_path.clone(),
                        canon: snap.abs_path.clone(),
                        key: snap.key.clone(),
                        prev_raw: std::sync::Arc::clone(&snap.raw),
                        identity: snap.identity,
                    });
                }
                PatchFileOp::Update { path, move_to, hunks } => {
                    let ResolvedTarget { abs, dest, .. } = target;
                    let snap = store.inspect_live_for_mutation(&abs)?;
                    let exp = exp_map.get(&snap.key).map(String::as_str);
                    if let Some(e) = exp {
                        if snap.sha1 != e {
                            return Err(format!(
                                "[STALE_VERSION; not_applied] Version mismatch for {path} (expected {e}, actual {}).",
                                snap.sha1
                            ));
                        }
                    } else if let Some(obs) = store.lookup_baseline(&snap.key, caller_id) {
                        if obs != snap.sha1 {
                            return Err(format!(
                                "[STALE_READ; not_applied] File {path} changed externally since last read (expected {obs}, disk {}).",
                                snap.sha1
                            ));
                        }
                    }
                    let next_text = apply_hunks_to_text(&snap.text, hunks)?;

                    if let (Some(mv_disp), Some((dest_abs, dest_canon, dest_key))) = (move_to, dest) {
                        if fs::symlink_metadata(&dest_abs).is_ok() {
                            return Err(format!(
                                "[STALE_VERSION; not_applied] Move destination already exists: {mv_disp}"
                            ));
                        }
                        if let Some(dest_exp) = exp_map.get(&dest_key) {
                            if dest_exp != "absent" {
                                return Err(format!(
                                    "[STALE_VERSION; not_applied] Expected {dest_exp} for move destination {mv_disp}, found absent."
                                ));
                            }
                        }
                        // Preserve source file's exact encoding, BOM, and EOL on the moved destination!
                        if snap.verdict.kind == FileKind::Binary || snap.verdict.kind == FileKind::Unknown {
                            return Err(format!("[BINARY_FILE; not_applied] Gate 3 refused moving non-text file: {path}"));
                        }
                        if snap.eol == LineEndingKind::MIXED {
                            return Err(format!("[MIXED_EOL; not_applied] Refused to move mixed-EOL file: {path}"));
                        }
                        let restored = restore_line_endings_cow(&next_text, snap.eol);
                        let encoded = encode_strict(&restored, &snap.encoding, snap.bom).map_err(|e| {
                            format!("[UNMAPPABLE; not_applied] Gate 1 refused move destination {mv_disp} ({}): {e}", snap.encoding)
                        })?;
                        let new_ver = crate::store::sha1_hex(&encoded);
                        let dest_plan = PreparedWrite {
                            config_hint: store.config_hint_for_file(&dest_abs),
                            abs_path: dest_abs,
                            canon_path: dest_canon,
                            key: dest_key,
                            existed: false,
                            prev_raw: None,
                            prev_identity: None,
                            encoded,
                            final_text: Some(restored.into_owned()),
                            target_enc: snap.encoding.clone(),
                            add_bom: snap.bom,
                            final_eol: snap.eol,
                            changed: true,
                            new_version: new_ver,
                        };
                        planned.push(PlannedOp::Move {
                            display: path.clone(),
                            move_to_display: mv_disp.clone(),
                            src_abs: snap.abs_path.clone(),
                            src_canon: snap.abs_path.clone(),
                            src_key: snap.key.clone(),
                            src_raw: std::sync::Arc::clone(&snap.raw),
                            src_identity: snap.identity,
                            dest_plan,
                        });
                    } else {
                        let exp_sha = snap.sha1.clone();
                        let plan = store.prepare_write_locked(&abs, &next_text, Some(&exp_sha), caller_id, Some(snap))?;
                        planned.push(PlannedOp::Update { display: path.clone(), plan });
                    }
                }
            }
        }

        // Phase 1.5: When 2+ non-Move targets write to existing directories, stage & sync their
        // temporary files in parallel BEFORE mutating any destination file (overlap NTFS FlushFileBuffers!).
        struct StagedTempGuard(Vec<Option<PathBuf>>);
        impl Drop for StagedTempGuard {
            fn drop(&mut self) {
                for p in self.0.iter().flatten() {
                    let _ = fs::remove_file(p);
                }
            }
        }

        let mut staged = StagedTempGuard(vec![None; planned.len()]);
        let stage_jobs: Vec<(usize, &PreparedWrite)> = planned
            .iter()
            .enumerate()
            .filter_map(|(idx, op)| match op {
                PlannedOp::Update { plan, .. } if plan.changed => Some((idx, plan)),
                PlannedOp::Add { plan, .. }
                    if plan.changed && plan.abs_path.parent().is_some_and(|d| d.is_dir()) =>
                {
                    Some((idx, plan))
                }
                _ => None,
            })
            .collect();

        if stage_jobs.len() >= 2 {
            let outcomes: Vec<parking_lot::Mutex<Option<Result<PathBuf, String>>>> =
                (0..stage_jobs.len()).map(|_| parking_lot::Mutex::new(None)).collect();
            let cursor = AtomicUsize::new(0);
            let workers = stage_jobs.len().min(4);
            let run_worker = || loop {
                let job_idx = cursor.fetch_add(1, Ordering::Relaxed);
                if job_idx >= stage_jobs.len() {
                    break;
                }
                let (_, plan) = stage_jobs[job_idx];
                let res = stage_temp_file(&plan.abs_path, &plan.encoded);
                *outcomes[job_idx].lock() = Some(res);
            };
            std::thread::scope(|s| {
                for _ in 1..workers {
                    s.spawn(&run_worker);
                }
                run_worker();
            });
            let mut first_err: Option<String> = None;
            for (job_idx, (plan_idx, _)) in stage_jobs.into_iter().enumerate() {
                if let Some(res) = outcomes[job_idx].lock().take() {
                    match res {
                        Ok(tmp_path) => staged.0[plan_idx] = Some(tmp_path),
                        Err(e) if first_err.is_none() => first_err = Some(e),
                        Err(_) => {}
                    }
                }
            }
            if let Some(err) = first_err {
                return Err(err);
            }
        }

        // Phase 2: Commit under one shared batch_id, reporting partial commits honestly as `uncertain`.
        let batch_id = if planned.len() > 1 || planned.iter().any(|p| matches!(p, PlannedOp::Move { .. })) {
            Some(store.allocate_batch_id())
        } else {
            None
        };
        let mut pending_undo = PendingUndo::new(store, undo_slots_needed);
        let mut results = Vec::with_capacity(planned.len());
        let mut committed_labels: Vec<String> = Vec::new();
        let wrap_partial = |err: String, labels: &[String]| -> String {
            if labels.is_empty() {
                err
            } else {
                let btag = batch_id.map(|b| format!("; undo via batch b{b}")).unwrap_or_default();
                format!(
                    "[PARTIAL_COMMIT; uncertain] Partial commit ({} completed: {}{btag}): {err}",
                    labels.len(),
                    labels.join(", ")
                )
            }
        };

        for (idx, p) in planned.into_iter().enumerate() {
            match p {
                PlannedOp::Add { display, plan } => {
                    let pre_tmp = staged.0[idx].take();
                    if let Err(e) = store.commit_staged_write_locked(plan, pre_tmp, caller_id, batch_id, "apply_patch", |entry| {
                        pending_undo.record(entry);
                    }) {
                        return Err(wrap_partial(e, &committed_labels));
                    }
                    committed_labels.push(format!("A {display}"));
                    results.push(ApplyPatchFileResult { action: "added".into(), path: display, moved_to: None });
                }
                PlannedOp::Delete { display, abs, canon, key, prev_raw, identity } => {
                    if let Err(e) = verify_before_unlink(&abs, &prev_raw, identity) {
                        return Err(wrap_partial(e, &committed_labels));
                    }
                    if let Err(e) = fs::remove_file(&abs) {
                        return Err(wrap_partial(
                            format!("[WRITE_FAILED; uncertain] Delete failed for {display}: {e}"),
                            &committed_labels,
                        ));
                    }
                    pending_undo.record(UndoEntry {
                        id: store.allocate_undo_id(),
                        batch_id,
                        op: "apply_patch".into(),
                        abs_path: canon,
                        before: Some(prev_raw),
                        after: None,
                        after_identity: None,
                    });
                    store.invalidate_path(&abs);
                    store.remove_baseline(&key, caller_id);
                    committed_labels.push(format!("D {display}"));
                    results.push(ApplyPatchFileResult { action: "deleted".into(), path: display, moved_to: None });
                }
                PlannedOp::Update { display, plan } => {
                    let pre_tmp = staged.0[idx].take();
                    let out = match store.commit_staged_write_locked(plan, pre_tmp, caller_id, batch_id, "apply_patch", |entry| {
                        pending_undo.record(entry);
                    }) {
                        Ok(o) => o,
                        Err(e) => return Err(wrap_partial(e, &committed_labels)),
                    };
                    if out.changed {
                        committed_labels.push(format!("M {display}"));
                    }
                    results.push(ApplyPatchFileResult {
                        action: if out.changed { "updated" } else { "unchanged" }.into(),
                        path: display,
                        moved_to: None,
                    });
                }
                PlannedOp::Move {
                    display,
                    move_to_display,
                    src_abs,
                    src_canon,
                    src_key,
                    src_raw,
                    src_identity,
                    dest_plan,
                } => {
                    if let Err(e) = verify_before_unlink(&src_abs, &src_raw, src_identity) {
                        return Err(wrap_partial(e, &committed_labels));
                    }
                    if let Err(e) = store.commit_prepared_write_locked(dest_plan, caller_id, batch_id, "apply_patch", |entry| {
                        pending_undo.record(entry);
                    }) {
                        return Err(wrap_partial(e, &committed_labels));
                    }
                    let label_idx = committed_labels.len();
                    committed_labels.push(format!("A {move_to_display}"));
                    // Re-verify source immediately before unlinking so external modifications are never deleted!
                    if let Err(e) = verify_before_unlink(&src_abs, &src_raw, src_identity) {
                        return Err(wrap_partial(
                            format!("Source changed externally during move; preserved modified source {display}: {e}"),
                            &committed_labels,
                        ));
                    }
                    if let Err(e) = fs::remove_file(&src_abs) {
                        return Err(wrap_partial(
                            format!("[WRITE_FAILED; uncertain] Failed removing move source {display}: {e}"),
                            &committed_labels,
                        ));
                    }
                    pending_undo.record(UndoEntry {
                        id: store.allocate_undo_id(),
                        batch_id,
                        op: "apply_patch".into(),
                        abs_path: src_canon,
                        before: Some(src_raw),
                        after: None,
                        after_identity: file_identity_for_path(&src_abs),
                    });
                    store.invalidate_path(&src_abs);
                    store.remove_baseline(&src_key, caller_id);
                    committed_labels[label_idx] = format!("R {display} -> {move_to_display}");
                    results.push(ApplyPatchFileResult {
                        action: "moved".into(),
                        path: display,
                        moved_to: Some(move_to_display),
                    });
                }
            }
        }

        let summary = results
            .iter()
            .map(|r| format!("{}: {}", r.action, r.path))
            .collect::<Vec<_>>()
            .join(", ");
        Ok(ApplyPatchResult { files: results, batch_id, summary })
    })
}
