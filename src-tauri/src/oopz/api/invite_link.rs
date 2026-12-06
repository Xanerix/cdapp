use std::collections::HashSet;

use serde_json::{Value, json};

use super::invite::valid_invite_code;

const MAX_SCAN_URL: usize = 2048;
const MAX_QUOTE_DEPTH: usize = 6;
const ESCAPABLE: &str = "\\`*_~()[]>-#+.!|{}<";

fn is_js_space(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn starts_with_scheme(s: &str) -> bool {
    starts_with_ignore_ascii_case(s, "https://")
        || starts_with_ignore_ascii_case(s, "http://")
        || starts_with_ignore_ascii_case(s, "oopz://")
}

fn is_oopz_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("oopz.cn")
        || host.eq_ignore_ascii_case("www.oopz.cn")
        || host.eq_ignore_ascii_case("oopz.vip")
        || host.eq_ignore_ascii_case("www.oopz.vip")
}

fn parse_kind_and_code(path: &str) -> Option<(&str, &'static str)> {
    let trimmed = path.strip_suffix('/').unwrap_or(path);
    let (kind_raw, code) = trimmed.split_once('/')?;
    if code.contains('/') || valid_invite_code(code).is_err() {
        return None;
    }
    let kind = if kind_raw.eq_ignore_ascii_case("i") {
        "i"
    } else if kind_raw.eq_ignore_ascii_case("s") {
        "s"
    } else if kind_raw.eq_ignore_ascii_case("t") {
        "t"
    } else {
        return None;
    };
    Some((code, kind))
}

pub(crate) fn parse_oopz_invite_url(raw: &str) -> Option<(&str, &'static str)> {
    let trimmed = raw.trim_matches(is_js_space);
    if trimmed.is_empty()
        || trimmed.encode_utf16().count() > MAX_SCAN_URL
        || trimmed.chars().any(is_js_space)
    {
        return None;
    }
    let without_frag = trimmed.split('#').next()?;
    let base = without_frag.split('?').next()?;
    if let Some(rest) = starts_with_ignore_ascii_case(base, "https://")
        .then(|| &base[8..])
        .or_else(|| starts_with_ignore_ascii_case(base, "http://").then(|| &base[7..]))
    {
        let (host, path) = rest.split_once('/')?;
        if host.contains('@') || host.contains(':') || !is_oopz_host(host) {
            return None;
        }
        return parse_kind_and_code(path);
    }
    if starts_with_ignore_ascii_case(base, "oopz://") {
        let rest = &base[7..];
        let (first, after_first) = rest.split_once('/')?;
        if first.contains('@') || first.contains(':') {
            return None;
        }
        if is_oopz_host(first) {
            return parse_kind_and_code(after_first);
        }
        return parse_kind_and_code(rest);
    }
    None
}

pub(crate) fn is_single_oopz_invite_text(text: &str) -> bool {
    let trimmed = text.trim_matches(is_js_space);
    !trimmed.is_empty() && parse_oopz_invite_url(trimmed).is_some()
}

fn is_url_stop_char(ch: char) -> bool {
    !ch.is_ascii()
        || ch.is_ascii_control()
        || ch == ' '
        || matches!(ch, '\\' | '<' | '>' | '"' | '\'' | '`' | '[' | ']')
}

fn is_kmd_tag_head(s: &str) -> bool {
    [
        "(font)", "(met)", "(rol)", "(chn)", "(emj)", "(ins)", "(spl)", "(link)",
    ]
    .iter()
    .any(|tag| s.starts_with(tag))
}

fn scan_bare_url(tail: &str) -> (&str, usize, usize) {
    let mut open_stack: Vec<usize> = Vec::new();
    let mut utf16_len = 0usize;
    let mut j = tail.len();
    for (rel, ch) in tail.char_indices() {
        if utf16_len >= MAX_SCAN_URL || is_url_stop_char(ch) {
            j = rel;
            break;
        }
        if ch == '(' {
            if open_stack.is_empty() && is_kmd_tag_head(&tail[rel..]) {
                j = rel;
                break;
            }
            open_stack.push(rel);
        } else if ch == ')' {
            if open_stack.is_empty() {
                j = rel;
                break;
            }
            open_stack.pop();
        }
        utf16_len += ch.len_utf16();
    }
    if let Some(&first_open) = open_stack.first() {
        j = first_open;
    }
    let scanned = j;
    let raw = tail[..j].trim_end_matches(['.', ',', ';', ':', '!', '?', '*', '~']);
    (raw, raw.len(), scanned)
}

fn unescape_md_url(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(next_ch) = chars.next() {
                if ESCAPABLE.contains(next_ch) && next_ch != '\n' && next_ch != '\r' {
                    out.push(next_ch);
                } else {
                    out.push('\\');
                    out.push(next_ch);
                }
            } else {
                out.push('\\');
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn find_matching_paren(s: &str, open_after_idx: usize, mid_idx: usize) -> Option<usize> {
    let mut depth = 1usize;
    let mut u16_dist = s[mid_idx..open_after_idx].encode_utf16().count();
    let mut iter = s[open_after_idx..].char_indices();
    while let Some((rel, ch)) = iter.next() {
        if ch == '\\' {
            let (_, next_ch) = iter.next()?;
            if next_ch == '\n' {
                return None;
            }
            u16_dist += 1 + next_ch.len_utf16();
            continue;
        }
        if ch == '\n' {
            return None;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
            if depth == 0 {
                return (u16_dist <= 4000).then_some(open_after_idx + rel);
            }
        }
        u16_dist += ch.len_utf16();
    }
    None
}

fn try_read_markdown_link(tail: &str) -> Option<(String, usize)> {
    if !tail.starts_with('[') {
        return None;
    }
    let mut mid_byte = None;
    let mut u16_pos = 1usize;
    let mut iter = tail[1..].char_indices();
    while let Some((rel, ch)) = iter.next() {
        if u16_pos >= 2001 {
            break;
        }
        if ch == '\\' {
            let (_, next_ch) = iter.next()?;
            if next_ch == '\n' {
                return None;
            }
            u16_pos += 1 + next_ch.len_utf16();
            continue;
        }
        if ch == '\n' || ch == '[' {
            return None;
        }
        if ch == ']' {
            let abs = 1 + rel;
            if tail.as_bytes().get(abs + 1) == Some(&b'(') {
                if u16_pos <= 2000 {
                    mid_byte = Some(abs);
                }
                break;
            }
            return None;
        }
        u16_pos += ch.len_utf16();
    }
    let mid = mid_byte?;
    let close = find_matching_paren(tail, mid + 2, mid)?;
    let raw_unescaped = unescape_md_url(&tail[mid + 2..close]);
    let url = raw_unescaped.trim_matches(is_js_space);
    if url.is_empty() || url.chars().any(is_js_space) {
        return None;
    }
    Some((url.to_owned(), close + 1))
}

fn has_odd_leading_slashes(s: &str, idx: usize) -> bool {
    let slashes = s[..idx].chars().rev().take_while(|&c| c == '\\').count();
    slashes % 2 == 1
}

fn push_candidate(candidate: &str, seen: &mut HashSet<String>, out: &mut Option<&mut Vec<Value>>) {
    if let Some((code, kind)) = parse_oopz_invite_url(candidate)
        && seen.insert(code.to_owned())
        && let Some(list) = out.as_deref_mut()
    {
        list.push(json!({ "code": code, "type": kind }));
    }
}

fn scan_segment(s: &str, seen: &mut HashSet<String>, out: &mut Option<&mut Vec<Value>>) {
    let mut i = 0usize;
    while i < s.len() {
        let tail = &s[i..];
        let Some(ch) = tail.chars().next() else {
            break;
        };
        if ch == '\\'
            && let Some(next_ch) = tail[1..].chars().next()
        {
            if ESCAPABLE.contains(next_ch) {
                i += 1 + next_ch.len_utf8();
                continue;
            }
            if starts_with_scheme(&tail[1..]) {
                let (_, end_rel, _) = scan_bare_url(&tail[1..]);
                i += 1 + end_rel.max(next_ch.len_utf8());
                continue;
            }
        }
        if ch == '`'
            && let Some(after_tick) = tail.strip_prefix('`')
            && let Some(rel_close) = after_tick.find('`')
            && rel_close > 0
            && !after_tick[..rel_close].contains('\n')
        {
            i += 1 + rel_close + 1;
            continue;
        }
        if ch == '('
            && let Some(after_open) = tail.strip_prefix("(link)")
            && let Some(rel_close) = after_open.find("(link)")
        {
            let inner = &after_open[..rel_close];
            if !inner.is_empty() && !inner.contains('\n') {
                push_candidate(inner, seen, out);
                i += 6 + rel_close + 6;
                continue;
            }
        }
        if ch == '['
            && let Some((url, end_rel)) = try_read_markdown_link(tail)
        {
            push_candidate(&url, seen, out);
            i += end_rel;
            continue;
        }
        let prev = s[..i].chars().next_back();
        let boundary_ok = prev.is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_' && c != '/');
        if boundary_ok && starts_with_scheme(tail) && !has_odd_leading_slashes(s, i) {
            let (raw, end_rel, scanned_rel) = scan_bare_url(tail);
            push_candidate(raw, seen, out);
            i += if scanned_rel > 0 {
                end_rel.max(ch.len_utf8())
            } else {
                ch.len_utf8()
            };
            continue;
        }
        i += ch.len_utf8();
    }
}

fn is_closing_fence(line: &str) -> bool {
    line.trim_matches(is_js_space) == "```"
}

fn is_hr_line(line: &str) -> bool {
    let trimmed = line.trim_matches(is_js_space);
    trimmed.len() >= 3 && trimmed.bytes().all(|b| b == b'-')
}

fn strip_quote_prefix(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('>')?;
    if let Some(first) = rest.chars().next()
        && is_js_space(first)
    {
        return Some(&rest[first.len_utf8()..]);
    }
    Some(rest)
}

fn flush_plain(
    plain_buf: &mut Vec<&str>,
    seen: &mut HashSet<String>,
    out: &mut Option<&mut Vec<Value>>,
) {
    if plain_buf.is_empty() {
        return;
    }
    let joined = plain_buf.join("\n");
    plain_buf.clear();
    scan_segment(&joined, seen, out);
}

fn scan_lines(
    lines: &[&str],
    depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Option<&mut Vec<Value>>,
) {
    let fences: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter_map(|(idx, l)| is_closing_fence(l).then_some(idx))
        .collect();
    let mut fi = 0usize;
    let mut plain_buf: Vec<&str> = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i];
        let trimmed_start = line.trim_start_matches(is_js_space);
        if let Some(after) = trimmed_start.strip_prefix("```") {
            if after.encode_utf16().count() > 3 && after.ends_with("```") {
                flush_plain(&mut plain_buf, seen, out);
                i += 1;
                continue;
            }
            while fi < fences.len() && fences[fi] <= i {
                fi += 1;
            }
            if let Some(&close) = fences.get(fi)
                && close > i
            {
                flush_plain(&mut plain_buf, seen, out);
                i = close + 1;
                continue;
            }
        }
        if depth < MAX_QUOTE_DEPTH && line.starts_with('>') {
            flush_plain(&mut plain_buf, seen, out);
            let mut stripped: Vec<&str> = Vec::new();
            while i < lines.len() && !lines[i].trim_matches(is_js_space).is_empty() {
                let raw_line = lines[i];
                stripped.push(strip_quote_prefix(raw_line).unwrap_or(raw_line));
                i += 1;
            }
            scan_lines(&stripped, depth + 1, seen, out);
            continue;
        }
        if is_hr_line(line) {
            flush_plain(&mut plain_buf, seen, out);
            i += 1;
            continue;
        }
        plain_buf.push(line);
        i += 1;
    }
    flush_plain(&mut plain_buf, seen, out);
}

fn normalize_newlines(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut chars = src.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out
}

fn scan_oopz_content(content: &str, seen: &mut HashSet<String>, mut out: Option<&mut Vec<Value>>) {
    if !content.contains("://") {
        return;
    }
    if content.contains('\r') {
        let normalized = normalize_newlines(content);
        let lines: Vec<&str> = normalized.split('\n').collect();
        scan_lines(&lines, 0, seen, &mut out);
    } else {
        let lines: Vec<&str> = content.split('\n').collect();
        scan_lines(&lines, 0, seen, &mut out);
    }
}

pub(super) fn extract_oopz_code_list(content: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    scan_oopz_content(content, &mut seen, Some(&mut out));
    out
}

pub(crate) fn extract_oopz_invite_codes(content: &str) -> HashSet<String> {
    let mut seen = HashSet::new();
    scan_oopz_content(content, &mut seen, None);
    seen
}
