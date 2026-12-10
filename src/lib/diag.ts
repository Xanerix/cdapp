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
  const single = raw.replace(/[\x00-\x1f\x7f]+/g, " ");
  const noUrlQuery = single.replace(/(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi, (u) => {
    try {
      const parsed = new URL(u);
      parsed.search = "";
      parsed.hash = "";
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    } catch {
      return u.split(/[?#]/)[0] ?? u;
    }
  });
  const noBearer = noUrlQuery.replace(/\b(bearer|bot)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]");
  const noKv = noBearer.replace(
    /\b(authorization|token|access_token|refresh_token|signature|oopz-signature|oopz-sign|oopz-device-id|device_id|deviceid|suppliersign|signedurl|password|passwd|secret|ticket|randstr)\b(\s*[:=]\s*["']?)(?!\[REDACTED\])([^\s"',;}\]]+)/gi,
    "$1$2[REDACTED]",
  );
  const noWinHome = noKv.replace(/[a-z]:\\users\\[^\\\s"')]+/gi, "[USER_HOME]");
  const noUnixHome = noWinHome.replace(/\/(?:Users|home)\/[^/\s"')]+/g, "[USER_HOME]");
  const noPhone = noUnixHome.replace(/\b(phone|mobile)\b(\s*[:=]\s*["']?)\+?[0-9-]{6,20}/gi, "$1$2[REDACTED]");
  const trimmed = noPhone.trim();
  return trimmed.length > MAX_CHARS ? `${trimmed.slice(0, MAX_CHARS)}...` : trimmed;
}

function formatErr(err: unknown): string {
  if (err === undefined || err === null) return "";
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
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
  const prev = seenAnomalies.get(key);
  if (prev !== undefined && nowMs - prev < DEDUP_WINDOW_MS) return false;
  if (!seenAnomalies.has(key) && seenAnomalies.size >= MAX_DEDUP_KEYS) {
    const oldest = seenAnomalies.keys().next().value;
    if (oldest !== undefined) seenAnomalies.delete(oldest);
  }
  seenAnomalies.set(key, nowMs);
  emitClientLog(level, `界面预期异常 [${key}] ${message}`);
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

export function installGlobalErrorLogger(target: Window = window): () => void {
  const onError = (ev: Event) => {
    const errEv = ev as ErrorEvent;
    if (typeof errEv.message === "string" && errEv.message) {
      const file = errEv.filename ? (errEv.filename.split(/[\\/]/).pop() ?? "") : "";
      const loc = file ? ` (${file}:${errEv.lineno ?? 0}:${errEv.colno ?? 0})` : "";
      logUiAnomaly(`uncaught:${errEv.message.slice(0, 64)}${loc}`, `未捕获脚本异常：${errEv.message}${loc}`, "error");
      return;
    }
    const el = ev.target as { tagName?: string; src?: string; href?: string } | null;
    const rawUrl = el?.src || el?.href || "";
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl, typeof location !== "undefined" ? location.href : undefined);
      if (typeof location !== "undefined" && parsed.origin === location.origin) {
        logUiAnomaly(
          `asset:${parsed.pathname}`,
          `本地界面资源加载失败 tag=${(el?.tagName ?? "").toLowerCase()} path=${parsed.pathname}`,
          "warn",
        );
      }
    } catch {}
  };
  const onRejection = (ev: PromiseRejectionEvent) => {
    const msg = formatErr(ev.reason) || "未知原因";
    logUiAnomaly(`unhandledrejection:${msg.slice(0, 64)}`, `未处理的异步异常：${msg}`, "error");
  };
  target.addEventListener("error", onError, true);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError, true);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}
