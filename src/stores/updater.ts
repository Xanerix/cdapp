import { Channel } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createStore } from "solid-js/store";
import {
  api,
  errorText,
  type UpdateChannel,
  type UpdateInfo,
  type UpdateProgress,
  type UpdateStatus,
} from "../lib/api";
import { logUiAnomaly } from "../lib/diag";
import { setUi, ui } from "./ui";

export type UpdaterPhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verifying"
  | "installing"
  | "error";

const initial = () => ({
  currentVersion: "",
  channel: "stable" as UpdateChannel,
  channelBusy: false,
  info: null as UpdateInfo | null,
  phase: "idle" as UpdaterPhase,
  downloaded: 0,
  total: null as number | null,
  error: null as string | null,
  promptOpen: false,
  bootOverlay: false,
  returnSettings: false,
});

export const BACKGROUND_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export const [updater, setUpdater] = createStore(initial());

let startupStarted = false;
let startupInFlight = false;
let backgroundInFlight = false;
let stateSeq = 0;
let lastCheckAt = 0;
let periodicStop: (() => void) | null = null;

function applyStatus(status: UpdateStatus) {
  switch (status.phase) {
    case "idle":
    case "checking":
    case "up_to_date":
      setUpdater({
        currentVersion: status.currentVersion,
        channel: status.channel,
        phase: status.phase,
        info: null,
        error: null,
      });
      break;
    case "available":
      setUpdater({
        currentVersion: status.info.currentVersion,
        channel: status.channel,
        info: status.info,
        phase: "available",
        error: null,
      });
      break;
    case "downloading":
      setUpdater({
        currentVersion: status.info.currentVersion,
        channel: status.channel,
        info: status.info,
        phase: "downloading",
        downloaded: status.downloaded,
        total: status.total,
        error: null,
        bootOverlay: true,
      });
      break;
    case "verifying":
    case "installing":
      setUpdater({
        currentVersion: status.info.currentVersion,
        channel: status.channel,
        info: status.info,
        phase: status.phase,
        error: null,
        bootOverlay: true,
      });
      break;
    case "error":
      setUpdater({
        currentVersion: status.currentVersion,
        channel: status.channel,
        info: status.info,
        phase: "error",
        error: status.message,
      });
      break;
  }
}

export const updateAvailable = () => updater.info !== null;

export const updateBootActive = () => updater.bootOverlay;

export const updateBootPercent = (): number | null => {
  if (updater.phase !== "downloading") return null;
  if (updater.total === null || updater.total <= 0) return null;
  return Math.min(100, Math.max(0, Math.floor((updater.downloaded * 100) / updater.total)));
};

export function updateBootLabel(): string {
  if (updater.phase === "downloading") {
    const pct = updateBootPercent();
    return pct === null ? "正在下载更新" : `正在下载更新 ${pct}%`;
  }
  if (updater.phase === "verifying") return "正在校验更新";
  if (updater.phase === "installing") return "正在安装更新";
  if (updater.phase === "error") return updater.error || "更新失败";
  return "正在更新";
}

export async function loadUpdateStatus(): Promise<void> {
  const seq = stateSeq;
  try {
    const status = await api.updateStatus();
    if (seq !== stateSeq || updater.bootOverlay) return;
    applyStatus(status);
  } catch {}
}

export async function setUpdateChannel(channel: UpdateChannel): Promise<void> {
  if (updater.bootOverlay || updater.channelBusy || channel === updater.channel) return;
  const seq = ++stateSeq;
  setUpdater("channelBusy", true);
  try {
    const status = await api.updateSetChannel(channel);
    if (seq !== stateSeq || updater.bootOverlay) return;
    applyStatus(status);
    setUpdater("promptOpen", false);
  } finally {
    setUpdater("channelBusy", false);
  }
  if (seq === stateSeq && !updater.bootOverlay) {
    void checkForUpdate();
  }
}

export async function checkOnStartup(): Promise<void> {
  if (startupStarted) return;
  startupStarted = true;
  if (updater.bootOverlay) return;
  startupInFlight = true;
  lastCheckAt = Date.now();
  const seq = stateSeq;
  try {
    const res = await api.updateCheck();
    if (seq !== stateSeq || updater.bootOverlay) return;
    stateSeq += 1;
    if (res.status === "available") {
      setUpdater({
        currentVersion: res.info.currentVersion,
        channel: res.channel,
        info: res.info,
        phase: "available",
        error: null,
        promptOpen: ui.settings !== "update",
      });
    } else {
      setUpdater({
        currentVersion: res.currentVersion,
        channel: res.channel,
        info: null,
        phase: "up_to_date",
        error: null,
      });
    }
  } catch (e) {
    if (seq === stateSeq && !updater.bootOverlay && updater.phase === "checking") {
      stateSeq += 1;
      setUpdater({
        phase: updater.info ? "available" : "idle",
        error: null,
      });
    }
    logUiAnomaly("updater:startup", `启动检查更新失败：${errorText(e)}`);
  } finally {
    startupInFlight = false;
  }
}

export async function checkInBackground(): Promise<void> {
  if (
    startupInFlight ||
    backgroundInFlight ||
    updater.phase === "checking" ||
    updater.bootOverlay ||
    updater.channelBusy ||
    updater.promptOpen
  ) {
    return;
  }
  backgroundInFlight = true;
  lastCheckAt = Date.now();
  const seq = stateSeq;
  try {
    const res = await api.updateCheck();
    if (seq !== stateSeq || updater.bootOverlay || updater.promptOpen) return;
    stateSeq += 1;
    if (res.status === "available") {
      setUpdater({
        currentVersion: res.info.currentVersion,
        channel: res.channel,
        info: res.info,
        phase: "available",
        error: null,
      });
    } else {
      setUpdater({
        currentVersion: res.currentVersion,
        channel: res.channel,
        info: null,
        phase: "up_to_date",
        error: null,
      });
    }
  } catch (e) {
    logUiAnomaly("updater:background", `后台检查更新失败：${errorText(e)}`);
  } finally {
    backgroundInFlight = false;
  }
}

export function startPeriodicUpdateCheck(intervalMs = BACKGROUND_CHECK_INTERVAL_MS): () => void {
  periodicStop?.();
  if (intervalMs <= 0) return () => {};
  if (lastCheckAt === 0) lastCheckAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = () => {
    clear();
    if (stopped) return;
    const elapsed = Date.now() - lastCheckAt;
    const delay = Math.max(0, intervalMs - elapsed);
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (Date.now() - lastCheckAt < intervalMs) {
        schedule();
        return;
      }
      void checkInBackground().finally(schedule);
    }, delay);
  };

  const onVisibility = () => {
    if (stopped || typeof document === "undefined" || document.hidden) return;
    if (Date.now() - lastCheckAt >= intervalMs) {
      clear();
      void checkInBackground().finally(schedule);
    } else if (timer === null) {
      schedule();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  schedule();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clear();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
    }
    if (periodicStop === stop) periodicStop = null;
  };
  periodicStop = stop;
  return stop;
}

export async function checkForUpdate(): Promise<void> {
  if (updater.phase === "checking" || updater.bootOverlay || updater.channelBusy) return;
  lastCheckAt = Date.now();
  const seq = ++stateSeq;
  setUpdater({ phase: "checking", error: null });
  try {
    const res = await api.updateCheck();
    if (seq !== stateSeq || updater.bootOverlay) return;
    stateSeq += 1;
    if (res.status === "available") {
      setUpdater({
        currentVersion: res.info.currentVersion,
        channel: res.channel,
        info: res.info,
        phase: "available",
        error: null,
      });
    } else {
      setUpdater({
        currentVersion: res.currentVersion,
        channel: res.channel,
        info: null,
        phase: "up_to_date",
        error: null,
      });
    }
  } catch (e) {
    if (seq !== stateSeq || updater.bootOverlay) return;
    stateSeq += 1;
    setUpdater({
      phase: "error",
      error: errorText(e),
    });
  }
}

export function openUpdatePrompt() {
  if (!updater.info || updater.bootOverlay) return;
  setUpdater("promptOpen", true);
}

export function dismissUpdatePrompt() {
  setUpdater("promptOpen", false);
}

export async function startUpdateInstall(): Promise<void> {
  if (!updater.info) return;
  if (
    updater.phase === "downloading" ||
    updater.phase === "verifying" ||
    updater.phase === "installing"
  ) {
    return;
  }
  const fromSettings = updater.bootOverlay ? updater.returnSettings : ui.settings !== null;
  stateSeq += 1;
  setUpdater({
    promptOpen: false,
    bootOverlay: true,
    returnSettings: fromSettings,
    phase: "downloading",
    downloaded: 0,
    total: null,
    error: null,
  });
  if (ui.settings !== null) setUi("settings", null);

  let settled = false;
  const progress = new Channel<UpdateProgress>();
  progress.onmessage = (event) => {
    if (settled) return;
    if (event.stage === "downloading") {
      setUpdater({
        phase: "downloading",
        downloaded: event.downloaded,
        total: event.total,
      });
    } else if (event.stage === "verifying") {
      setUpdater("phase", "verifying");
    } else if (event.stage === "installing") {
      setUpdater("phase", "installing");
    }
  };

  try {
    await api.updateInstall(progress);
  } catch (e) {
    setUpdater({
      phase: "error",
      error: errorText(e),
    });
  } finally {
    settled = true;
  }
}

export function exitUpdateBoot() {
  if (updater.phase !== "error") return;
  const restoreSettings = updater.returnSettings;
  stateSeq += 1;
  setUpdater({
    bootOverlay: false,
    returnSettings: false,
    phase: updater.info ? "available" : "idle",
    error: null,
  });
  if (restoreSettings) setUi("settings", "update");
}

export async function openReleasePage(url?: string): Promise<void> {
  const target = url || updater.info?.releaseUrl;
  if (!target || !target.startsWith("https://")) return;
  try {
    await openUrl(target);
  } catch (e) {
    logUiAnomaly("updater:open", `打开发布页失败：${errorText(e)}`);
  }
}

export function resetUpdaterForTest() {
  periodicStop?.();
  periodicStop = null;
  startupStarted = false;
  startupInFlight = false;
  backgroundInFlight = false;
  lastCheckAt = 0;
  stateSeq += 1;
  setUpdater(initial());
}
