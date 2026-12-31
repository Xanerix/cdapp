import { beforeEach, expect, mock, test } from "bun:test";
import type { UpdateChannel, UpdateProgress } from "../../lib/api";

type ProgressHandler = (event: UpdateProgress) => void;

let currentChannel: UpdateChannel = "stable";
let checkImpl: () => Promise<unknown> = async () => ({
  status: "up_to_date",
  currentVersion: "0.1.0",
  channel: currentChannel,
});
let statusImpl: () => Promise<unknown> = async () => ({
  phase: "idle",
  currentVersion: "0.1.0",
  channel: currentChannel,
});
let setChannelImpl: (channel: UpdateChannel) => Promise<unknown> = async (channel) => {
  currentChannel = channel;
  return {
    phase: "idle",
    currentVersion: "0.1.0",
    channel,
  };
};
let installImpl: (emit: ProgressHandler) => Promise<void> = async () => {};
const openedUrls: string[] = [];

class MockChannel<T> {
  onmessage: ((message: T) => void) | null = null;
}

mock.module("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "update_status") return statusImpl();
    if (cmd === "update_set_channel") return setChannelImpl(args?.channel as UpdateChannel);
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
  checkInBackground,
  checkOnStartup,
  dismissUpdatePrompt,
  exitUpdateBoot,
  loadUpdateStatus,
  openReleasePage,
  openUpdatePrompt,
  resetUpdaterForTest,
  setUpdateChannel,
  startPeriodicUpdateCheck,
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

const NIGHTLY_INFO = {
  currentVersion: "0.1.0",
  version: "0.1.1-nightly.20261230.1",
  notes: "## 预览\n- 最新提交",
  pubDate: "2026-12-30",
  releaseUrl: "https://github.com/peter2500zz/cdapp/releases/tag/nightly",
};

beforeEach(() => {
  openedUrls.length = 0;
  currentChannel = "stable";
  setUi("settings", null);
  resetUpdaterForTest();
  statusImpl = async () => ({ phase: "idle", currentVersion: "0.1.0", channel: currentChannel });
  setChannelImpl = async (channel) => {
    currentChannel = channel;
    return { phase: "idle", currentVersion: "0.1.0", channel };
  };
  checkImpl = async () => ({
    status: "up_to_date",
    currentVersion: "0.1.0",
    channel: currentChannel,
  });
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
  checkImpl = async () => ({ status: "available", channel: "stable", info: SAMPLE_INFO });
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
  checkImpl = async () => ({ status: "available", channel: "stable", info: SAMPLE_INFO });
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

test("晚到的 loadUpdateStatus 不会覆盖已查到的更新或阻塞错误恢复", async () => {
  let resolveStatus!: (value: unknown) => void;
  statusImpl = () =>
    new Promise((resolve) => {
      resolveStatus = resolve;
    });
  checkImpl = async () => ({ status: "available", channel: "stable", info: SAMPLE_INFO });

  const slowStatus = loadUpdateStatus();
  await checkOnStartup();
  expect(updater.phase).toBe("available");
  expect(updater.promptOpen).toBe(true);

  resolveStatus({ phase: "idle", currentVersion: "0.1.0", channel: "stable" });
  await slowStatus;
  expect(updater.phase).toBe("available");
  expect(updater.info?.version).toBe("0.2.0");
  expect(updater.promptOpen).toBe(true);

  resetUpdaterForTest();
  statusImpl = async () => ({ phase: "checking", currentVersion: "0.1.0", channel: "stable" });
  checkImpl = async () => {
    throw new Error("检查更新失败");
  };
  await loadUpdateStatus();
  expect(updater.phase).toBe("checking");
  await checkOnStartup();
  expect(updater.phase).toBe("idle");

  checkImpl = async () => ({ status: "up_to_date", currentVersion: "0.1.0", channel: "stable" });
  await checkForUpdate();
  expect(updater.phase).toBe("up_to_date");
});

test("停留在更新设置页时启动检查不重复弹出模态框", async () => {
  setUi("settings", "update");
  checkImpl = async () => ({ status: "available", channel: "stable", info: SAMPLE_INFO });
  await checkOnStartup();
  expect(updater.phase).toBe("available");
  expect(updater.info?.version).toBe("0.2.0");
  expect(updater.promptOpen).toBe(false);

  resetUpdaterForTest();
  setUi("settings", "voice");
  await checkOnStartup();
  expect(updater.promptOpen).toBe(true);
});

test("安装失败后晚到的进度回调不会覆盖错误态，启动失败也不会清掉手动检查", async () => {
  checkImpl = async () => ({ status: "available", channel: "stable", info: SAMPLE_INFO });
  await checkForUpdate();

  let lateEmit!: ProgressHandler;
  installImpl = async (emit) => {
    lateEmit = emit;
    throw new Error("数据目录正在迁移");
  };
  await startUpdateInstall();
  expect(updater.phase).toBe("error");
  expect(updater.error).toBe("数据目录正在迁移");

  lateEmit({ stage: "installing" });
  expect(updater.phase).toBe("error");
  expect(updateBootLabel()).toBe("数据目录正在迁移");

  resetUpdaterForTest();
  let rejectStartup!: (reason?: unknown) => void;
  let resolveManual!: (value: unknown) => void;
  let calls = 0;
  checkImpl = () => {
    calls += 1;
    if (calls === 1) {
      return new Promise((_, reject) => {
        rejectStartup = reject;
      });
    }
    return new Promise((resolve) => {
      resolveManual = resolve;
    });
  };

  const startupTask = checkOnStartup();
  const manualTask = checkForUpdate();
  expect(updater.phase).toBe("checking");

  rejectStartup(new Error("检查更新失败"));
  await startupTask;
  expect(updater.phase).toBe("checking");

  resolveManual({ status: "up_to_date", currentVersion: "0.1.0", channel: "stable" });
  await manualTask;
  expect(updater.phase).toBe("up_to_date");
});

test("切换更新渠道清空旧更新并按新渠道重新检查，旧渠道晚到结果不会覆盖", async () => {
  checkImpl = async () => ({ status: "available", channel: "stable", info: SAMPLE_INFO });
  await checkOnStartup();
  expect(updater.channel).toBe("stable");
  expect(updater.info?.version).toBe("0.2.0");
  expect(updater.promptOpen).toBe(true);

  let resolveNightlyCheck!: (value: unknown) => void;
  checkImpl = () =>
    new Promise((resolve) => {
      resolveNightlyCheck = resolve;
    });

  await setUpdateChannel("nightly");
  expect(updater.channel).toBe("nightly");
  expect(updater.info).toBeNull();
  expect(updater.promptOpen).toBe(false);
  expect(updater.phase).toBe("checking");

  resolveNightlyCheck({ status: "available", channel: "nightly", info: NIGHTLY_INFO });
  await new Promise((r) => setTimeout(r, 0));
  expect(updater.phase).toBe("available");
  expect(updater.info?.version).toBe("0.1.1-nightly.20261230.1");

  let resolveOldCheck!: (value: unknown) => void;
  let resolveNewCheck!: (value: unknown) => void;
  let seqCalls = 0;
  checkImpl = () => {
    seqCalls += 1;
    if (seqCalls === 1) {
      return new Promise((resolve) => {
        resolveOldCheck = resolve;
      });
    }
    return new Promise((resolve) => {
      resolveNewCheck = resolve;
    });
  };

  const oldCheck = checkForUpdate();
  expect(updater.phase).toBe("checking");
  await setUpdateChannel("stable");
  expect(updater.channel).toBe("stable");
  expect(updater.phase).toBe("checking");

  resolveOldCheck({ status: "available", channel: "nightly", info: NIGHTLY_INFO });
  await oldCheck;
  expect(updater.channel).toBe("stable");
  expect(updater.phase).toBe("checking");
  expect(updater.info).toBeNull();

  resolveNewCheck({ status: "up_to_date", channel: "stable", currentVersion: "0.1.0" });
  await new Promise((r) => setTimeout(r, 0));
  expect(updater.channel).toBe("stable");
  expect(updater.phase).toBe("up_to_date");

  setChannelImpl = async () => {
    throw new Error("数据目录不可用");
  };
  await expect(setUpdateChannel("nightly")).rejects.toThrow("数据目录不可用");
  expect(updater.channel).toBe("stable");
  expect(updater.channelBusy).toBe(false);
});

test("后台检查发现新版本时不弹窗，仅更新状态供右上角提示，失败静默忽略", async () => {
  checkImpl = async () => ({ status: "available", channel: "stable", info: SAMPLE_INFO });
  await checkInBackground();
  expect(updateAvailable()).toBe(true);
  expect(updater.phase).toBe("available");
  expect(updater.info?.version).toBe("0.2.0");
  expect(updater.promptOpen).toBe(false);
  expect(updater.error).toBeNull();

  checkImpl = async () => {
    throw new Error("检查更新失败");
  };
  await checkInBackground();
  expect(updateAvailable()).toBe(true);
  expect(updater.phase).toBe("available");
  expect(updater.info?.version).toBe("0.2.0");
  expect(updater.error).toBeNull();
  expect(updater.promptOpen).toBe(false);

  const newer = { ...SAMPLE_INFO, version: "0.3.0" };
  checkImpl = async () => ({ status: "available", channel: "stable", info: newer });
  openUpdatePrompt();
  expect(updater.promptOpen).toBe(true);
  await checkInBackground();
  expect(updater.info?.version).toBe("0.2.0");

  dismissUpdatePrompt();
  await checkInBackground();
  expect(updater.info?.version).toBe("0.3.0");
  expect(updater.promptOpen).toBe(false);
});

test("定期后台检查按间隔触发且不会弹出更新窗，停止后不再继续触发", async () => {
  let calls = 0;
  checkImpl = async () => {
    calls += 1;
    return { status: "available", channel: "stable", info: SAMPLE_INFO };
  };

  const stop = startPeriodicUpdateCheck(25);
  try {
    expect(calls).toBe(0);
    await new Promise((r) => setTimeout(r, 45));
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(updateAvailable()).toBe(true);
    expect(updater.promptOpen).toBe(false);
  } finally {
    stop();
  }

  const afterStop = calls;
  await new Promise((r) => setTimeout(r, 60));
  expect(calls).toBe(afterStop);
});

test("后台检查进行中若手动切换渠道，旧后台结果不会覆盖新渠道状态", async () => {
  let resolveBg!: (value: unknown) => void;
  let resolveNightly!: (value: unknown) => void;
  let calls = 0;
  checkImpl = () => {
    calls += 1;
    if (calls === 1) {
      return new Promise((resolve) => {
        resolveBg = resolve;
      });
    }
    return new Promise((resolve) => {
      resolveNightly = resolve;
    });
  };

  const bgTask = checkInBackground();
  await setUpdateChannel("nightly");
  expect(updater.channel).toBe("nightly");
  expect(updater.phase).toBe("checking");

  resolveBg({ status: "available", channel: "stable", info: SAMPLE_INFO });
  await bgTask;
  expect(updater.channel).toBe("nightly");
  expect(updater.phase).toBe("checking");
  expect(updater.info).toBeNull();
  expect(updater.promptOpen).toBe(false);

  resolveNightly({ status: "available", channel: "nightly", info: NIGHTLY_INFO });
  await new Promise((r) => setTimeout(r, 0));
  expect(updater.channel).toBe("nightly");
  expect(updater.info?.version).toBe("0.1.1-nightly.20261230.1");
});
