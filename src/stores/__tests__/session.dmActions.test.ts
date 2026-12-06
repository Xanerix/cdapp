import { beforeAll, beforeEach, expect, test } from "bun:test";
import {
  CODE_A,
  CODE_B,
  auto,
  calls,
  chat,
  dmMsg,
  flush,
  hold,
  installSessionMocks,
  pg,
  pm,
  pmStr,
  release,
  resetKookSession,
  settle,
  setupDmA,
  setupOopzAuto,
  sysEv,
} from "./helpers/sessionFixture";

installSessionMocks();

const {
  session, setSession, setOopzSession, enterWorkspace, openDm, canSend, logout, logoutKook, logoutOopz, verify, onGatewayStatus, onEvent,
  editMessage, deleteMessage, toggleReaction, canEdit, canDelete, canReact,
  stageFiles, submit, send, selectDm, loadDms, loadDmHistory, dmKey, msgKey,
} = await import("../session");
const { resetInviteModals } = await import("../invite");
const { ui } = await import("../ui");

beforeAll(() => installSessionMocks());
beforeEach(async () => {
  await resetKookSession(logout, setSession);
  resetInviteModals();
  await logoutOopz().catch(() => {});
  calls.length = 0;
});

const DM = { kind: "dm" as const, chatId: CODE_A };

test("私信发送只走私信接口，以对方用户 ID 发送并带引用；本端回显与网关回显去重，不计未读", async () => {
  await setupDmA(openDm, selectDm);
  auto.send_direct = () => ({ id: "m2", code: CODE_A, createAt: 10 });
  expect(canSend()).toBe(true);
  expect(submit(DM, "你好", { id: "d1", author: "u1", text: "d1" })).toBe(true);
  await flush();
  const c = calls.find((x) => x.cmd === "send_direct")!;
  expect(c.args).toEqual({ userId: "u1", kind: 9, content: "你好", quote: "d1" });
  expect(calls.some((x) => x.cmd === "send_message")).toBe(false);
  expect(session.messages[dmKey(CODE_A)].map((m) => m.id)).toEqual(["d1", "m1", "m2"]);
  expect(session.outbox[dmKey(CODE_A)]).toEqual([]);
  expect(session.dms[0]).toMatchObject({ preview: "你好", latestAt: 10, unread: 0 });
  onEvent(pmStr(CODE_A, "m2", 10, "me"));
  expect(session.messages[dmKey(CODE_A)].filter((m) => m.id === "m2").length).toBe(1);
  expect(session.dms[0].unread).toBe(0);
  expect(session.messages[CODE_A]).toBeUndefined();
});

test("私信附件以类型 2/4 经私信接口发送；系统会话与未知会话不能发送", async () => {
  await setupDmA(openDm, selectDm);
  auto.upload = () => ({ url: "https://img.example/a.png" });
  auto.send_direct = ({ kind }) => ({ id: `f${kind}`, code: CODE_A, createAt: 20 });
  expect(stageFiles(DM, [new File(["x"], "a.png", { type: "image/png" })])).toEqual([]);
  expect(ui.staged[`dm:${CODE_A}`][0].channelId).toBe(dmKey(CODE_A));
  expect(submit(DM, "", undefined)).toBe(true);
  for (let i = 0; i < 5; i++) await flush();
  expect(calls.filter((x) => x.cmd === "send_direct").map((x) => x.args.kind)).toEqual([2]);
  expect(calls.some((x) => x.cmd === "send_message")).toBe(false);
  expect(session.messages[dmKey(CODE_A)].some((m) => m.id === "f2")).toBe(true);
  expect(canSend({ kind: "dm", chatId: "z".repeat(32) })).toBe(false);
  setSession("dms", 0, "target", "system", true);
  expect(canSend()).toBe(false);
  expect(submit(DM, "x")).toBe(false);
});

test("私信发送结果不确定时按私信历史核对，不重发也不查频道", async () => {
  await setupDmA(openDm, selectDm);
  auto.send_direct = () => Promise.reject({ kind: "uncertain", message: "超时" });
  submit(DM, "嗨");
  await flush();
  const o = session.outbox[dmKey(CODE_A)][0];
  expect(o.status).toBe("uncertain");
  auto.dm_messages = () => pg([dmMsg("d1", 1), { ...dmMsg("m9", Date.now() + 1, "me"), content: "嗨" }]);
  await verify(dmKey(CODE_A), o.localId);
  expect(calls.filter((x) => x.cmd === "send_direct").length).toBe(1);
  expect(calls.some((x) => x.cmd === "messages")).toBe(false);
  expect(session.messages[dmKey(CODE_A)].some((m) => m.id === "m9")).toBe(true);
  expect(session.outbox[dmKey(CODE_A)][0]).toMatchObject({ status: "uncertain", error: "无法确认发送结果" });
});

test("私信编辑删除只对本人消息开放，走私信接口；对方消息给出明确提示且不请求", async () => {
  await setupDmA(openDm, selectDm);
  const k = dmKey(CODE_A);
  const [other, mine] = session.messages[k];
  expect(canEdit(k, mine)).toBe(true);
  expect(canDelete(k, mine)).toBe(true);
  expect(canEdit(k, other)).toBe(false);
  expect(canDelete(k, other)).toBe(false);
  expect(canReact(k)).toBe(true);
  expect(await editMessage(k, "d1", "改")).toBe(false);
  expect(session.error).toContain("不能编辑对方");
  expect(await deleteMessage(k, "d1")).toBe(false);
  expect(session.error).toContain("不能删除对方");
  expect(await editMessage(k, "m1", "新内容")).toBe(true);
  expect(calls.find((x) => x.cmd === "update_dm_message")!.args).toEqual({ msgId: "m1", content: "新内容" });
  expect(await deleteMessage(k, "m1")).toBe(true);
  expect(calls.find((x) => x.cmd === "delete_dm_message")!.args).toEqual({ msgId: "m1" });
  expect(calls.some((x) => ["update_message", "delete_message"].includes(x.cmd))).toBe(false);
  expect(session.messages[k].map((m) => m.id)).toEqual(["d1"]);
  onEvent(sysEv("private_message_deleted", { id: "1", code: CODE_A, rong_id: "m1", author_id: 1 }));
  onEvent(pmStr(CODE_A, "m1", 2, "me"));
  expect(session.messages[k].map((m) => m.id)).toEqual(["d1"]);
});

test("私信回应走私信接口；本端回应后的重复事件与他人事件按用户去重", async () => {
  await setupDmA(openDm, selectDm);
  const k = dmKey(CODE_A);
  expect(await toggleReaction(k, "d1", { id: "👍", name: "👍" })).toBe(true);
  expect(calls.find((x) => x.cmd === "dm_reaction")!.args).toEqual({ msgId: "d1", emoji: "👍", add: true });
  expect(calls.some((x) => x.cmd === "reaction")).toBe(false);
  const ev = (type: string, user: number) => sysEv(type, { code: CODE_A, rong_id: "d1", emoji: { id: "👍", name: "👍" }, user_id: user });
  onEvent({ ...ev("private_add_reaction", 0), content: JSON.stringify({ type: "private_add_reaction", body: { code: CODE_A, rong_id: "d1", emoji: { id: "👍", name: "👍" }, user_id: "me" } }) });
  onEvent(ev("private_add_reaction", 7));
  onEvent(ev("private_add_reaction", 7));
  expect(session.messages[k][0].reactions).toMatchObject([{ id: "👍", count: 2, me: true }]);
  onEvent(ev("private_delete_reaction", 7));
  onEvent(ev("private_delete_reaction", 7));
  expect(session.messages[k][0].reactions).toMatchObject([{ count: 1 }]);
  auto.dm_reaction = () => Promise.reject({ kind: "rejected", message: "消息已删除" });
  expect(await toggleReaction(k, "d1", { id: "❤", name: "❤" })).toBe(false);
  expect(session.messages[k][0].reactions!.some((r) => r.id === "❤")).toBe(false);
});

test("对方编辑与删除事件按 code 与 rong_id 生效，重复事件幂等，不影响同 ID 频道", async () => {
  await setupDmA(openDm, selectDm);
  const k = dmKey(CODE_A);
  const up = sysEv("private_message_updated", { code: CODE_A, rong_id: "d1", type: 9, author_id: "u1", target_id: "me", content: "改过 **了**", updated_at: 99 });
  onEvent(up);
  onEvent(up);
  expect(session.messages[k][0]).toMatchObject({ content: "改过 **了**", updatedAt: 99 });
  onEvent(sysEv("private_message_updated", { code: CODE_A, rong_id: "m1", type: 9, content: "最后一条", updated_at: 100 }));
  expect(session.dms[0].preview).toBe("最后一条");
  onEvent(sysEv("private_message_deleted", { id: "1", code: CODE_A, rong_id: "d1", author_id: 1 }));
  onEvent(sysEv("private_message_deleted", { id: "1", code: CODE_A, rong_id: "d1", author_id: 1 }));
  expect(session.messages[k].map((m) => m.id)).toEqual(["m1"]);
});

test("推送 extra 为 JSON 字符串时正确路由并解析引用", async () => {
  await setupDmA(openDm, selectDm);
  onEvent(pmStr(CODE_A, "d3", 30, "u1", { quote: { id: "x", rong_id: "m1", type: 1, content: "m1", author: { id: "me", username: "me" } } }));
  const m = session.messages[dmKey(CODE_A)].find((x) => x.id === "d3")!;
  expect(m.quote).toMatchObject({ id: "m1", authorId: "me" });
  expect(session.dms[0].latestAt).toBe(30);
});

test("首次加载私信历史期间到达的删除、编辑与新消息不被迟到的旧页覆盖", async () => {
  auto.dm_chats = () => ({ items: [chat(CODE_A, "u1", 2)], page: 1, pageTotal: 1, total: 1 });
  openDm();
  await flush();
  hold.add("dm_messages");
  const p = selectDm(CODE_A);
  await flush();
  onEvent(sysEv("private_message_deleted", { id: "1", code: CODE_A, rong_id: "d1" }));
  onEvent(sysEv("private_message_updated", { code: CODE_A, rong_id: "d2", content: "新", updated_at: 5 }));
  onEvent(pmStr(CODE_A, "d4", 40));
  release("dm_messages", pg([dmMsg("d1", 1), dmMsg("d2", 2)]));
  await p;
  const list = session.messages[dmKey(CODE_A)];
  expect(list.map((m) => m.id)).toEqual(["d2", "d4"]);
  expect(list[0]).toMatchObject({ content: "新", updatedAt: 5 });
});

test("重连补拉：断线期间对方删除与编辑的消息以服务端为准", async () => {
  await setupDmA(openDm, selectDm, [dmMsg("d1", 1), dmMsg("d2", 2), dmMsg("d3", 3)]);
  auto.dm_messages = () => pg([dmMsg("d1", 1), { ...dmMsg("d3", 3), content: "改", updated_at: 9 }, dmMsg("d5", 5)]);
  onGatewayStatus({ state: "ready", kind: "rebuilt" });
  for (let i = 0; i < 6; i++) await flush();
  const list = session.messages[dmKey(CODE_A)];
  expect(list.map((m) => m.id)).toEqual(["d1", "d3", "d5"]);
  expect(list[1]).toMatchObject({ content: "改", updatedAt: 9 });
});

test("私信操作在退出登录后迟到返回不改变新会话；私信与频道的待发消息互不串", async () => {
  await setupDmA(openDm, selectDm);
  hold.add("send_direct");
  submit(DM, "旧账号");
  await flush();
  await logout();
  setSession({ phase: "ready", me: { id: "me", name: "me", online: true } });
  release("send_direct", { id: "late", code: CODE_A, createAt: 50 });
  await flush();
  expect(session.messages[dmKey(CODE_A)]).toBeUndefined();
  expect(session.outbox[dmKey(CODE_A)] ?? []).toEqual([]);
  expect(msgKey({ kind: "dm", chatId: CODE_A })).toBe(dmKey(CODE_A));
  expect(msgKey({ kind: "channel", guildId: "A", channelId: CODE_A })).toBe(CODE_A);
});

test("私信补偿删除末尾消息与完整空历史", async () => {
  await setupDmA(openDm, selectDm, [dmMsg("d1", 1), dmMsg("d2", 2)]);
  auto.dm_messages = () => pg([dmMsg("d1", 1)]);
  await loadDmHistory(CODE_A);
  expect(session.messages[dmKey(CODE_A)].map((m) => m.id)).toEqual(["d1"]);
  auto.dm_messages = () => pg([]);
  await loadDmHistory(CODE_A);
  expect(session.messages[dmKey(CODE_A)]).toEqual([]);
});

test("私信空历史补偿保留请求期间的新消息和编辑", async () => {
  await setupDmA(openDm, selectDm, [dmMsg("d1", 1), dmMsg("d2", 2)]);
  hold.add("dm_messages");
  const pendingHistory = loadDmHistory(CODE_A);
  onEvent(pm(CODE_A, "live", 3));
  onEvent(sysEv("private_message_updated", { code: CODE_A, rong_id: "d1", content: "changed", updated_at: 4 }));
  release("dm_messages", pg([]));
  await pendingHistory;
  expect(session.messages[dmKey(CODE_A)].map((m) => m.id)).toEqual(["d1", "live"]);
  expect(session.messages[dmKey(CODE_A)][0].content).toBe("changed");
});

test("私信有限历史页保留同毫秒边界消息", async () => {
  await setupDmA(openDm, selectDm, [dmMsg("boundary", 10), dmMsg("same-time", 10), dmMsg("gone", 20)]);
  auto.dm_messages = () => pg([dmMsg("boundary", 10), dmMsg("new", 30)], false);
  await loadDmHistory(CODE_A);
  expect(session.messages[dmKey(CODE_A)].map((m) => m.id)).toEqual(["boundary", "same-time", "new"]);
});

test("A-1 场景 2：接收端未打开私信会话时收到实时邀请及正反向编辑事件准确同步摘要并隔离双平台重置", async () => {
  const oopzCode = "01OOPZDM02";
  auto.dm_chats = ({ platform } = {}) =>
    platform === "oopz"
      ? { items: [{ ...chat(oopzCode, "ou2", 5, 0, "初值O"), platform: "oopz" }], page: 1, pageTotal: 1, total: 1 }
      : { items: [chat(CODE_A, "u1", 5, 0, "初值K")], page: 1, pageTotal: 1, total: 1 };
  auto.kook_invite_preview = ({ code }) => ({
    valid: true,
    expired: false,
    message: "",
    code,
    targetType: "text",
    guildId: "GK",
    guildName: code === "KInv1" ? "开黑服" : "二号服",
    guildIcon: "",
    defaultChannelId: "",
    channelId: "",
    channelName: "",
    channelType: 1,
    joined: false,
    inviterName: "",
    inviterAvatar: "",
  });
  auto.oopz_invite_detail = ({ code }) => ({
    valid: true,
    expired: false,
    code,
    itemType: "AREA",
    areaId: "GO",
    areaName: "来瓦域",
    areaAvatar: "",
    banner: "",
    desc: "",
    channelId: "",
    channelName: "",
    channelType: "",
  });
  setSession({ oopz: { uid: "oopz-me", pid: "1", name: "Me", avatar: "" } });
  await loadDms();

  onEvent({
    type: 1,
    channelType: "PERSON",
    fromUserId: "u1",
    toUserId: "me",
    msgId: "km-live-1",
    msgTimestamp: 100,
    content: JSON.stringify({
      content: "[https://kook.vip/KInv1](https://kook.vip/KInv1)",
      extra: { code: CODE_A, type: 9, author: { id: "u1", username: "u1" } },
    }),
  });
  await settle();
  expect(session.messages[dmKey(CODE_A)]).toBeUndefined();
  expect(session.dms.find((d) => d.code === CODE_A)?.preview).toBe("[服务器邀请] 开黑服");

  onEvent(sysEv("private_message_updated", { code: CODE_A, rong_id: "km-live-1", type: 9, content: "不打游戏了", updated_at: 110 }));
  await settle();
  expect(session.dms.find((d) => d.code === CODE_A)?.preview).toBe("不打游戏了");

  onEvent(
    sysEv("private_message_updated", {
      code: CODE_A,
      rong_id: "km-live-1",
      type: 9,
      content: "来新服 [https://kook.vip/KInv2](https://kook.vip/KInv2)",
      updated_at: 120,
    }),
  );
  await settle();
  expect(session.dms.find((d) => d.code === CODE_A)?.preview).toBe("[服务器邀请] 二号服");

  onEvent({
    platform: "oopz",
    channelType: "PERSON",
    type: "PRIVATE_MSG",
    fromUserId: "ou2",
    msgId: "om-live-1",
    msgTimestamp: 200,
    content: { content: "https://oopz.cn/i/OInv1", extra: { code: oopzCode, type: 1, author: { id: "ou2", username: "ou2" } } },
  });
  await settle();
  expect(session.messages[dmKey(oopzCode)]).toBeUndefined();
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("[域邀请] 来瓦域");

  await logoutKook();
  onEvent({
    platform: "oopz",
    type: "SYS_MSG",
    content: { type: "private_message_updated", body: { code: oopzCode, msg_id: "om-live-1", type: 1, content: "明天再玩", updated_at: 210 } },
  });
  await settle();
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("明天再玩");
});

test("A-1 场景 3：编辑非末尾早期私信消息不覆盖最新摘要，冷启动无跟踪快照时触发 loadDms 刷新", async () => {
  const codeCold = "c".repeat(32);
  auto.dm_chats = () => ({
    items: [
      chat(CODE_A, "u1", 20, 0, "最新消息不变"),
      chat(CODE_B, "u2", 5, 0, "旧B"),
      chat(codeCold, "u3", 15, 0, "[服务器邀请] 旧邀请"),
    ],
    page: 1,
    pageTotal: 1,
    total: 3,
  });
  auto.dm_messages = () =>
    pg([
      { ...dmMsg("d-early", 1, "me"), type: 9, content: "早期文字" },
      { ...dmMsg("d-latest", 20, "me"), type: 9, content: "最新消息不变" },
    ]);
  auto.update_dm_message = () => null;
  auto.kook_invite_preview = ({ code }) => ({
    valid: true,
    expired: false,
    message: "",
    code,
    targetType: "text",
    guildId: "GE",
    guildName: "早期服",
    guildIcon: "",
    defaultChannelId: "",
    channelId: "",
    channelName: "",
    channelType: 1,
    joined: false,
    inviterName: "",
    inviterAvatar: "",
  });

  openDm();
  await settle();
  await selectDm(CODE_A);

  expect(await editMessage(dmKey(CODE_A), "d-early", "https://kook.vip/EarlyInv")).toBe(true);
  await settle();
  expect(session.messages[dmKey(CODE_A)]?.[0]?.embeds?.[0]).toMatchObject({ t: "kook-invite", name: "早期服" });
  expect(session.dms.find((d) => d.code === CODE_A)?.preview).toBe("最新消息不变");

  onEvent(sysEv("private_message_updated", { code: CODE_A, rong_id: "d-early", type: 9, content: "又改早期", updated_at: 30 }));
  expect(session.dms.find((d) => d.code === CODE_A)?.preview).toBe("最新消息不变");

  onEvent(pmStr(CODE_B, "b-latest", 50, "u2"));
  await settle();
  calls.length = 0;
  onEvent(sysEv("private_message_updated", { code: CODE_B, rong_id: "b-older", type: 9, content: "旧消息修改", updated_at: 55 }));
  await settle();
  expect(session.dms.find((d) => d.code === CODE_B)?.preview).toBe("b-latest");
  expect(calls.some((c) => c.cmd === "dm_chats")).toBe(false);

  auto.dm_chats = () => ({
    items: [
      chat(CODE_A, "u1", 20, 0, "最新消息不变"),
      chat(CODE_B, "u2", 50, 0, "b-latest"),
      chat(codeCold, "u3", 15, 0, "服务端新摘要"),
    ],
    page: 1,
    pageTotal: 1,
    total: 3,
  });
  onEvent(sysEv("private_message_updated", { code: codeCold, rong_id: "cold-1", type: 9, content: "服务端新摘要", updated_at: 99 }));
  await settle();
  expect(calls.some((c) => c.cmd === "dm_chats")).toBe(true);
  expect(session.dms.find((d) => d.code === codeCold)?.preview).toBe("服务端新摘要");
});

test("R7-C2-1：OOPZ 私信撤回最新消息回退摘要且不拉旧会话，现存末尾后续编辑继续同步；KOOK 毫秒消息删除对齐服务端", async () => {
  await logout();
  const oopzCode = "01OOPZDEL1";
  let seq = 0;
  setupOopzAuto(0, {
    dm_chats: ({ platform } = {}) =>
      platform === "oopz"
        ? { items: [{ ...chat(oopzCode, "ou2", 200, 0, "[域邀请] 残留旧值"), platform: "oopz" }], page: 1, pageTotal: 1, total: 1 }
        : { items: [], page: 1, pageTotal: 1, total: 0 },
    dm_messages: () => pg([]),
    send_direct: () => {
      seq++;
      return { id: `om-${seq}`, code: oopzCode, createAt: seq * 100, rawTimestamp: `${seq * 100}000` };
    },
    delete_dm_message: () => null,
    update_dm_message: () => null,
    oopz_invite_detail: ({ code }) => ({
      valid: true,
      expired: false,
      code,
      itemType: "AREA",
      areaId: `a-${code}`,
      areaName: code === "DelInv" ? "待撤回域" : "重编新域",
      areaAvatar: "",
      banner: "",
      desc: "",
      channelId: "",
      channelName: "",
      channelType: "",
    }),
  });
  setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
  await enterWorkspace();
  await loadDms();
  await selectDm(oopzCode);

  expect(send(ui.target, "第一条文字")).toBe(true);
  await settle();
  expect(send(ui.target, "https://oopz.cn/i/DelInv")).toBe(true);
  await settle();
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("[域邀请] 待撤回域");

  calls.length = 0;
  expect(await deleteMessage(dmKey(oopzCode), "om-2")).toBe(true);
  onEvent({ platform: "oopz", type: "SYS_MSG", content: { type: "private_message_deleted", body: { code: oopzCode, msg_id: "om-2" } } });
  await settle();
  expect(calls.some((c) => c.cmd === "dm_chats")).toBe(false);
  expect(session.dms.find((d) => d.code === oopzCode)).toMatchObject({ preview: "第一条文字", latestAt: 100 });

  expect(await editMessage(dmKey(oopzCode), "om-1", "改后文字")).toBe(true);
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("改后文字");
  expect(await editMessage(dmKey(oopzCode), "om-1", "https://oopz.cn/i/ReInv")).toBe(true);
  await settle();
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("[域邀请] 重编新域");

  await resetKookSession(logout, setSession);
  await logoutOopz().catch(() => {});
  auto.dm_chats = () => ({ items: [chat(CODE_A, "u1", 1000, 0, "旧K")], page: 1, pageTotal: 1, total: 1 });
  auto.kook_invite_preview = ({ code }) => ({
    valid: true, expired: false, message: "", code, targetType: "text", guildId: "GK", guildName: "毫秒服",
    guildIcon: "", defaultChannelId: "", channelId: "", channelName: "", channelType: 1, joined: false, inviterName: "", inviterAvatar: "",
  });
  await loadDms();
  onEvent({
    type: 1, channelType: "PERSON", fromUserId: "u1", toUserId: "me", msgId: "km-ms", msgTimestamp: 1796528398591,
    content: JSON.stringify({ content: "[https://kook.vip/MsInv](https://kook.vip/MsInv)", extra: { code: CODE_A, type: 9, author: { id: "u1", username: "u1" } } }),
  });
  await settle();
  expect(session.dms.find((d) => d.code === CODE_A)?.preview).toBe("[服务器邀请] 毫秒服");

  auto.dm_chats = () => ({ items: [chat(CODE_A, "u1", 1796528398000, 0, "已删除")], page: 1, pageTotal: 1, total: 1 });
  onEvent(sysEv("private_message_deleted", { code: CODE_A, rong_id: "km-ms" }));
  await settle();
  expect(session.dms.find((d) => d.code === CODE_A)).toMatchObject({ preview: "已删除", latestAt: 1796528398000 });
  auto.dm_messages = () => pg([{ ...dmMsg("km-early", 1000, "u1"), type: 9, content: "早期" }]);
  await selectDm(CODE_A);
  onEvent(sysEv("private_message_updated", { code: CODE_A, rong_id: "km-early", type: 9, content: "早期改后", updated_at: 2000 }));
  expect(session.dms.find((d) => d.code === CODE_A)?.preview).toBe("早期改后");
});
