import { beforeAll, beforeEach, expect, test } from "bun:test";
import {
  CODE_A, CODE_B, SEND, VIEW, auto, calls, chat, dmMsg, flush, hold, installSessionMocks,
  mem, mpage, pg, pm, release, resetKookSession, settle, setupOopzAuto, sysEv,
} from "./helpers/sessionFixture";

installSessionMocks();

const {
  session, setSession, setOopzSession, enter, loginKookComplete, enterWorkspace, openDm,
  logout, logoutKook, logoutOopz, onEvent, onGatewayStatus, deleteMessage, selectGuild,
  selectDm, loadDms, dmKey, readCurrent, ensureMembers, closeMembers, scopedPlatform,
} = await import("../session");
const { resetInviteModals } = await import("../invite");
const { setUi } = await import("../ui");

beforeAll(() => installSessionMocks());
beforeEach(async () => {
  await resetKookSession(logout, setSession);
  resetInviteModals();
  await logoutOopz().catch(() => {});
  setUi("atBottom", true);
  calls.length = 0;
});

test("R8-C1-1：KOOK 已展开私信删除最新消息同步阶段直接置为已删除墓碑，不闪回上一条也不跳动排序", async () => {
  auto.dm_chats = () => ({
    items: [chat(CODE_A, "u1", 2590, 0, "K2最新"), chat(CODE_B, "u2", 1800, 0, "中间会话")],
    page: 1, pageTotal: 1, total: 2,
  });
  auto.dm_messages = ({ chatCode }) =>
    chatCode === CODE_A
      ? pg([
          { ...dmMsg("k1", 1000, "me"), content: "K1旧消息" },
          { ...dmMsg("k2", 2590, "me"), content: "K2最新" },
        ])
      : pg([]);
  auto.delete_dm_message = () => null;

  openDm();
  await settle();
  await selectDm(CODE_A);

  expect(await deleteMessage(dmKey(CODE_A), "k2")).toBe(true);
  expect(session.dms.map((d) => d.code)).toEqual([CODE_A, CODE_B]);
  expect(session.dms[0]).toMatchObject({ code: CODE_A, preview: "已删除", latestAt: 2000 });

  onEvent(pm(CODE_A, "k3", 3680, "u1"));
  await settle();
  expect(session.dms[0]).toMatchObject({ preview: "k3", latestAt: 3680 });

  hold.add("dm_chats");
  onEvent(sysEv("private_message_deleted", { code: CODE_A, rong_id: "k3" }));
  expect(session.dms.map((d) => d.code)).toEqual([CODE_A, CODE_B]);
  expect(session.dms[0]).toMatchObject({ code: CODE_A, preview: "已删除", latestAt: 3000 });

  release("dm_chats", {
    items: [chat(CODE_A, "u1", 3000, 0, "已删除"), chat(CODE_B, "u2", 1800, 0, "中间会话")],
    page: 1, pageTotal: 1, total: 2,
  });
  await settle();
  hold.delete("dm_chats");
  expect(session.dms[0]).toMatchObject({ code: CODE_A, preview: "已删除", latestAt: 3000 });
});

test("R8-C2-1：KOOK 对方删除最新私信后点开阅读旧消息立即清零未读且防回冲，跨端墓碑已读与全空会话正常清零", async () => {
  const codeEmpty = "e".repeat(32);
  auto.dm_chats = () => ({
    items: [chat(CODE_A, "u1", 1000, 0, "初值"), chat(codeEmpty, "u3", 4000, 1, "已删除")],
    page: 1, pageTotal: 1, total: 2,
  });
  auto.mark_dm_read = () => null;
  await loadDms();
  await selectGuild("A");

  onEvent(pm(CODE_A, "k1", 2000, "u1"));
  onEvent(pm(CODE_A, "k2", 3500, "u1"));
  expect(session.dms.find((d) => d.code === CODE_A)?.unread).toBe(2);

  auto.dm_chats = () => ({
    items: [chat(codeEmpty, "u3", 4000, 1, "已删除"), chat(CODE_A, "u1", 3000, 1, "已删除")],
    page: 1, pageTotal: 1, total: 2,
  });
  onEvent(sysEv("private_message_deleted", { code: CODE_A, rong_id: "k2" }));
  await settle();
  expect(session.dms.find((d) => d.code === CODE_A)).toMatchObject({ preview: "已删除", latestAt: 3000, unread: 1 });

  auto.dm_messages = ({ chatCode }) => (chatCode === CODE_A ? pg([dmMsg("k1", 2000, "u1")]) : pg([]));
  calls.length = 0;
  await selectDm(CODE_A);
  await settle();

  expect(calls.find((c) => c.cmd === "mark_dm_read")?.args).toEqual({ chatCode: CODE_A, msgId: "k1", time: 2000 });
  expect(session.dms.find((d) => d.code === CODE_A)).toMatchObject({ unread: 0, readAt: 3000, preview: "已删除" });

  auto.dm_chats = () => ({
    items: [
      chat(codeEmpty, "u3", 4000, 1, "已删除"),
      { ...chat(CODE_A, "u1", 3000, 1, "已删除"), readAt: 2000 },
    ],
    page: 1, pageTotal: 1, total: 2,
  });
  await loadDms();
  expect(session.dms.find((d) => d.code === CODE_A)?.unread).toBe(0);

  calls.length = 0;
  await selectDm(codeEmpty);
  await settle();
  expect(calls.some((c) => c.cmd === "mark_dm_read")).toBe(false);
  expect(session.dms.find((d) => d.code === codeEmpty)).toMatchObject({ unread: 0, readAt: 4000 });

  setSession("dms", (l) =>
    l.map((d) => (d.code === CODE_A ? { ...d, unread: 1, readAt: 0, latestAt: 3000, preview: "已删除" } : d)),
  );
  auto.dm_chats = () => ({
    items: [
      chat(codeEmpty, "u3", 4000, 0, "已删除"),
      { ...chat(CODE_A, "u1", 3000, 0, "已删除"), readAt: 2000 },
    ],
    page: 1, pageTotal: 1, total: 2,
  });
  onEvent(sysEv("mark_as_batchread", { user_chat: [{ code: CODE_A, last_read_time: 2000 }] }));
  await settle();
  expect(session.dms.find((d) => d.code === CODE_A)?.unread).toBe(0);
});

test("R8-C2-1：markDmRead 在途期间到达新消息时不误清未读，处于底部阅读时自动链式续标", async () => {
  auto.dm_chats = () => ({ items: [chat(CODE_A, "u1", 5000, 1, "已删除")], page: 1, pageTotal: 1, total: 1 });
  auto.dm_messages = () => pg([dmMsg("k1", 2000, "u1")]);
  hold.add("mark_dm_read");
  await loadDms();
  await selectDm(CODE_A);
  await flush();

  expect(calls.filter((c) => c.cmd === "mark_dm_read")).toHaveLength(1);
  setUi("atBottom", false);
  onEvent(pm(CODE_A, "k-mid", 3000, "u1"));
  expect(session.dms[0]?.unread).toBe(2);

  release("mark_dm_read", null, (a) => a.msgId === "k1");
  await settle();
  expect(session.dms[0]?.unread).toBe(2);
  expect(calls.filter((c) => c.cmd === "mark_dm_read")).toHaveLength(1);

  setSession("dms", 0, { latestAt: 6000, unread: 1 });
  setUi("atBottom", true);
  readCurrent();
  await flush();
  expect(calls.filter((c) => c.cmd === "mark_dm_read").pop()?.args).toEqual({
    chatCode: CODE_A, msgId: "k-mid", time: 3000,
  });

  onEvent(pm(CODE_A, "k-chain", 4500, "u1"));
  expect(session.dms[0]?.unread).toBe(2);

  release("mark_dm_read", null, (a) => a.msgId === "k-mid");
  await flush();
  expect(session.dms[0]?.unread).toBe(2);
  expect(calls.filter((c) => c.cmd === "mark_dm_read").pop()?.args).toEqual({
    chatCode: CODE_A, msgId: "k-chain", time: 4500,
  });

  release("mark_dm_read", null, (a) => a.msgId === "k-chain");
  await settle();
  hold.delete("mark_dm_read");
  expect(session.dms[0]).toMatchObject({ unread: 0, readAt: 6000 });
});

test("R8-C2-1：OOPZ 未展开撤回精确递减未读且幂等，点开回填摘要，冷启动撤回旧消息不误扣，全撤回及全空会话清零未读", async () => {
  const codeLive = "01OOPZLIVE1";
  const codeAll = "01OOPZALL02";
  const codeCold = "01OOPZCOLD3";
  const codeEmpty = "01OOPZEMP04";
  setupOopzAuto(0, {
    dm_chats: ({ platform } = {}) =>
      platform === "oopz"
        ? {
            items: [
              { ...chat(codeLive, "ou1", 100, 0, ""), platform: "oopz" },
              { ...chat(codeAll, "ou4", 100, 0, ""), platform: "oopz" },
              { ...chat(codeCold, "ou2", 3000, 1, "[域邀请] 已水合域"), platform: "oopz" },
              { ...chat(codeEmpty, "ou3", 4000, 2, ""), platform: "oopz" },
            ],
            page: 1, pageTotal: 1, total: 4,
          }
        : { items: [chat(CODE_A, "u1", 10, 0, "K")], page: 1, pageTotal: 1, total: 1 },
    dm_messages: ({ chatCode }) => {
      if (chatCode === codeLive) return pg([{ ...dmMsg("o1", 1000, "ou1"), content: "第一条OOPZ" }]);
      if (chatCode === codeCold) {
        return pg([
          { ...dmMsg("c-old", 1000, "ou2"), content: "历史已读" },
          { ...dmMsg("c-me", 2000, "oopz-me"), content: "本人回复" },
          { ...dmMsg("c-unr", 3000, "ou2"), content: "https://oopz.cn/i/Hyd1" },
        ]);
      }
      return pg([]);
    },
    mark_dm_read: () => null,
  });
  setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
  await enterWorkspace();
  await loadDms();

  const oopzPm = (code: string, id: string, at: number, text: string, from = "ou1") => ({
    platform: "oopz", channelType: "PERSON", type: "PRIVATE_MSG", fromUserId: from, msgId: id, msgTimestamp: at,
    content: { content: text, extra: { code, type: 1, author: { id: from, username: from } } },
  });
  const oopzDel = (code: string, id: string) => ({
    platform: "oopz", type: "SYS_MSG", content: { type: "private_message_deleted", body: { code, msg_id: id } },
  });

  onEvent(oopzPm(codeLive, "o1", 1000, "第一条OOPZ"));
  onEvent(oopzPm(codeLive, "o2", 2000, "第二条OOPZ"));
  expect(session.dms.find((d) => d.code === codeLive)).toMatchObject({ unread: 2, preview: "第二条OOPZ", latestAt: 2000 });

  await logoutKook();
  onEvent(oopzDel(codeLive, "o2"));
  onEvent(oopzDel(codeLive, "o2"));
  expect(session.dms.find((d) => d.code === codeLive)).toMatchObject({ unread: 1, preview: "" });

  await selectDm(codeLive);
  await settle();
  expect(session.dms.find((d) => d.code === codeLive)).toMatchObject({
    unread: 0, preview: "第一条OOPZ", latestAt: 1000, readAt: 1000,
  });

  await selectGuild("og1");
  onEvent(oopzPm(codeAll, "a1", 1500, "唯一消息", "ou4"));
  expect(session.dms.find((d) => d.code === codeAll)?.unread).toBe(1);
  onEvent(oopzDel(codeAll, "a1"));
  expect(session.dms.find((d) => d.code === codeAll)).toMatchObject({ unread: 0, preview: "" });

  setUi("atBottom", false);
  await selectDm(codeCold);
  await settle();
  expect(session.dms.find((d) => d.code === codeCold)).toMatchObject({
    unread: 1, preview: "[域邀请] 已水合域", latestAt: 3000,
  });

  onEvent(oopzDel(codeCold, "c-old"));
  expect(session.dms.find((d) => d.code === codeCold)?.unread).toBe(1);

  onEvent(oopzDel(codeCold, "c-unr"));
  expect(session.dms.find((d) => d.code === codeCold)).toMatchObject({
    unread: 0, preview: "本人回复", latestAt: 2000,
  });

  setUi("atBottom", true);
  calls.length = 0;
  await selectDm(codeEmpty);
  await settle();
  const emptyCall = calls.find((c) => c.cmd === "mark_dm_read" && c.args.chatCode === codeEmpty);
  expect(emptyCall?.args).toMatchObject({ chatCode: codeEmpty, msgId: "0", platform: "oopz" });
  expect(emptyCall?.args.time).toBeGreaterThanOrEqual(4000);
  expect(session.dms.find((d) => d.code === codeEmpty)).toMatchObject({ unread: 0, preview: "" });
});

test("R9-C1-2：OOPZ 撤回最新私信后 loadDms 不复活已撤回明文，连续撤回保持最高水位线，真正新消息正常更新", async () => {
  const codeOpen = "01JABCDEFGHJKMNPQRSTVWXYZ1";
  const codeClosed = "01JABCDEFGHJKMNPQRSTVWXYZ2";
  let remoteOpen = { ...chat(codeOpen, "ou1", 3000, 0, "O3机密"), platform: "oopz" as const };
  let remoteClosed = { ...chat(codeClosed, "ou2", 500, 0, ""), platform: "oopz" as const };

  setupOopzAuto(VIEW | SEND, {
    dm_chats: ({ platform } = {}) =>
      platform === "oopz"
        ? { items: [remoteOpen, remoteClosed], page: 1, pageTotal: 1, total: 2 }
        : { items: [], page: 1, pageTotal: 1, total: 0 },
    dm_messages: ({ chatCode }) => {
      if (chatCode === codeOpen) {
        return pg([
          { ...dmMsg("o1", 1000, "oopz-me"), content: "O1保留", platform: "oopz" },
          { ...dmMsg("o2", 2000, "oopz-me"), content: "O2次新", platform: "oopz" },
          { ...dmMsg("o3", 3000, "oopz-me"), content: "O3机密", platform: "oopz" },
        ]);
      }
      return pg([{ ...dmMsg("u1", 1000, "ou2"), content: "U1未读保留", platform: "oopz" }]);
    },
    delete_dm_message: () => null,
    mark_dm_read: () => null,
  });
  setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
  await enterWorkspace();
  await loadDms();

  const oopzPm = (code: string, id: string, at: number, text: string, from = "ou2") => ({
    platform: "oopz", channelType: "PERSON", type: "PRIVATE_MSG", fromUserId: from, msgId: id, msgTimestamp: at,
    content: { content: text, extra: { code, type: 1, author: { id: from, username: from } } },
  });
  const oopzDel = (code: string, id: string) => ({
    platform: "oopz", type: "SYS_MSG", content: { type: "private_message_deleted", body: { code, msg_id: id } },
  });

  await selectDm(codeOpen);
  await settle();
  expect(await deleteMessage(dmKey(codeOpen), "o3")).toBe(true);
  expect(session.dms.find((d) => d.code === codeOpen)).toMatchObject({ preview: "O2次新", latestAt: 2000 });
  expect(await deleteMessage(dmKey(codeOpen), "o2")).toBe(true);
  expect(session.dms.find((d) => d.code === codeOpen)).toMatchObject({ preview: "O1保留", latestAt: 1000 });

  await loadDms(false, "oopz");
  expect(session.dms.find((d) => d.code === codeOpen)).toMatchObject({ preview: "O1保留", latestAt: 1000 });
  remoteOpen = { ...chat(codeOpen, "ou1", 2000, 0, "O2次新"), platform: "oopz" };
  await loadDms(false, "oopz");
  expect(session.dms.find((d) => d.code === codeOpen)).toMatchObject({ preview: "O1保留", latestAt: 1000 });

  await selectGuild("og1");
  onEvent(oopzPm(codeClosed, "u1", 1000, "U1未读保留"));
  onEvent(oopzPm(codeClosed, "u2", 2500, "U2已撤回"));
  onEvent(oopzDel(codeClosed, "u2"));
  expect(session.dms.find((d) => d.code === codeClosed)).toMatchObject({ preview: "", unread: 1 });

  remoteClosed = { ...chat(codeClosed, "ou2", 2500, 2, "U2已撤回"), platform: "oopz" };
  await loadDms(false, "oopz");
  expect(session.dms.find((d) => d.code === codeClosed)).toMatchObject({ preview: "", unread: 1 });

  await selectDm(codeClosed);
  await settle();
  expect(session.dms.find((d) => d.code === codeClosed)).toMatchObject({ preview: "U1未读保留", latestAt: 1000, unread: 0 });
  await loadDms(false, "oopz");
  expect(session.dms.find((d) => d.code === codeClosed)).toMatchObject({ preview: "U1未读保留", latestAt: 1000, unread: 0 });

  onEvent(oopzPm(codeOpen, "o4", 4000, "O4新消息", "ou1"));
  expect(session.dms.find((d) => d.code === codeOpen)).toMatchObject({ preview: "O4新消息", latestAt: 4000 });

  remoteClosed = { ...chat(codeClosed, "ou2", 4500, 1, "U3远端新快照"), platform: "oopz" };
  await loadDms(false, "oopz");
  expect(session.dms.find((d) => d.code === codeClosed)).toMatchObject({ preview: "U3远端新快照", latestAt: 4500, unread: 1 });
});

test("R9-C1-1/C2-1：双平台共存与 logoutOopz 在途窗口期间 KOOK 请求始终携带显式 platform=kook", async () => {
  const kookGuild = "3671191068723083";
  const kookChan = "7788990011223344";
  setupOopzAuto(VIEW | SEND, {
    me: () => ({ id: "me-k", username: "KUser" }),
    guilds: ({ platform } = {}) =>
      platform === "oopz"
        ? [{ id: "01M7MJVY1B3NP2YTKKG6NES081", name: "Oopz域", icon: "" }]
        : [{ id: kookGuild, name: "Kook服", icon: "" }],
    channels: ({ guildId }) =>
      guildId === kookGuild
        ? [{ id: kookChan, name: "综合", kind: "text", rawType: 1, parentId: null, level: 0, limit: 0 }]
        : [{ id: "01JABCDEFGHJKMNPQRSTVWXYZ2", name: "文字厅", kind: "text", rawType: 1, parentId: null, level: 0, limit: 0 }],
    members: () => mpage([mem("u1", true), mem("u2", false)], 1, 1, 1, 1),
    activate_guild: () => ({}),
    subscribe_members: () => null,
  });

  await logoutKook();
  setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
  await enterWorkspace();

  calls.length = 0;
  expect(await loginKookComplete()).toBe(true);
  expect(calls.find((c) => c.cmd === "me")?.args).toEqual({ platform: "kook" });

  calls.length = 0;
  await enter();
  expect(calls.find((c) => c.cmd === "me")?.args).toEqual({ platform: "kook" });

  onGatewayStatus({ state: "ready", platform: "kook", kind: "new" });
  await selectGuild("01M7MJVY1B3NP2YTKKG6NES081");

  calls.length = 0;
  await selectGuild(kookGuild);
  await settle();
  expect(calls.find((c) => c.cmd === "activate_guild")?.args).toEqual({
    guildId: kookGuild,
    platform: "kook",
  });

  calls.length = 0;
  await ensureMembers();
  expect(calls.find((c) => c.cmd === "subscribe_members")?.args).toEqual({
    channelId: kookChan,
    start: 0,
    end: 1,
    platform: "kook",
  });
  closeMembers();
  expect(calls.filter((c) => c.cmd === "subscribe_members").pop()?.args).toEqual({
    channelId: kookChan,
    start: -1,
    end: -1,
    platform: "kook",
  });

  await selectGuild("01M7MJVY1B3NP2YTKKG6NES081");
  hold.add("oopz_logout");
  calls.length = 0;
  const loggingOut = logoutOopz();
  await flush();
  expect(session.oopz).toBeNull();
  expect(scopedPlatform("kook")).toBe("kook");

  expect(await loginKookComplete()).toBe(true);
  expect(calls.find((c) => c.cmd === "me")?.args).toEqual({ platform: "kook" });
  const inFlightKookCmds = calls.filter((c) =>
    ["channels", "guild_access", "activate_guild"].includes(c.cmd),
  );
  for (const c of inFlightKookCmds) {
    expect(c.args.platform).toBe("kook");
  }

  release("oopz_logout", null);
  await loggingOut;
  hold.delete("oopz_logout");
  expect(scopedPlatform("kook")).toBeUndefined();
});
