import type { Platform } from "./api";
import { ESCAPABLE } from "./kmarkdownTypes";
import {
  MAX_SCAN_URL,
  scanBareUrl,
  scanNonCodeSegments,
  tryReadMarkdownLink,
  unwrapKookAutoLinks,
  wrapKookBareUrls,
} from "./kookAutoLink";

export { unwrapKookAutoLinks, wrapKookBareUrls };

export type ParsedInviteLink = {
  platform: Platform;
  code: string;
  url: string;
};

const KOOK_SHORT_HOSTS = new Set(["kook.top", "kook.vip", "chuanyu.co", "kaihei.co"]);
const KOOK_MAIN_HOSTS = new Set([
  "kookapp.cn",
  "www.kookapp.cn",
  "kaiheila.cn",
  "www.kaiheila.cn",
]);
const OOPZ_HOSTS = new Set(["oopz.cn", "www.oopz.cn", "oopz.vip", "www.oopz.vip"]);

const SHORT_PATH_RE = /^\/([A-Za-z0-9_-]{1,64})\/?$/;
const KOOK_MAIN_PATH_RE = /^\/(?:app\/invite|inv)\/([A-Za-z0-9_-]{1,64})\/?$/;
const OOPZ_PATH_RE = /^\/([ist])\/([A-Za-z0-9_-]{1,64})\/?$/i;
const OOPZ_SCHEME_RE = /^(?:(?:www\.)?oopz\.(?:cn|vip)\/)?([ist])\/([A-Za-z0-9_-]{1,64})\/?$/i;

function parseOopzSchemeLink(trimmed: string): ParsedInviteLink | null {
  if (!/^oopz:\/\//i.test(trimmed) || /\s/.test(trimmed)) return null;
  const body = trimmed.slice(7).split("#")[0]!.split("?")[0]!;
  if (!body || body.includes("@") || body.includes(":")) return null;
  const m = OOPZ_SCHEME_RE.exec(body);
  if (!m) return null;
  const kind = m[1]!.toLowerCase();
  const code = m[2]!;
  return { platform: "oopz", code, url: `https://oopz.cn/${kind}/${code}` };
}

export function parseInviteLink(rawUrl: string): ParsedInviteLink | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_SCAN_URL) return null;
  if (/^oopz:\/\//i.test(trimmed)) return parseOopzSchemeLink(trimmed);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (KOOK_SHORT_HOSTS.has(host)) {
    const m = SHORT_PATH_RE.exec(parsed.pathname);
    if (!m) return null;
    return { platform: "kook", code: m[1]!, url: `https://kook.vip/${m[1]}` };
  }
  if (KOOK_MAIN_HOSTS.has(host)) {
    const m = KOOK_MAIN_PATH_RE.exec(parsed.pathname);
    if (!m) return null;
    return { platform: "kook", code: m[1]!, url: `https://www.kookapp.cn/app/invite/${m[1]}` };
  }
  if (OOPZ_HOSTS.has(host)) {
    const m = OOPZ_PATH_RE.exec(parsed.pathname);
    if (!m) return null;
    const kind = m[1]!.toLowerCase();
    const code = m[2]!;
    return { platform: "oopz", code, url: `https://oopz.cn/${kind}/${code}` };
  }
  return null;
}

export function parseStandaloneInviteText(text: string): ParsedInviteLink | null {
  if (typeof text !== "string") return null;
  const s = text.trim();
  if (!s || s.includes("\n")) return null;
  const direct = parseInviteLink(s);
  if (direct) return direct;
  if (s.startsWith("(link)") && s.endsWith("(link)") && s.length > 12) {
    const inner = s.slice(6, -6).trim();
    if (!inner.includes("(link)")) return parseInviteLink(inner);
  }
  if (s.startsWith("[") && s.endsWith(")")) {
    const md = tryReadMarkdownLink(s, 0);
    if (md && md.end === s.length) {
      const label = md.label.trim();
      const target = md.url;
      const parsed = parseInviteLink(target);
      if (parsed && (label === target || parseInviteLink(label)?.code === parsed.code)) {
        return parsed;
      }
    }
  }
  return null;
}

export function extractInviteLinks(text: string, platform?: Platform): ParsedInviteLink[] {
  if (!text || !/(?:https?|oopz):\/\//i.test(text)) return [];
  const found: ParsedInviteLink[] = [];
  const seen = new Set<string>();
  const pushCandidate = (candidate: string) => {
    if (found.length >= 6) return;
    const parsed = parseInviteLink(candidate);
    if (!parsed) return;
    if (platform && parsed.platform !== platform) return;
    const key = `${parsed.platform}:${parsed.code}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(parsed);
  };
  scanNonCodeSegments(text, (s) => {
    let i = 0;
    while (i < s.length && found.length < 6) {
      const ch = s[i]!;
      if (ch === "\\" && i + 1 < s.length) {
        if (ESCAPABLE.includes(s[i + 1]!)) {
          i += 2;
          continue;
        }
        if (/^(?:https?|oopz):\/\//i.test(s.slice(i + 1, i + 9))) {
          const skipped = scanBareUrl(s, i + 1);
          i = Math.max(skipped.end, i + 2);
          continue;
        }
      }
      if (ch === "`") {
        const j = s.indexOf("`", i + 1);
        if (j > i + 1 && !s.slice(i + 1, j).includes("\n")) {
          i = j + 1;
          continue;
        }
      }
      if (ch === "(" && s.startsWith("(link)", i)) {
        const j = s.indexOf("(link)", i + 6);
        if (j > i + 6 && !s.slice(i + 6, j).includes("\n")) {
          pushCandidate(s.slice(i + 6, j));
          i = j + 6;
          continue;
        }
      }
      if (ch === "[") {
        const md = tryReadMarkdownLink(s, i);
        if (md) {
          pushCandidate(md.url);
          i = md.end;
          continue;
        }
      }
      const isHttp = (ch === "h" || ch === "H") && /^https?:\/\//i.test(s.slice(i, i + 8));
      const isOopz = (ch === "o" || ch === "O") && /^oopz:\/\//i.test(s.slice(i, i + 7));
      if ((isHttp || isOopz) && !/[\w/]/.test(s[i - 1] ?? "")) {
        const { raw, end, scanned } = scanBareUrl(s, i);
        pushCandidate(raw);
        i = Math.max(end, scanned > i ? end : i + 1);
        continue;
      }
      i++;
    }
    return "";
  });
  return found;
}
