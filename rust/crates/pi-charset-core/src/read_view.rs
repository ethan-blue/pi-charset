//! Bounded line-window views, multi-range slicing, strictly-budgeted outlines,
//! and embedded-C-aware symbol extraction (with `#if/#ifdef` preprocessor context).

use crate::hashline::line_hash;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const DEFAULT_MAX_VIEW_BYTES: usize = 48 * 1024;
const NOTICE_RESERVE_BYTES: usize = 192;
const MAX_OUTLINE_ITEMS: usize = 250;
const MAX_OUTLINE_LINE_LEN: usize = 140;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewResult {
    pub text: String,
    pub total_lines: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymbolEntry {
    pub name: String,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
    pub hash: String,
    pub guards: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymbolViewResult {
    pub text: String,
    pub found: bool,
    pub candidates: Vec<SymbolEntry>,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    pub truncated: bool,
}

fn strip_leading_bom(text: &str) -> &str {
    text.strip_prefix('\u{FEFF}').unwrap_or(text)
}

fn split_lines_preserve_count(clean: &str) -> Vec<&str> {
    if clean.is_empty() {
        return Vec::new();
    }
    let mut lines: Vec<&str> = clean.split('\n').collect();
    if clean.ends_with('\n') && lines.last() == Some(&"") {
        lines.pop();
    }
    for l in &mut lines {
        if let Some(stripped) = l.strip_suffix('\r') {
            *l = stripped;
        }
    }
    lines
}

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Bounded 1-based line window reader enforcing a strict UTF-8 byte ceiling on every line.
pub fn slice_lines_bounded(
    text: &str,
    offset: usize,
    limit: usize,
    hashlines: bool,
    max_bytes: usize,
) -> ViewResult {
    let clean = strip_leading_bom(text);
    let lines = split_lines_preserve_count(clean);
    let total_lines = lines.len();
    if total_lines == 0 {
        return ViewResult {
            text: String::new(),
            total_lines: 0,
            truncated: false,
        };
    }

    let start_line = offset.max(1);
    if start_line > total_lines {
        return ViewResult {
            text: format!("[Offset {start_line} exceeds file length ({total_lines} lines)]"),
            total_lines,
            truncated: false,
        };
    }

    let max_lines = limit.max(1);
    let budget = max_bytes.saturating_sub(NOTICE_RESERVE_BYTES).max(256);
    let mut out = String::with_capacity(budget.min(64 * 1024));
    let mut emitted = 0usize;
    let mut truncated = false;

    let end_idx = (start_line - 1 + max_lines).min(total_lines);
    for idx in (start_line - 1)..end_idx {
        let ln = idx + 1;
        let body = lines[idx];
        let formatted = if hashlines {
            format!("{ln}:{}|{body}", line_hash(body))
        } else {
            body.to_string()
        };
        let extra = formatted.len() + if emitted > 0 { 1 } else { 0 };
        if out.len() + extra > budget {
            if emitted == 0 {
                let prefix = truncate_utf8_prefix(&formatted, budget.saturating_sub(4));
                out.push_str(prefix);
                out.push('…');
                emitted = 1;
            }
            truncated = true;
            break;
        }
        if emitted > 0 {
            out.push('\n');
        }
        out.push_str(&formatted);
        emitted += 1;
    }

    let last_shown = start_line - 1 + emitted;
    if last_shown < total_lines {
        truncated = true;
        out.push_str(&format!(
            "\n\n[Showing lines {start_line}-{last_shown} of {total_lines}. Use offset={} or ranges=[[a,b],...] to continue.]",
            last_shown + 1
        ));
    }

    ViewResult {
        text: out,
        total_lines,
        truncated,
    }
}

/// Multi-range 1-based inclusive slicer, strictly bounded by `max_bytes`.
pub fn format_line_ranges(
    text: &str,
    ranges: &[(usize, usize)],
    hashlines: bool,
    max_bytes: usize,
) -> Result<ViewResult, String> {
    if ranges.is_empty() {
        return Err("ranges must be a non-empty array of [startLine, endLine] pairs.".into());
    }
    let clean = strip_leading_bom(text);
    let lines = split_lines_preserve_count(clean);
    let total_lines = lines.len();

    let mut parsed: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (i, &(s, e)) in ranges.iter().enumerate() {
        if s < 1 || e < s {
            return Err(format!("ranges[{i}] [{s}, {e}] is invalid (require 1 <= start <= end)."));
        }
        if total_lines == 0 || s > total_lines {
            continue;
        }
        parsed.push((s, e.min(total_lines)));
    }
    parsed.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(parsed.len());
    for (s, e) in parsed {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 + 1 {
                if e > last.1 {
                    last.1 = e;
                }
                continue;
            }
        }
        merged.push((s, e));
    }

    let budget = max_bytes.saturating_sub(NOTICE_RESERVE_BYTES).max(256);
    let mut out = String::new();
    let mut truncated = false;

    'outer: for (ri, &(s, e)) in merged.iter().enumerate() {
        if ri > 0 {
            let sep = "\n---";
            if out.len() + sep.len() > budget {
                truncated = true;
                break;
            }
            out.push_str(sep);
        }
        let header = format!("[L{s}..L{e} / {total_lines}]");
        if !out.is_empty() {
            out.push('\n');
        }
        if out.len() + header.len() > budget {
            truncated = true;
            break;
        }
        out.push_str(&header);

        for ln in s..=e {
            let body = lines[ln - 1];
            let row = if hashlines {
                format!("{ln}:{}|{body}", line_hash(body))
            } else {
                body.to_string()
            };
            if out.len() + 1 + row.len() > budget {
                truncated = true;
                break 'outer;
            }
            out.push('\n');
            out.push_str(&row);
        }
    }

    if truncated {
        out.push_str("\n[truncated to view budget; request narrower ranges]");
    }
    Ok(ViewResult {
        text: out,
        total_lines,
        truncated,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LangFamily {
    C,
    Js,
    Py,
    Rust,
    Go,
    Java,
    Md,
    Other,
}

fn detect_lang(file_path: &Path) -> LangFamily {
    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "ino" => LangFamily::C,
        "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts" => LangFamily::Js,
        "py" | "pyi" => LangFamily::Py,
        "rs" => LangFamily::Rust,
        "go" => LangFamily::Go,
        "java" | "kt" | "cs" => LangFamily::Java,
        "md" | "mdx" => LangFamily::Md,
        _ => LangFamily::Other,
    }
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn extract_c_symbol_name(trimmed: &str) -> Option<String> {
    if let Some(rest) = trimmed.strip_prefix("#define") {
        let rest = rest.trim_start();
        let name: String = rest
            .bytes()
            .take_while(|&b| is_ident_char(b))
            .map(|b| b as char)
            .collect();
        return if name.is_empty() { None } else { Some(name) };
    }
    // struct / enum / union / typedef
    for kw in ["struct ", "enum ", "union "] {
        if let Some(pos) = trimmed.find(kw) {
            let after = trimmed[pos + kw.len()..].trim_start();
            let name: String = after
                .bytes()
                .take_while(|&b| is_ident_char(b))
                .map(|b| b as char)
                .collect();
            if !name.is_empty() && name != "{" {
                return Some(name);
            }
        }
    }
    // Function definition/declaration: identifier immediately before '('
    if let Some(paren) = trimmed.find('(') {
        let before = trimmed[..paren].trim_end();
        let rev: String = before
            .bytes()
            .rev()
            .take_while(|&b| is_ident_char(b))
            .map(|b| b as char)
            .collect();
        let name: String = rev.chars().rev().collect();
        if !name.is_empty()
            && !matches!(
                name.as_str(),
                "if" | "for" | "while" | "switch" | "catch" | "return" | "sizeof" | "else" | "do"
            )
        {
            return Some(name);
        }
    }
    None
}

fn extract_generic_symbol_name(trimmed: &str, lang: LangFamily) -> Option<String> {
    match lang {
        LangFamily::C => extract_c_symbol_name(trimmed),
        LangFamily::Rust => {
            for kw in ["fn ", "struct ", "enum ", "trait ", "type ", "mod ", "const "] {
                if let Some(pos) = trimmed.find(kw) {
                    let after = trimmed[pos + kw.len()..].trim_start();
                    let name: String = after
                        .bytes()
                        .take_while(|&b| is_ident_char(b))
                        .map(|b| b as char)
                        .collect();
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
            None
        }
        LangFamily::Py => {
            for kw in ["def ", "class ", "async def "] {
                if let Some(rest) = trimmed.strip_prefix(kw) {
                    let name: String = rest
                        .trim_start()
                        .bytes()
                        .take_while(|&b| is_ident_char(b))
                        .map(|b| b as char)
                        .collect();
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
            None
        }
        LangFamily::Js | LangFamily::Go | LangFamily::Java | LangFamily::Other => {
            for kw in ["function ", "class ", "interface ", "type ", "func ", "const ", "let "] {
                if let Some(pos) = trimmed.find(kw) {
                    let after = trimmed[pos + kw.len()..].trim_start();
                    let name: String = after
                        .bytes()
                        .take_while(|&b| is_ident_char(b))
                        .map(|b| b as char)
                        .collect();
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
            extract_c_symbol_name(trimmed)
        }
        LangFamily::Md => {
            if trimmed.starts_with('#') {
                Some(trimmed.trim_start_matches('#').trim().to_string())
            } else {
                None
            }
        }
    }
}

/// Fast comment/string/brace-aware structural symbol extractor shared by `outline`, `read_symbol`, and the hot Symbol Index.
pub fn extract_all_symbols(text: &str, file_path: &Path) -> (usize, Vec<SymbolEntry>) {
    let clean = strip_leading_bom(text);
    let lines = split_lines_preserve_count(clean);
    let total_lines = lines.len();
    if total_lines == 0 {
        return (0, Vec::new());
    }

    let lang = detect_lang(file_path);
    let c_like = matches!(
        lang,
        LangFamily::C | LangFamily::Js | LangFamily::Rust | LangFamily::Go | LangFamily::Java
    );

    let mut symbols: Vec<SymbolEntry> = Vec::new();
    let mut guard_stack: Vec<String> = Vec::new();
    let mut open_braces: Vec<(usize, i32, bool)> = Vec::new(); // (sym_idx, target_depth, opened)
    let mut brace_depth: i32 = 0;
    let mut in_block_comment = false;

    for (idx, &body) in lines.iter().enumerate() {
        let ln = idx + 1;
        let trimmed = body.trim_start();

        if lang == LangFamily::C && !in_block_comment && trimmed.starts_with('#') {
            let after_hash = trimmed[1..].trim_start();
            if after_hash.starts_with("if") {
                let g = format!("L{ln}: {}", truncate_utf8_prefix(trimmed, 120));
                guard_stack.push(g);
            } else if after_hash.starts_with("elif") || after_hash.starts_with("else") {
                let g = format!("L{ln}: {}", truncate_utf8_prefix(trimmed, 120));
                if let Some(top) = guard_stack.last_mut() {
                    *top = g;
                }
            } else if after_hash.starts_with("endif") {
                guard_stack.pop();
            }
        }

        let brace_before = brace_depth;
        let started_in_comment = in_block_comment;
        let mut has_code = false;

        if c_like {
            let bytes = body.as_bytes();
            let mut i = 0;
            let mut in_str: u8 = 0;
            while i < bytes.len() {
                if in_block_comment {
                    if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        in_block_comment = false;
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                if in_str != 0 {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == in_str {
                        in_str = 0;
                    }
                    i += 1;
                    continue;
                }
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
                    break;
                }
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    in_block_comment = true;
                    i += 2;
                    continue;
                }
                let b = bytes[i];
                if b == b'"' || b == b'\'' {
                    in_str = b;
                    has_code = true;
                } else if b == b'{' {
                    brace_depth += 1;
                    has_code = true;
                } else if b == b'}' {
                    brace_depth -= 1;
                    has_code = true;
                } else if !b.is_ascii_whitespace() {
                    has_code = true;
                }
                i += 1;
            }

            // Close open brace-delimited symbols
            let mut k = open_braces.len();
            while k > 0 {
                k -= 1;
                let (sym_idx, target_depth, opened) = open_braces[k];
                if !opened && brace_depth > target_depth {
                    open_braces[k].2 = true;
                } else if !opened && brace_depth == target_depth && trimmed.contains(';') {
                    open_braces.remove(k);
                    continue;
                }
                if open_braces[k].2 && brace_depth <= target_depth {
                    if ln > symbols[sym_idx].start_line {
                        symbols[sym_idx].end_line = ln;
                    }
                    open_braces.remove(k);
                }
            }

            if started_in_comment || !has_code {
                continue;
            }
        }

        if trimmed.is_empty() || body.len() > 400 {
            continue;
        }

        let is_decl = match lang {
            LangFamily::C => {
                if trimmed.starts_with("#define ") {
                    true
                } else if brace_before == 0 && !trimmed.starts_with('#') {
                    let has_paren = trimmed.contains('(');
                    let looks_type = trimmed.starts_with("typedef ")
                        || trimmed.starts_with("struct ")
                        || trimmed.starts_with("enum ")
                        || trimmed.starts_with("union ");
                    let is_ctrl = trimmed.starts_with("if")
                        || trimmed.starts_with("for")
                        || trimmed.starts_with("while")
                        || trimmed.starts_with("switch")
                        || trimmed.starts_with("return")
                        || trimmed.starts_with("else");
                    let ends_stmt_call = trimmed.ends_with(';') && !trimmed.contains(' ') && !looks_type;
                    !is_ctrl && !ends_stmt_call && (has_paren || looks_type)
                } else {
                    false
                }
            }
            LangFamily::Rust => {
                brace_before <= 1
                    && (trimmed.contains("fn ")
                        || trimmed.contains("struct ")
                        || trimmed.contains("enum ")
                        || trimmed.contains("trait ")
                        || trimmed.starts_with("impl ")
                        || trimmed.starts_with("pub impl "))
            }
            LangFamily::Py => {
                trimmed.starts_with("def ")
                    || trimmed.starts_with("async def ")
                    || trimmed.starts_with("class ")
            }
            LangFamily::Js => {
                brace_before <= 1
                    && (trimmed.contains("function ")
                        || trimmed.contains("class ")
                        || trimmed.contains("interface ")
                        || trimmed.starts_with("export "))
            }
            LangFamily::Go => trimmed.starts_with("func ") || trimmed.starts_with("type "),
            LangFamily::Java => {
                brace_before <= 1
                    && (trimmed.contains("class ")
                        || trimmed.contains("interface ")
                        || (trimmed.contains('(') && !trimmed.starts_with("if") && !trimmed.starts_with("for")))
            }
            LangFamily::Md => trimmed.starts_with('#'),
            LangFamily::Other => {
                trimmed.starts_with("function ")
                    || trimmed.starts_with("def ")
                    || trimmed.starts_with("fn ")
                    || trimmed.starts_with("class ")
                    || trimmed.starts_with('#')
            }
        };

        if !is_decl {
            continue;
        }

        let Some(name) = extract_generic_symbol_name(trimmed, lang) else {
            continue;
        };

        let display = if body.len() > MAX_OUTLINE_LINE_LEN {
            format!("{}…", truncate_utf8_prefix(body, MAX_OUTLINE_LINE_LEN - 3))
        } else {
            body.to_string()
        };

        let sym_idx = symbols.len();
        symbols.push(SymbolEntry {
            name,
            start_line: ln,
            end_line: ln,
            signature: display,
            hash: line_hash(body),
            guards: guard_stack.clone(),
        });

        if c_like && !trimmed.starts_with('#') {
            let opened = brace_depth > brace_before;
            let single_line = !opened && body.contains('{') && body.contains('}');
            if !single_line {
                open_braces.push((sym_idx, brace_before, opened));
            }
        }
    }

    (total_lines, symbols)
}

/// Strictly-budgeted structural outline (never overflows `max_bytes`, sets `truncated` accurately).
pub fn build_file_outline(
    text: &str,
    file_path: &Path,
    offset: Option<usize>,
    limit: Option<usize>,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> ViewResult {
    let (total_lines, symbols) = extract_all_symbols(text, file_path);
    build_file_outline_from_symbols(text, total_lines, &symbols, offset, limit, encoding_label, max_bytes)
}

/// Zero-reparse outline builder reusing a version-validated cached symbol list.
pub fn build_file_outline_from_symbols(
    text: &str,
    total_lines: usize,
    symbols: &[SymbolEntry],
    offset: Option<usize>,
    limit: Option<usize>,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> ViewResult {
    if total_lines == 0 {
        return ViewResult {
            text: "[outline: 0 lines (empty file)]".into(),
            total_lines: 0,
            truncated: false,
        };
    }

    let enc_tag = encoding_label
        .filter(|s| !s.is_empty())
        .map(|s| format!(" · {s}"))
        .unwrap_or_default();
    let min_line = offset.unwrap_or(1).max(1);
    let max_items = limit.unwrap_or(MAX_OUTLINE_ITEMS).clamp(1, MAX_OUTLINE_ITEMS);
    let budget = max_bytes.max(256);

    let visible: Vec<&SymbolEntry> = symbols.iter().filter(|s| s.start_line >= min_line).collect();
    if visible.is_empty() {
        if min_line > 1 && !symbols.is_empty() {
            return ViewResult {
                text: format!(
                    "[outline: no symbols from L{min_line}..{total_lines} ({} total symbols{enc_tag})]",
                    symbols.len()
                ),
                total_lines,
                truncated: false,
            };
        }
        return slice_lines_bounded(text, 1, 10, true, budget);
    }

    let range_tag = if min_line > 1 { format!(" from L{min_line}") } else { String::new() };
    let header = format!(
        "[outline: {total_lines} lines, {} symbols{range_tag}{enc_tag}; use read(ranges) or edit(hashlines)]",
        symbols.len()
    );
    let body_budget = budget
        .saturating_sub(header.len())
        .saturating_sub(NOTICE_RESERVE_BYTES)
        .max(128);

    let mut rows: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut budget_clipped = false;
    let take_limit = visible.len().min(max_items);

    for sym in &visible[..take_limit] {
        let range_suffix = if sym.end_line > sym.start_line {
            format!("  [..{}]", sym.end_line)
        } else {
            String::new()
        };
        let row = format!("{}:{}|{}{range_suffix}", sym.start_line, sym.hash, sym.signature);
        let row_bytes = row.len() + 1;
        if !rows.is_empty() && used + row_bytes > body_budget {
            budget_clipped = true;
            break;
        }
        if rows.is_empty() && row_bytes > body_budget {
            rows.push(format!("{}…", truncate_utf8_prefix(&row, body_budget.saturating_sub(4))));
            budget_clipped = true;
            break;
        }
        used += row_bytes;
        rows.push(row);
    }

    let emitted = rows.len();
    let omitted = visible.len().saturating_sub(emitted);
    let truncated = omitted > 0 || budget_clipped;
    let extra = if omitted > 0 {
        let next_offset = visible[emitted.saturating_sub(1)].start_line + 1;
        format!("\n... ({omitted} more symbols omitted; pass offset={next_offset})")
    } else {
        String::new()
    };

    ViewResult {
        text: format!("{header}\n{}{extra}", rows.join("\n")),
        total_lines,
        truncated,
    }
}

/// Extract exact symbol body + enclosing `#if/#ifdef` guards; returns ALL candidates on multi-branch definitions.
pub fn extract_symbol_view(
    text: &str,
    file_path: &Path,
    symbol_name: &str,
    hashlines: bool,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> SymbolViewResult {
    let (_, all) = extract_all_symbols(text, file_path);
    extract_symbol_view_from_symbols(text, &all, symbol_name, hashlines, encoding_label, max_bytes)
}

/// Zero-reparse symbol extractor reusing a version-validated cached symbol list.
pub fn extract_symbol_view_from_symbols(
    text: &str,
    all_symbols: &[SymbolEntry],
    symbol_name: &str,
    hashlines: bool,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> SymbolViewResult {
    let candidates: Vec<SymbolEntry> = all_symbols
        .iter()
        .filter(|s| s.name == symbol_name)
        .cloned()
        .collect();
    let enc_tag = encoding_label
        .filter(|s| !s.is_empty())
        .map(|s| format!(" · {s}"))
        .unwrap_or_default();

    if candidates.is_empty() {
        return SymbolViewResult {
            text: format!(
                "[symbol: \"{symbol_name}\" not found{enc_tag}. Use outline=true or charset_grep to locate it.]"
            ),
            found: false,
            candidates: Vec::new(),
            start_line: None,
            end_line: None,
            truncated: false,
        };
    }

    if candidates.len() > 1 {
        let header = format!(
            "[symbol: \"{symbol_name}\" has {} candidates{enc_tag}; pass ranges=[[start,end]] to read a specific branch]",
            candidates.len()
        );
        let budget = max_bytes
            .saturating_sub(header.len())
            .saturating_sub(NOTICE_RESERVE_BYTES)
            .max(128);
        let mut rows = Vec::new();
        let mut used = 0usize;
        let mut truncated = false;
        for c in &candidates {
            let guard_str = if c.guards.is_empty() {
                String::new()
            } else {
                format!("  [guards: {}]", c.guards.join(" > "))
            };
            let row = format!("L{}..L{}: {}{guard_str}", c.start_line, c.end_line, c.signature.trim());
            if !rows.is_empty() && used + row.len() + 1 > budget {
                truncated = true;
                break;
            }
            used += row.len() + 1;
            rows.push(row);
        }
        let extra = if truncated {
            format!("\n... ({} more candidates omitted)", candidates.len() - rows.len())
        } else {
            String::new()
        };
        return SymbolViewResult {
            text: format!("{header}\n{}{extra}", rows.join("\n")),
            found: true,
            candidates,
            start_line: None,
            end_line: None,
            truncated,
        };
    }

    let c = &candidates[0];
    let guard_prefix = if c.guards.is_empty() {
        String::new()
    } else {
        format!("[guards: {}]\n", c.guards.join(" > "))
    };
    let header = format!("[symbol: {symbol_name} L{}..L{}{enc_tag}]\n{guard_prefix}", c.start_line, c.end_line);
    let range_budget = max_bytes.saturating_sub(header.len()).max(256);
    let sliced = format_line_ranges(text, &[(c.start_line, c.end_line)], hashlines, range_budget)
        .unwrap_or(ViewResult {
            text: String::new(),
            total_lines: 0,
            truncated: false,
        });
    SymbolViewResult {
        text: format!("{header}{}", sliced.text),
        found: true,
        start_line: Some(c.start_line),
        end_line: Some(c.end_line),
        truncated: sliced.truncated,
        candidates,
    }
}
