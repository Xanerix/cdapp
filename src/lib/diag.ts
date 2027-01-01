import { invoke as rawInvoke } from "@tauri-apps/api/core";

export type LogLevel = "error" | "warn" | "info" | "debug";

const MAX_CHARS = 800;
const DEDUP_WINDOW_MS = 30_000;
const MAX_DEDUP_KEYS = 256;

const seenAnomalies = new Map<string, number>();

function isPipWindow(): boolean {
  try {
    return typeof location !== "undefined" && new URLSearchParams(location.search).has("pip");
  } catch {
    return false;
  }
}

export function scrubLogText(raw: string): string {
  const single = raw
    .replace(/\b(set-cookie|cookie)[ \t]*:[^\r\n\u2028\u2029]*/gi, "$1=[REDACTED]")
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ");
  const noUrlQuery = single.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, (u) => {
    try {
      const parsed = new URL(u);
      parsed.search = "";
      parsed.hash = "";
      parsed.username = "";
      parsed.password = "";
      return parsed.toString().replace(/(\/api\/v2\/(?:user-chats\/message|channel-roles(?:\/sync)?|channels(?:\/token)?|messages(?:\/0)?|invites|guilds\/users-v2|games(?:\/activity)?|guild-mutes|users))\/[^/]+$/i, "$1/:id");
    } catch {
      return (u.split(/[?#]/)[0] ?? "").replace(/^(.*?:\/\/).*@/, "$1");
    }
  });
  const noBearer = noUrlQuery.replace(/\b(bearer|bot|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]");
  const noKv = noBearer.replace(
    /\b(authorization|(?:access|refresh|rtc|auth)?[_-]?token|signature|oopz-signature|oopz-sign|oopz-device-id|device[_-]?id|session[_-]?id|suppliersign|signedurl|password|passwd|secret|ticket|randstr|phone|mobile|cookie|set-cookie)\b(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|(?:bearer |bot |basic )?(?:\[REDACTED\]|[^\s"',;}\]]+))/gi,
    "$1$2[REDACTED]",
  );
  const noWinHome = noKv.replace(/[a-z]:[\\/]+users[\\/]+[^\\/"')]+/gi, "[USER_HOME]");
  const noUnixHome = noWinHome.replace(/\/(?:Users|home)\/[^/"')]+/g, "[USER_HOME]");
  const trimmed = noUnixHome.replace(/(?:wasapi:)?\{[0-9.]+\}\.\{[a-f0-9-]+\}/gi, "[DEVICE]").trim();
  return trimmed.length > MAX_CHARS ? `${trimmed.slice(0, MAX_CHARS)}...` : trimmed;
}

export function formatErr(err: unknown): string {
  if (err === undefined || err === null) return "";
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return typeof err === "object" ? "缺少错误描述" : String(err);
}

export function emitClientLog(level: LogLevel, message: string) {
  if (isPipWindow()) return;
  const clean = scrubLogText(message);
  if (!clean) return;
  try {
    void Promise.resolve(rawInvoke<void>("client_log", { level, message: clean })).catch(() => {});
  } catch {}
}

export function logInfo(message: string) {
  emitClientLog("info", message);
}

export function logDebug(message: string) {
  emitClientLog("debug", message);
}

export function logWarn(message: string, err?: unknown) {
  const detail = formatErr(err);
  emitClientLog("warn", detail ? `${message}：${detail}` : message);
}

export function logError(message: string, err?: unknown) {
  const detail = formatErr(err);
  emitClientLog("error", detail ? `${message}：${detail}` : message);
}

export function logUiAnomaly(
  key: string,
  message: string,
  level: "error" | "warn" | "debug" = "warn",
  nowMs = Date.now(),
): boolean {
  return logOnce(key, `[${key}] ${message}`, level, nowMs);
}

export function logOnce(
  key: string,
  message: string,
  level: "error" | "warn" | "debug" = "warn",
  nowMs = Date.now(),
): boolean {
  const dedupKey = level === "error" ? `error:${key}\0${scrubLogText(message)}` : `${level}:${key}`;
  const prev = seenAnomalies.get(dedupKey);
  if (prev !== undefined && nowMs >= prev && nowMs - prev < DEDUP_WINDOW_MS) return false;
  if (!seenAnomalies.has(dedupKey) && seenAnomalies.size >= MAX_DEDUP_KEYS) {
    const oldest = seenAnomalies.keys().next().value;
    if (oldest !== undefined) seenAnomalies.delete(oldest);
  }
  seenAnomalies.set(dedupKey, nowMs);
  emitClientLog(level, message);
  return true;
}

export function resetDiagDedup() {
  seenAnomalies.clear();
}

export function extractEngineTag(ua: string): string {
  const edg = ua.match(/\bEdg(?:e|A|iOS)?\/([\d.]+)/);
  if (edg) return `WebView2/${edg[1]}`;
  const chr = ua.match(/\bChrome\/([\d.]+)/);
  if (chr) return `Chromium/${chr[1]}`;
  const wk = ua.match(/\bAppleWebKit\/([\d.]+)/);
  if (wk) return `WebKit/${wk[1]}`;
  return "unknown";
}

export function summarizeWebRuntimeEnv(): string {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const win = typeof window !== "undefined" ? window : undefined;
  const docEl = typeof document !== "undefined" ? document.documentElement : undefined;
  const engine = extractEngineTag(nav?.userAgent ?? "");
  const plat = docEl?.dataset?.platform || nav?.platform || "unknown";
  const vw = win?.innerWidth ?? 0;
  const vh = win?.innerHeight ?? 0;
  const sw = win?.screen?.width ?? 0;
  const sh = win?.screen?.height ?? 0;
  const dpr = Number(win?.devicePixelRatio || 1).toFixed(2);
  const cores = nav?.hardwareConcurrency ?? 0;
  const lang = nav?.language || "unknown";
  const theme = docEl?.dataset?.theme || "default";
  const backdrop = Boolean(docEl?.hasAttribute?.("data-backdrop"));
  return `前端环境 engine=${engine} platform=${plat} viewport=${vw}x${vh} screen=${sw}x${sh} dpr=${dpr} cores=${cores} lang=${lang} theme=${theme} backdrop=${backdrop}`;
}

export function reportWebRuntimeEnv() {
  if (isPipWindow()) return;
  logInfo(summarizeWebRuntimeEnv());
}

function scriptLocation(error: unknown): string {
  if (!(error instanceof Error) || typeof error.stack !== "string" || typeof location === "undefined") return "";
  const prefix = location.origin + "/";
  for (const line of error.stack.split("\n", 10)) {
    const offset = line.indexOf(prefix);
    if (offset < 0) continue;
    const frame = line.slice(offset + prefix.length).match(/^(?:src|assets)\/(?:[\w.-]+\/)*([\w.-]+\.[jt]sx?)(?:[?#][^\s]*)?:(\d+):(\d+)\)?$/);
    if (frame) return ` (${frame[1]}:${frame[2]}:${frame[3]})`;
  }
  return "";
}

export function installGlobalErrorLogger(target: Window = window): () => void {
  const onError = (ev: Event) => {
    const errEv = ev as ErrorEvent;
    if (typeof errEv.message === "string" && errEv.message) {
      if (errEv.message === "ResizeObserver loop completed with undelivered notifications." || errEv.message === "ResizeObserver loop limit exceeded") {
        logUiAnomaly("resize-observer", "ResizeObserver 未能在本轮完成全部尺寸通知");
        return;
      }
      const file = errEv.filename?.split(/[?#]/)[0]?.split(/[\\/]/).pop() ?? "";
      const loc = file ? ` (${file}:${errEv.lineno ?? 0}:${errEv.colno ?? 0})` : scriptLocation(errEv.error);
      logUiAnomaly("uncaught", `未捕获脚本异常：${errEv.message}${loc}`, "error");
      return;
    }
    const el = ev.target as { tagName?: string; src?: string; href?: string } | null;
    const rawUrl = el?.src || el?.href || "";
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl, typeof location !== "undefined" ? location.href : undefined);
      if (typeof location !== "undefined" && parsed.origin === location.origin) {
        logUiAnomaly(
          "asset",
          `本地界面资源加载失败 tag=${(el?.tagName ?? "").toLowerCase()} path=${parsed.pathname}`,
          "warn",
        );
      }
    } catch {}
  };
  const onRejection = (ev: PromiseRejectionEvent) => {
    const msg = formatErr(ev.reason) || "未知原因";
    logUiAnomaly("unhandledrejection", `未处理的异步异常：${msg}${scriptLocation(ev.reason)}`, "error");
  };
  target.addEventListener("error", onError, true);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError, true);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}
