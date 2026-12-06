import { beforeAll, beforeEach, expect, test } from "bun:test";
import {
  auto,
  calls,
  flush,
  installSessionMocks,
  reject,
  resetOopzSession,
} from "./helpers/sessionFixture";

installSessionMocks();

const {
  session,
  setSession,
  boot,
  enter,
  setOopzSession,
  enterWorkspace,
  resync,
  guildUnread,
  logout,
} = await import("../session");
const { Perm } = await import("../../lib/perms");
const { setUi } = await import("../ui");

const KOOK_PERMS = Perm.VIEW | Perm.SEND | Perm.REACT | Perm.VOICE_CONNECT;

beforeAll(() => installSessionMocks());
beforeEach(() => resetOopzSession(logout, KOOK_PERMS));

test("双平台 boot 启动恢复按平台隔离拉取未读，任一平台未读失败不连坐丢弃另一平台", async () => {
  setUi("atBottom", false);
  auto.restore_session = () => ({ status: "ready", me: { id: "k1", username: "kooker" } });
  auto.oopz_restore_session = () => ({
    status: "ready",
    me: { uid: "o1", pid: "1001", name: "oopzer", avatar: "" },
  });
  auto.unread = ({ platform } = {}) => {
    if (platform === "kook") {
      return [{ guildId: "kg1", channelId: "kt1", unread: true, mentions: 2, readAt: 10 }];
    }
    if (platform === "oopz") {
      return reject("rejected", "接口返回错误 400：数量超过限制");
    }
    throw new Error("unexpected unscoped unread call");
  };

  calls.length = 0;
  await boot();
  for (let i = 0; i < 6; i++) await flush();

  const unreadPlatforms = calls.filter((c) => c.cmd === "unread").map((c) => c.args?.platform);
  expect(unreadPlatforms).toContain("kook");
  expect(unreadPlatforms).toContain("oopz");
  expect(unreadPlatforms.some((p) => p === undefined)).toBe(false);
  expect(guildUnread("kg1")).toEqual({ unread: true, mentions: 2 });
  expect(session.unread.kt1).toEqual({ guildId: "kg1", unread: true, mentions: 2, readAt: 10 });

  auto.unread = ({ platform } = {}) => {
    if (platform === "kook") return reject("not_sent", "KOOK 网络异常");
    if (platform === "oopz") {
      return [{ guildId: "og1", channelId: "ot1", unread: true, mentions: 3, readAt: 20 }];
    }
    throw new Error("unexpected unscoped unread call");
  };

  calls.length = 0;
  await boot();
  for (let i = 0; i < 6; i++) await flush();

  expect(guildUnread("og1")).toEqual({ unread: true, mentions: 3 });
  expect(session.unread.ot1).toEqual({ guildId: "og1", unread: true, mentions: 3, readAt: 20 });
});

test("enter 在单端 KOOK 保持无参兼容，OOPZ 已在线时仅拉取 kook 未读且保留 OOPZ 未读", async () => {
  setUi("atBottom", false);
  auto.unread = (args) => {
    if (args !== undefined) throw new Error("single kook should omit platform");
    return [{ guildId: "kg1", channelId: "kt1", unread: true, mentions: 1, readAt: 5 }];
  };
  calls.length = 0;
  await enter({ id: "k1", username: "kooker" });
  expect(calls.filter((c) => c.cmd === "unread").map((c) => c.args)).toEqual([undefined]);
  expect(guildUnread("kg1")).toEqual({ unread: true, mentions: 1 });

  await logout();
  setUi("atBottom", false);
  auto.unread = ({ platform } = {}) => {
    if (platform === "oopz") {
      return [{ guildId: "og1", channelId: "ot1", unread: true, mentions: 4, readAt: 0 }];
    }
    if (platform === "kook") {
      return [{ guildId: "kg1", channelId: "kt1", unread: true, mentions: 2, readAt: 8 }];
    }
    throw new Error("dual enter should scope unread to kook");
  };

  setOopzSession({ uid: "o1", pid: "1001", name: "oopzer", avatar: "" });
  await enterWorkspace();
  for (let i = 0; i < 4; i++) await flush();
  expect(guildUnread("og1")).toEqual({ unread: true, mentions: 4 });

  calls.length = 0;
  await enter({ id: "k1", username: "kooker" });
  expect(calls.filter((c) => c.cmd === "unread").map((c) => c.args)).toEqual([{ platform: "kook" }]);
  expect(guildUnread("og1")).toEqual({ unread: true, mentions: 4 });
  expect(guildUnread("kg1")).toEqual({ unread: true, mentions: 2 });
});

test("双平台同时 resync 按平台独立执行 syncUnread，单端失败置 partial 且保留成功端与既有未读", async () => {
  setUi("atBottom", false);
  await enter({ id: "k1", username: "kooker" });
  setOopzSession({ uid: "o1", pid: "1001", name: "oopzer", avatar: "" });
  await enterWorkspace();
  for (let i = 0; i < 5; i++) await flush();

  auto.unread = ({ platform } = {}) => {
    if (platform === "kook") {
      return [{ guildId: "kg1", channelId: "kt1", unread: true, mentions: 1, readAt: 10 }];
    }
    if (platform === "oopz") {
      return [{ guildId: "og1", channelId: "ot1", unread: true, mentions: 2, readAt: 20 }];
    }
    throw new Error("dual resync must scope unread per platform");
  };

  calls.length = 0;
  await resync(false);
  expect(calls.filter((c) => c.cmd === "unread").map((c) => c.args)).toEqual([
    { platform: "kook" },
    { platform: "oopz" },
  ]);
  expect(session.recovery).toBe("rebuilt");
  expect(guildUnread("kg1")).toEqual({ unread: true, mentions: 1 });
  expect(guildUnread("og1")).toEqual({ unread: true, mentions: 2 });

  auto.unread = ({ platform } = {}) => {
    if (platform === "kook") {
      return [{ guildId: "kg1", channelId: "kt1", unread: true, mentions: 5, readAt: 30 }];
    }
    return reject("rejected", "接口返回错误 400：数量超过限制");
  };

  calls.length = 0;
  await resync(false);
  expect(calls.filter((c) => c.cmd === "unread").map((c) => c.args)).toEqual([
    { platform: "kook" },
    { platform: "oopz" },
  ]);
  expect(session.recovery).toBe("partial");
  expect(guildUnread("kg1")).toEqual({ unread: true, mentions: 5 });
  expect(guildUnread("og1")).toEqual({ unread: true, mentions: 2 });

  auto.unread = ({ platform } = {}) => {
    if (platform === "kook") return reject("not_sent", "KOOK 超时");
    return [{ guildId: "og1", channelId: "ot1", unread: true, mentions: 7, readAt: 40 }];
  };

  setSession("recovery", null);
  await resync(false);
  expect(session.recovery).toBe("partial");
  expect(guildUnread("kg1")).toEqual({ unread: true, mentions: 5 });
  expect(guildUnread("og1")).toEqual({ unread: true, mentions: 7 });
});
