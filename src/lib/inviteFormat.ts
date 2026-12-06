export const KOOK_DURATION_OPTIONS = [
  { value: 1800, label: "30分钟" },
  { value: 3600, label: "1小时" },
  { value: 21600, label: "6小时" },
  { value: 43200, label: "12小时" },
  { value: 86400, label: "1天" },
  { value: 604800, label: "7天" },
  { value: 0, label: "永久" },
] as const;

export const KOOK_TIMES_OPTIONS = [
  { value: -1, label: "无限制" },
  { value: 1, label: "1次" },
  { value: 5, label: "5次" },
  { value: 10, label: "10次" },
  { value: 25, label: "25次" },
  { value: 50, label: "50次" },
  { value: 100, label: "100次" },
] as const;

export function normalizeKookDuration(raw: number): number {
  return KOOK_DURATION_OPTIONS.some((x) => x.value === raw) ? raw : 604800;
}

export function normalizeKookTimes(raw: number): number {
  return KOOK_TIMES_OPTIONS.some((x) => x.value === raw) ? raw : -1;
}

export function formatKookRemainExp(remainSeconds: number, durationFallback: number): string {
  if (remainSeconds < 0 || (remainSeconds === 0 && durationFallback === 0)) {
    return "永久有效";
  }
  const sec = remainSeconds > 0 ? remainSeconds : durationFallback;
  if (sec <= 0) return "永久有效";
  if (sec >= 86400) return `${Math.ceil(sec / 86400)}天内有效`;
  if (sec >= 3600) return `${Math.ceil(sec / 3600)}小时内有效`;
  return `${Math.max(1, Math.ceil(sec / 60))}分钟内有效`;
}

export function formatKookRemainTimes(remainTimes: number): string {
  if (remainTimes < 0) return "不限次数";
  return `剩余 ${remainTimes} 次`;
}

export function formatInviteExpireCountdown(
  expireTime: number,
  status: number,
  now = Date.now(),
): string {
  if (status === 255) return "已作废";
  if (expireTime === 0) return "永久";
  const leftMs = expireTime - now;
  if (leftMs <= 0) return "已过期";
  const totalSec = Math.floor(leftMs / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d)}:${pad(h)}:${pad(m)}:${pad(s)}`;
}

export function formatInviteUsage(usingTimes: number, remainingTimes: number): string {
  if (usingTimes < 0) return "无限制";
  const used = Math.max(0, usingTimes - Math.max(0, remainingTimes));
  return `${used}/${usingTimes}`;
}

export function formatInviteDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "-";
  const ms = ts < 10_000_000_000 ? ts * 1000 : ts;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "-";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
