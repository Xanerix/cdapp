import { beforeEach, expect, test } from "bun:test";
import {
  auto,
  calls,
  chat,
  dmMsg,
  hold,
  installSessionMocks,
  pending,
  pg,
  release,
  resetKookSession,
  settle,
  setupOopzAuto,
} from "./helpers/sessionFixture";

installSessionMocks();

const {
  dmKey,
  editMessage,
  enterWorkspace,
  logout,
  logoutOopz,
  onEvent,
  plainContent,
  selectDm,
  selectGuild,
  send,
  session,
  setOopzSession,
  setSession,
} = await import("../session");
const { ui } = await import("../ui");
const { resetInviteModals } = await import("../invite");
const {
  INVITE_CACHE_MAX,
  INVITE_CACHE_TTL_MS,
  INVITE_MAX_CONCURRENCY,
  getCachedInvite,
  markInviteExpired,
  resolveInviteMeta,
  setInviteCacheClock,
} = await import("../inviteCache");

let fakeNow = 1_000_000;

beforeEach(async () => {
  fakeNow = 1_000_000;
  setInviteCacheClock(() => fakeNow);
  await resetKookSession(logout, setSession);
  resetInviteModals();
  await logoutOopz().catch(() => {});
  calls.length = 0;
});

test("KOOK 发送裸邀请链接自动封装为 [url](url)，且同 ID 网关消息到达时合并 embeds", async () => {
  await selectGuild("A");
  hold.add("kook_invite_preview");
  auto.send_message = () => ({ msg_id: "m-inv-1", msg_timestamp: 100 });

  expect(send(ui.target, "快来 https://kook.vip/6iH7o0，集合")).toBe(true);
  await settle();

  const sendCall = calls.find((c) => c.cmd === "send_message")!;
  expect(sendCall.args.content).toBe(
    "快来 [https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)，集合",
  );
  expect(session.messages["A-t1"]?.[0]?.embeds).toBeUndefined();

  onEvent({
    type: "CHANNEL_MSG",
    msgId: "m-inv-1",
    toUserId: "A-t1",
    msgTimestamp: 100,
    content: JSON.stringify({
      content: "快来 [https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)，集合",
    }),
    extra: JSON.stringify({
      type: 9,
      author: { id: "me", username: "me" },
      embeds: [
        {
          type: "invite",
          code: "6iH7o0",
          expireTime: 500,
          data: {
            type: "article",
            name: "测试服",
            channel_type: 4,
            channel_name: "公告帖",
            online_count: "8",
            members_count: "30",
          },
        },
      ],
    }),
  });

  const msg = session.messages["A-t1"]?.[0];
  expect(msg?.embeds).toEqual([
    {
      t: "kook-invite",
      code: "6iH7o0",
      url: "https://kook.top/6iH7o0",
      name: "测试服",
      channelName: "公告帖",
      channelType: "article",
      icon: null,
      onlineCount: 8,
      memberCount: 30,
      inviter: "",
      expired: false,
    },
  ]);

  release("kook_invite_preview", {
    valid: true,
    expired: false,
    message: "",
    code: "6iH7o0",
    targetType: "article",
    guildId: "A",
    guildName: "测试服",
    guildIcon: "",
    defaultChannelId: "",
    channelId: "ch-art",
    channelName: "公告帖",
    channelType: 4,
    onlineCount: 9,
    memberCount: 31,
    joined: true,
    inviterName: "me",
    inviterAvatar: "",
  });
  await settle();
});

test("当消息含邀请链接但无 embeds 时，自动经 inviteCache 回填邀请卡片", async () => {
  await selectGuild("A");
  auto.kook_invite_preview = ({ code }) => ({
    valid: true,
    expired: false,
    message: "",
    code,
    targetType: "voice",
    guildId: "G9",
    guildName: "回填服",
    guildIcon: "https://img.kookapp.cn/g9.png",
    defaultChannelId: "",
    channelId: "v9",
    channelName: "语音房",
    channelType: 2,
    onlineCount: 4,
    memberCount: 12,
    joined: false,
    inviterName: "Alice",
    inviterAvatar: "",
  });

  onEvent({
    type: "CHANNEL_MSG",
    msgId: "m-bare-1",
    toUserId: "A-t1",
    msgTimestamp: 200,
    content: JSON.stringify({ content: "https://kook.top/Fill01" }),
    extra: JSON.stringify({
      type: 9,
      author: { id: "u2", username: "Alice" },
    }),
  });

  await settle();
  const msg = session.messages["A-t1"]?.find((x) => x.id === "m-bare-1");
  expect(msg?.embeds).toEqual([
    {
      t: "kook-invite",
      code: "Fill01",
      url: "https://kook.vip/Fill01",
      name: "回填服",
      channelName: "语音房",
      channelType: "voice",
      icon: "https://img.kookapp.cn/g9.png",
      onlineCount: 4,
      memberCount: 12,
      inviter: "Alice",
      expired: false,
    },
  ]);
});

test("plainContent 对 KOOK 与 OOPZ 邀请卡片及单独邀请链接执行摘要脱敏", () => {
  expect(plainContent(1, "https://oopz.cn/i/QU4dGZ", undefined, undefined, { oopz: true })).toBe(
    "[域邀请]",
  );
  expect(plainContent(1, "oopz://oopz.vip/s/Ab_9", undefined, undefined, { oopz: true })).toBe(
    "[域邀请]",
  );
  expect(plainContent(9, "https://kook.vip/6iH7o0")).toBe("[服务器邀请]");
  expect(
    plainContent(9, "[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)"),
  ).toBe("[服务器邀请]");

  expect(
    plainContent(1, "https://oopz.cn/i/QU4dGZ", undefined, undefined, {
      oopz: true,
      embeds: [
        {
          t: "oopz-invite",
          code: "QU4dGZ",
          url: "https://oopz.cn/i/QU4dGZ",
          name: "来瓦杯",
          avatar: null,
          expired: false,
        },
      ],
    }),
  ).toBe("[域邀请] 来瓦杯");

  expect(
    plainContent(9, "[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)", undefined, undefined, {
      embeds: [
        {
          t: "kook-invite",
          code: "6iH7o0",
          url: "https://kook.top/6iH7o0",
          name: "开黑基地",
          icon: null,
          inviter: "me",
          expired: false,
        },
      ],
    }),
  ).toBe("[服务器邀请] 开黑基地");
});

test("inviteCache 支持 inflight 去重、并发上限、TTL 过期重拉、容量淘汰、网络容错与作废同步", async () => {
  hold.add("kook_invite_preview");

  const p1 = resolveInviteMeta("kook", "Dup01");
  const p2 = resolveInviteMeta("kook", "Dup01");
  await settle();
  expect(pending.filter((x) => x.cmd === "kook_invite_preview").length).toBe(1);
  release("kook_invite_preview", {
    valid: true,
    expired: false,
    message: "",
    code: "Dup01",
    targetType: "text",
    guildId: "G1",
    guildName: "去重服",
    guildIcon: "",
    defaultChannelId: "",
    channelId: "",
    channelName: "",
    channelType: 1,
    onlineCount: 3,
    memberCount: 10,
    joined: false,
    inviterName: "",
    inviterAvatar: "",
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1?.name).toBe("去重服");
  expect(r2?.name).toBe("去重服");

  calls.length = 0;
  const cachedHit = await resolveInviteMeta("kook", "Dup01");
  expect(cachedHit?.onlineCount).toBe(3);
  expect(calls.filter((c) => c.cmd === "kook_invite_preview").length).toBe(0);

  const batchTasks = ["C1", "C2", "C3", "C4", "C5"].map((c) => resolveInviteMeta("kook", c));
  await settle();
  expect(pending.filter((x) => x.cmd === "kook_invite_preview").length).toBe(
    INVITE_MAX_CONCURRENCY,
  );
  while (pending.some((x) => x.cmd === "kook_invite_preview")) {
    const nextCode = pending.find((x) => x.cmd === "kook_invite_preview")!.args.code;
    release(
      "kook_invite_preview",
      {
        valid: true,
        expired: false,
        message: "",
        code: nextCode,
        targetType: "text",
        guildId: "G1",
        guildName: `服-${nextCode}`,
        guildIcon: "",
        defaultChannelId: "",
        channelId: "",
        channelName: "",
        channelType: 1,
        joined: false,
        inviterName: "",
        inviterAvatar: "",
      },
      (a) => a.code === nextCode,
    );
    await settle();
  }
  await Promise.all(batchTasks);
  hold.delete("kook_invite_preview");

  fakeNow += INVITE_CACHE_TTL_MS + 10;
  auto.kook_invite_preview = () => {
    throw new Error("network down");
  };
  const fallback = await resolveInviteMeta("kook", "Dup01");
  expect(fallback?.expired).toBe(false);
  expect(fallback?.name).toBe("去重服");

  markInviteExpired("kook", "Dup01");
  expect(getCachedInvite("kook", "Dup01")?.expired).toBe(true);
  expect(getCachedInvite("kook", "Dup01")?.name).toBe("去重服");

  auto.kook_invite_preview = ({ code }) => ({
    valid: true,
    expired: false,
    message: "",
    code,
    targetType: "text",
    guildId: "G",
    guildName: code,
    guildIcon: "",
    defaultChannelId: "",
    channelId: "",
    channelName: "",
    channelType: 1,
    joined: false,
    inviterName: "",
    inviterAvatar: "",
  });
  for (let i = 0; i < INVITE_CACHE_MAX + 5; i++) {
    await resolveInviteMeta("kook", `Cap_${i}`);
  }
  expect(getCachedInvite("kook", "Cap_0")).toBeUndefined();
  expect(getCachedInvite("kook", `Cap_${INVITE_CACHE_MAX + 4}`)?.name).toBe(
    `Cap_${INVITE_CACHE_MAX + 4}`,
  );
});

test("A-1 场景 1：OOPZ 私信发送端编辑最新邀请消息为普通文字或新邀请链接时同步更新左侧摘要", async () => {
  await logout();
  const oopzCode = "01OOPZDM01";
  setupOopzAuto(0, {
    dm_chats: ({ platform } = {}) =>
      platform === "oopz"
        ? {
            items: [{ ...chat(oopzCode, "ou2", 10, 0, "旧摘要"), platform: "oopz" }],
            page: 1,
            pageTotal: 1,
            total: 1,
          }
        : { items: [], page: 1, pageTotal: 1, total: 0 },
    dm_messages: () => pg([{ ...dmMsg("om-early", 10, "ou2"), platform: "oopz" }]),
    send_direct: () => ({ id: "om-send-1", code: oopzCode, createAt: 50, rawTimestamp: "50000" }),
    update_dm_message: () => null,
    oopz_invite_detail: ({ code }) => ({
      valid: true,
      expired: false,
      code,
      itemType: "AREA",
      areaId: `area-${code}`,
      areaName: code === "InvA" ? "初始域" : "更新后新域",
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
  await selectDm(oopzCode);

  expect(send(ui.target, "https://oopz.cn/i/InvA")).toBe(true);
  await settle();
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("[域邀请] 初始域");

  expect(await editMessage(dmKey(oopzCode), "om-send-1", "普通私信文字")).toBe(true);
  await settle();
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("普通私信文字");
  expect(session.messages[dmKey(oopzCode)]?.find((m) => m.id === "om-send-1")?.embeds).toBeUndefined();

  expect(await editMessage(dmKey(oopzCode), "om-send-1", "换个群 https://oopz.cn/i/InvB")).toBe(true);
  await settle();
  expect(session.dms.find((d) => d.code === oopzCode)?.preview).toBe("[域邀请] 更新后新域");
});
