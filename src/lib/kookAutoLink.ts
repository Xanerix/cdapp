import { ESCAPABLE, FONT_THEMES, type FontTheme } from "./kmarkdownTypes";

export const MAX_SCAN_URL = 2048;
const MAX_QUOTE_DEPTH = 6;

const URL_STOP_RE = /[^\x21-\x7e]|[\\<>"'`[\]]/;
const KMD_TAG_HEAD_RE = /^\((?:font|met|rol|chn|emj|ins|spl|link)\)/;

export function validHttpHref(raw: string): boolean {
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function unescapeMdUrl(raw: string): string {
  return raw.replace(/\\(.)/g, (m, c: string) => (ESCAPABLE.includes(c) ? c : m));
}

export function scanBareUrl(
  s: string,
  start: number,
  maxLen = MAX_SCAN_URL,
): { raw: string; end: number; scanned: number } {
  const openStack: number[] = [];
  let j = start;
  while (j < s.length && j - start < maxLen && !URL_STOP_RE.test(s[j]!)) {
    const c = s[j]!;
    if (c === "(") {
      if (openStack.length === 0 && KMD_TAG_HEAD_RE.test(s.slice(j, j + 6))) break;
      openStack.push(j);
    } else if (c === ")") {
      if (openStack.length === 0) break;
      openStack.pop();
    }
    j++;
  }
  if (openStack.length > 0) {
    j = openStack[0]!;
  }
  const scanned = j;
  while (j > start && /[.,;:!?*~]/.test(s[j - 1]!)) j--;
  return { raw: s.slice(start, j), end: j, scanned };
}

function closeAtUnescaped(s: string, tok: string, from: number): number {
  let j = s.indexOf(tok, from);
  while (j >= 0) {
    let k = j - 1;
    let slashes = 0;
    while (k >= from && s[k] === "\\") {
      slashes++;
      k--;
    }
    if (slashes % 2 === 0) return j;
    j = s.indexOf(tok, j + 1);
  }
  return -1;
}

export function trySkipFontSpan(s: string, i: number): number {
  if (!s.startsWith("(font)", i)) return -1;
  const j = closeAtUnescaped(s, "(font)", i + 6);
  if (j <= i + 6) return -1;
  const m = /^\[([a-zA-Z]{1,16})\]/.exec(s.slice(j + 6, j + 6 + 20));
  if (!m || !FONT_THEMES.has(m[1]!.toLowerCase() as FontTheme)) return -1;
  return j + 6 + m[0].length;
}

function findMatchingParen(s: string, openAfterIdx: number): number {
  let depth = 1;
  for (let k = openAfterIdx; k < s.length; k++) {
    const ch = s[k]!;
    if (ch === "\\") {
      k++;
      if (k < s.length && s[k] === "\n") return -1;
      continue;
    }
    if (ch === "\n") return -1;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

export function tryReadMarkdownLink(
  s: string,
  start: number,
): { label: string; url: string; rawUnescapedUrl: string; end: number } | null {
  let mid = -1;
  const limit = Math.min(s.length, start + 2001);
  for (let k = start + 1; k < limit; k++) {
    const ch = s[k]!;
    if (ch === "\\") {
      k++;
      if (k < s.length && s[k] === "\n") return null;
      continue;
    }
    if (ch === "\n" || ch === "[") return null;
    if (ch === "]") {
      if (s[k + 1] === "(") {
        mid = k;
        break;
      }
      return null;
    }
  }
  if (mid < 0 || mid - start > 2000) return null;
  const label = s.slice(start + 1, mid);
  const close = findMatchingParen(s, mid + 2);
  if (close < 0 || close - mid > 4000) return null;
  const rawUnescapedUrl = unescapeMdUrl(s.slice(mid + 2, close));
  const url = rawUnescapedUrl.trim();
  if (!url || /\s/.test(url)) return null;
  return { label, url, rawUnescapedUrl, end: close + 1 };
}

function scanLines(
  lines: string[],
  depth: number,
  onSegment: (seg: string) => string,
): string[] {
  const fences: number[] = [];
  lines.forEach((l, j) => {
    if (/^\s*```\s*$/.test(l)) fences.push(j);
  });
  let fi = 0;
  const outLines: string[] = [];
  let plainBuf: string[] = [];
  const flushPlain = () => {
    if (!plainBuf.length) return;
    const mapped = onSegment(plainBuf.join("\n")).split("\n");
    for (let k = 0; k < plainBuf.length; k++) {
      outLines.push(mapped[k] ?? "");
    }
    plainBuf = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      const after = fence[1]!;
      if (after.length > 3 && after.endsWith("```")) {
        flushPlain();
        outLines.push(line);
        continue;
      }
      while (fi < fences.length && fences[fi]! <= i) fi++;
      const close = fi < fences.length ? fences[fi]! : -1;
      if (close > i) {
        flushPlain();
        for (let k = i; k <= close; k++) outLines.push(lines[k]!);
        i = close;
        continue;
      }
    }
    if (depth < MAX_QUOTE_DEPTH && /^>\s?/.test(line)) {
      flushPlain();
      const prefixes: string[] = [];
      const stripped: string[] = [];
      while (i < lines.length && lines[i]!.trim() !== "") {
        const rawLine = lines[i++]!;
        const m = /^>\s?/.exec(rawLine);
        const pfx = m ? m[0] : "";
        prefixes.push(pfx);
        stripped.push(rawLine.slice(pfx.length));
      }
      i--;
      const inner = scanLines(stripped, depth + 1, onSegment);
      for (let k = 0; k < stripped.length; k++) {
        outLines.push(prefixes[k]! + (inner[k] ?? ""));
      }
      continue;
    }
    if (/^\s*-{3,}\s*$/.test(line)) {
      flushPlain();
      outLines.push(line);
      continue;
    }
    plainBuf.push(line);
  }
  flushPlain();
  return outLines;
}

export function scanNonCodeSegments(
  src: string,
  onSegment: (seg: string) => string,
): string {
  const normalized = String(src ?? "").replace(/\r\n?/g, "\n");
  return scanLines(normalized.split("\n"), 0, onSegment).join("\n");
}

export function wrapKookBareUrls(text: string): string {
  if (!text || !/https?:\/\//i.test(text)) return text;
  return scanNonCodeSegments(text, (s) => {
    let out = "";
    let i = 0;
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === "\\" && i + 1 < s.length) {
        if (ESCAPABLE.includes(s[i + 1]!)) {
          out += s.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (/^https?:\/\//i.test(s.slice(i + 1, i + 9))) {
          const skipped = scanBareUrl(s, i + 1);
          const stop = Math.max(skipped.end, i + 2);
          out += s.slice(i, stop);
          i = stop;
          continue;
        }
      }
      if (ch === "`") {
        const j = s.indexOf("`", i + 1);
        if (j > i + 1 && !s.slice(i + 1, j).includes("\n")) {
          out += s.slice(i, j + 1);
          i = j + 1;
          continue;
        }
      }
      if (ch === "(") {
        if (s.startsWith("(link)", i)) {
          const j = s.indexOf("(link)", i + 6);
          if (j > i + 6 && !s.slice(i + 6, j).includes("\n")) {
            out += s.slice(i, j + 6);
            i = j + 6;
            continue;
          }
        }
        const fontEnd = trySkipFontSpan(s, i);
        if (fontEnd > i) {
          out += s.slice(i, fontEnd);
          i = fontEnd;
          continue;
        }
      }
      if (ch === "[") {
        const md = tryReadMarkdownLink(s, i);
        if (md) {
          out += s.slice(i, md.end);
          i = md.end;
          continue;
        }
      }
      if (
        (ch === "h" || ch === "H") &&
        /^https?:\/\//i.test(s.slice(i, i + 8)) &&
        !/[\w/[]/.test(s[i - 1] ?? "")
      ) {
        const { raw, end, scanned } = scanBareUrl(s, i);
        if (validHttpHref(raw)) {
          out += `[${raw}](${raw.replace(/[()]/g, "\\$&")})`;
          i = end;
          continue;
        }
        const next = Math.max(scanned, i + 1);
        out += s.slice(i, next);
        i = next;
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  });
}

export function unwrapKookAutoLinks(text: string): string {
  if (!text || !text.includes("](")) return text;
  return scanNonCodeSegments(text, (s) => {
    let out = "";
    let i = 0;
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === "\\" && i + 1 < s.length && ESCAPABLE.includes(s[i + 1]!)) {
        out += s.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "`") {
        const j = s.indexOf("`", i + 1);
        if (j > i + 1 && !s.slice(i + 1, j).includes("\n")) {
          out += s.slice(i, j + 1);
          i = j + 1;
          continue;
        }
      }
      if (ch === "(") {
        if (s.startsWith("(link)", i)) {
          const j = s.indexOf("(link)", i + 6);
          if (j > i + 6 && !s.slice(i + 6, j).includes("\n")) {
            out += s.slice(i, j + 6);
            i = j + 6;
            continue;
          }
        }
        const fontEnd = trySkipFontSpan(s, i);
        if (fontEnd > i) {
          out += s.slice(i, fontEnd);
          i = fontEnd;
          continue;
        }
      }
      if (ch === "[") {
        const md = tryReadMarkdownLink(s, i);
        if (md) {
          if (
            !/[\w/[]/.test(s[i - 1] ?? "") &&
            md.rawUnescapedUrl === md.label &&
            validHttpHref(md.label)
          ) {
            out += md.label;
          } else {
            out += s.slice(i, md.end);
          }
          i = md.end;
          continue;
        }
      }
      out += ch;
      i++;
    }
    return out;
  });
}
