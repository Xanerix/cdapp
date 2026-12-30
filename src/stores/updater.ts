import { Channel } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createStore } from "solid-js/store";
import { api, errorText, type UpdateInfo, type UpdateProgress, type UpdateStatus } from "../lib/api";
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
  info: null as UpdateInfo | null,
  phase: "idle" as UpdaterPhase,
  downloaded: 0,
  total: null as number | null,
  error: null as string | null,
  promptOpen: false,
  bootOverlay: false,
  returnSettings: false,
});

export const [updater, setUpdater] = createStore(initial());

let startupStarted = false;

function applyStatus(status: UpdateStatus) {
  switch (status.phase) {
    case "idle":
    case "checking":
    case "up_to_date":
      setUpdater({
        currentVersion: status.currentVersion,
        phase: status.phase,
        info: null,
        error: null,
      });
      break;
    case "available":
      setUpdater({
        currentVersion: status.info.currentVersion,
        info: status.info,
        phase: "available",
        error: null,
      });
      break;
    case "downloading":
      setUpdater({
        currentVersion: status.info.currentVersion,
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
        info: status.info,
        phase: status.phase,
        error: null,
        bootOverlay: true,
      });
      break;
    case "error":
      setUpdater({
        currentVersion: status.currentVersion,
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
  try {
    const status = await api.updateStatus();
    applyStatus(status);
  } catch {}
}

export async function checkOnStartup(): Promise<void> {
  if (startupStarted) return;
  startupStarted = true;
  if (updater.bootOverlay) return;
  try {
    const res = await api.updateCheck();
    if (res.status === "available") {
      setUpdater({
        currentVersion: res.info.currentVersion,
        info: res.info,
        phase: "available",
        error: null,
        promptOpen: true,
      });
    } else {
      setUpdater({
        currentVersion: res.currentVersion,
        info: null,
        phase: "up_to_date",
        error: null,
      });
    }
  } catch (e) {
    logUiAnomaly("updater:startup", `启动检查更新失败：${errorText(e)}`);
  }
}

export async function checkForUpdate(): Promise<void> {
  if (updater.phase === "checking" || updater.bootOverlay) return;
  setUpdater({ phase: "checking", error: null });
  try {
    const res = await api.updateCheck();
    if (res.status === "available") {
      setUpdater({
        currentVersion: res.info.currentVersion,
        info: res.info,
        phase: "available",
        error: null,
      });
    } else {
      setUpdater({
        currentVersion: res.currentVersion,
        info: null,
        phase: "up_to_date",
        error: null,
      });
    }
  } catch (e) {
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

  const progress = new Channel<UpdateProgress>();
  progress.onmessage = (event) => {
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
  }
}

export function exitUpdateBoot() {
  if (updater.phase !== "error") return;
  const restoreSettings = updater.returnSettings;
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
  startupStarted = false;
  setUpdater(initial());
}
