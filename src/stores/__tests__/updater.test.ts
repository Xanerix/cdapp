import { beforeEach, expect, mock, test } from "bun:test";
import type { UpdateProgress } from "../../lib/api";

type ProgressHandler = (event: UpdateProgress) => void;

let checkImpl: () => Promise<unknown> = async () => ({
  status: "up_to_date",
  currentVersion: "0.1.0",
});
let statusImpl: () => Promise<unknown> = async () => ({
  phase: "idle",
  currentVersion: "0.1.0",
});
let installImpl: (emit: ProgressHandler) => Promise<void> = async () => {};
const openedUrls: string[] = [];

class MockChannel<T> {
  onmessage: ((message: T) => void) | null = null;
}

mock.module("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "update_status") return statusImpl();
    if (cmd === "update_check") return checkImpl();
    if (cmd === "update_install") {
      const ch = args?.progress as MockChannel<UpdateProgress>;
      return installImpl((ev) => ch?.onmessage?.(ev));
    }
    return null;
  },
  Channel: MockChannel,
}));

mock.module("@tauri-apps/plugin-opener", () => ({
  openUrl: async (url: string) => {
    openedUrls.push(url);
  },
}));

const { setUi, ui } = await import("../ui");
const {
  checkForUpdate,
  checkOnStartup,
  dismissUpdatePrompt,
  exitUpdateBoot,
  loadUpdateStatus,
  openReleasePage,
  openUpdatePrompt,
  resetUpdaterForTest,
  startUpdateInstall,
  updateAvailable,
  updateBootActive,
  updateBootLabel,
  updateBootPercent,
  updater,
} = await import("../updater");

const SAMPLE_INFO = {
  currentVersion: "0.1.0",
  version: "0.2.0",
  notes: "## 新增\n- 支持自动更新",
  pubDate: "2026-12-30",
  releaseUrl: "https://github.com/peter2500zz/cdapp/releases/tag/v0.2.0",
};

beforeEach(() => {
  openedUrls.length = 0;
  setUi("settings", null);
  resetUpdaterForTest();
  statusImpl = async () => ({ phase: "idle", currentVersion: "0.1.0" });
  checkImpl = async () => ({ status: "up_to_date", currentVersion: "0.1.0" });
  installImpl = async () => {};
});

test("启动静默检查发现新版本时自动弹窗，检查失败不打扰用户", async () => {
  checkImpl = async () => {
    throw new Error("暂无可用更新");
  };
  await loadUpdateStatus();
  await checkOnStartup();
  expect(updater.promptOpen).toBe(false);
  expect(updater.phase).toBe("idle");
  expect(updater.error).toBeNull();

  resetUpdaterForTest();
  checkImpl = async () => ({ status: "available", info: SAMPLE_INFO });
  await checkOnStartup();
  expect(updateAvailable()).toBe(true);
  expect(updater.promptOpen).toBe(true);
  expect(updater.info?.version).toBe("0.2.0");

  dismissUpdatePrompt();
  expect(updater.promptOpen).toBe(false);
  openUpdatePrompt();
  expect(updater.promptOpen).toBe(true);
});

test("点击立即更新后切入加载页并追踪下载、校验、安装与失败返回", async () => {
  checkImpl = async () => ({ status: "available", info: SAMPLE_INFO });
  await checkForUpdate();
  expect(updater.phase).toBe("available");

  setUi("settings", "update");
  let rejectInstall!: (reason?: unknown) => void;
  let push!: ProgressHandler;
  installImpl = (emit) =>
    new Promise<void>((_, reject) => {
      push = emit;
      rejectInstall = reject;
    });

  const task = startUpdateInstall();
  expect(updateBootActive()).toBe(true);
  expect(ui.settings).toBeNull();
  expect(updater.promptOpen).toBe(false);
  expect(updateBootLabel()).toBe("正在下载更新");

  push({ stage: "downloading", downloaded: 50, total: 100 });
  expect(updateBootPercent()).toBe(50);
  expect(updateBootLabel()).toBe("正在下载更新 50%");

  push({ stage: "verifying" });
  expect(updateBootPercent()).toBeNull();
  expect(updateBootLabel()).toBe("正在校验更新");

  push({ stage: "installing" });
  expect(updateBootLabel()).toBe("正在安装更新");

  rejectInstall(JSON.stringify({ kind: "local", message: "下载更新失败" }));
  await task;
  expect(updater.phase).toBe("error");
  expect(updateBootActive()).toBe(true);
  expect(updateBootLabel()).toBe("下载更新失败");

  exitUpdateBoot();
  expect(updateBootActive()).toBe(false);
  expect(updater.phase).toBe("available");
  expect(ui.settings).toBe("update");
});

test("openReleasePage 仅打开 https 发布页地址", async () => {
  await openReleasePage("http://example.com");
  expect(openedUrls).toEqual([]);
  await openReleasePage(SAMPLE_INFO.releaseUrl);
  expect(openedUrls).toEqual([SAMPLE_INFO.releaseUrl]);
});
