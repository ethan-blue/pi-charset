//! 4-mode exact editing (`edits`, `hashlines`, `patch`, `wholeFile`) and atomic-preflight
//! multi-file `apply_patch` (Codex `*** Begin Patch` / unified diff) preserving exact encoding, BOM, and EOL.

use crate::hashline::{line_hash, parse_anchor};
use crate::lock::{canonical_lock_key, with_path_locks};
use crate::store::{CharsetStore, WriteOutcome};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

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

fn normalize_lf(s: &str) -> String {
    s.replace("\r\n", "\n")
}

/// Apply exact search-and-replace edits cleanly against LF-normalized text (rejecting non-unique or missing matches).
pub fn plan_exact_edits(before: &str, edits: &[ExactEdit]) -> Result<String, String> {
    if edits.is_empty() {
        return Err("[INVALID_INPUT; not_applied] edits[] must be non-empty.".into());
    }
    let lf = normalize_lf(before);
    let mut ranges: Vec<(usize, usize, String)> = Vec::with_capacity(edits.len());

    for (idx, ed) in edits.iter().enumerate() {
        if ed.old_text.is_empty() {
            return Err(format!("[INVALID_INPUT; not_applied] edits[{idx}].oldText cannot be empty."));
        }
        let needle = normalize_lf(&ed.old_text);
        let repl = normalize_lf(&ed.new_text);
        let first = lf.find(&needle).ok_or_else(|| {
            format!("[NO_MATCH; not_applied] edits[{idx}].oldText not found in file.")
        })?;
        let step = needle.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        if lf[first + step..].contains(&needle) {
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
            cur.push_str(&repl);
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
        cur = next;
    }
    Ok(cur)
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
    with_path_locks(&[abs_path.to_path_buf()], || {
        let snap = store.read_snapshot(abs_path, caller_id)?;
        if let Some(exp) = expected_version {
            if snap.sha1 != exp {
                return Err(format!(
                    "[STALE_VERSION; not_applied] Refused to edit {}: expectedVersion={exp} does not match on-disk version ({}).",
                    abs_path.display(),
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
        store.write_file_locked(
            abs_path,
            &next_text,
            Some(&snap.sha1),
            caller_id,
            None,
            "edit",
        )
    })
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
    let mut lock_paths: Vec<PathBuf> = Vec::new();
    for op in &ops {
        match op {
            PatchFileOp::Add { path, .. } | PatchFileOp::Delete { path } => {
                lock_paths.push(cwd.join(path));
            }
            PatchFileOp::Update { path, move_to, .. } => {
                lock_paths.push(cwd.join(path));
                if let Some(m) = move_to {
                    lock_paths.push(cwd.join(m));
                }
            }
        }
    }

    // Normalize expectedVersions keys for reliable lookup
    let exp_map: HashMap<String, String> = expected_versions
        .map(|m| {
            m.iter()
                .map(|(k, v)| (canonical_lock_key(&cwd.join(k)), v.clone()))
                .collect()
        })
        .unwrap_or_default();

    with_path_locks(&lock_paths, || {
        // Phase 1: Pre-flight plan ALL ops in memory before mutating a single file on disk!
        enum PlannedOp {
            Add { display: String, abs: PathBuf, content: String, exp: Option<String> },
            Delete { display: String, abs: PathBuf, prev_raw: Vec<u8> },
            Update { display: String, abs: PathBuf, move_to: Option<(String, PathBuf)>, next_text: String, exp_sha1: String },
        }
        let mut planned = Vec::with_capacity(ops.len());
        for op in &ops {
            match op {
                PatchFileOp::Add { path, content } => {
                    let abs = cwd.join(path);
                    let exp = exp_map.get(&canonical_lock_key(&abs)).cloned();
                    if abs.exists() {
                        return Err(format!("[STALE_VERSION; not_applied] Cannot add existing file: {path}"));
                    }
                    if let Some(ref e) = exp {
                        if e != "absent" {
                            return Err(format!("[STALE_VERSION; not_applied] Expected {e} for new file {path}, found absent."));
                        }
                    }
                    planned.push(PlannedOp::Add { display: path.clone(), abs, content: content.clone(), exp });
                }
                PatchFileOp::Delete { path } => {
                    let abs = cwd.join(path);
                    let snap = store.read_snapshot(&abs, caller_id)?;
                    if let Some(exp) = exp_map.get(&canonical_lock_key(&abs)) {
                        if snap.sha1 != *exp {
                            return Err(format!("[STALE_VERSION; not_applied] Delete version mismatch for {path}."));
                        }
                    }
                    planned.push(PlannedOp::Delete { display: path.clone(), abs, prev_raw: (*snap.raw).clone() });
                }
                PatchFileOp::Update { path, move_to, hunks } => {
                    let abs = cwd.join(path);
                    let snap = store.read_snapshot(&abs, caller_id)?;
                    if let Some(exp) = exp_map.get(&canonical_lock_key(&abs)) {
                        if snap.sha1 != *exp {
                            return Err(format!("[STALE_VERSION; not_applied] Version mismatch for {path} (expected {exp}, actual {}).", snap.sha1));
                        }
                    }
                    let next_text = apply_hunks_to_text(&snap.text, hunks)?;
                    let mv = move_to.as_ref().map(|m| (m.clone(), cwd.join(m)));
                    planned.push(PlannedOp::Update {
                        display: path.clone(),
                        abs,
                        move_to: mv,
                        next_text,
                        exp_sha1: snap.sha1.clone(),
                    });
                }
            }
        }

        // Phase 2: Commit under one shared batch_id
        let batch_id = if planned.len() > 1 { Some(store.allocate_batch_id()) } else { None };
        let mut results = Vec::with_capacity(planned.len());
        for p in planned {
            match p {
                PlannedOp::Add { display, abs, content, exp } => {
                    store.write_file_locked(&abs, &content, exp.as_deref(), caller_id, batch_id, "apply_patch")?;
                    results.push(ApplyPatchFileResult { action: "added".into(), path: display, moved_to: None });
                }
                PlannedOp::Delete { display, abs, prev_raw } => {
                    fs::remove_file(&abs).map_err(|e| format!("[WRITE_FAILED; uncertain] Delete failed for {display}: {e}"))?;
                    store.push_undo(crate::store::UndoEntry {
                        id: 0,
                        batch_id,
                        op: "apply_patch".into(),
                        abs_path: abs.clone(),
                        before: Some(prev_raw),
                        after: None,
                    });
                    store.invalidate_path(&abs);
                    results.push(ApplyPatchFileResult { action: "deleted".into(), path: display, moved_to: None });
                }
                PlannedOp::Update { display, abs, move_to, next_text, exp_sha1 } => {
                    if let Some((mv_display, dest)) = move_to {
                        store.write_file_locked(&dest, &next_text, None, caller_id, batch_id, "apply_patch")?;
                        let _ = fs::remove_file(&abs);
                        store.invalidate_path(&abs);
                        results.push(ApplyPatchFileResult { action: "moved".into(), path: display, moved_to: Some(mv_display) });
                    } else {
                        let out = store.write_file_locked(&abs, &next_text, Some(&exp_sha1), caller_id, batch_id, "apply_patch")?;
                        results.push(ApplyPatchFileResult {
                            action: if out.changed { "updated" } else { "unchanged" }.into(),
                            path: display,
                            moved_to: None,
                        });
                    }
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
