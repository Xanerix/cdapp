import { beforeEach, expect, test } from "bun:test";
import { unwrapKookAutoLinks } from "../../lib/inviteLink";
import {
  access,
  auto,
  calls,
  hist,
  installSessionMocks,
  pg,
  raw,
  resetKookSession,
  settle,
  setupOopzAuto,
} from "./helpers/sessionFixture";

installSessionMocks();

const {
  dmKey,
  editMessage,
  enterWorkspace,
  jumpTo,
  loadDmHistory,
  loadDmOlder,
  loadHistory,
  loadNewer,
  loadOlder,
  logout,
  logoutOopz,
  onEvent,
  selectGuild,
  session,
  setOopzSession,
  setSession,
  verify,
} = await import("../session");
const { onUpdated } = await import("../session/edit");
const { ui, setUi } = await import("../ui");
const {
  closeInviteModals,
  hasInviteOverlayOpen,
  navigateToInvitedTarget,
  openInviteModal,
  resetInviteModals,
} = await import("../invite");
const { getCachedInvite, seedKookInviteCache } = await import("../inviteCache");

beforeEach(async () => {
  await resetKookSession(logout, setSession);
  resetInviteModals();
  await logoutOopz().catch(() => {});
  calls.length = 0;
});

test("A-03: KOOK 消息编辑回显去包装后原样回车为 no-op，修改保存重包装且失败精确回滚", async () => {
  const wire0 = "欢迎 [https://kook.vip/6iH7o0](https://kook.vip/6iH7o0) 加入";
  auto.messages = () =>
    pg([hist("m-edit-kook", 10, { type: 9, content: wire0, author: { id: "me", username: "me" } })]);
  await selectGuild("A");
  calls.length = 0;

  const editorInitial = unwrapKookAutoLinks(wire0);
  expect(editorInitial).toBe("欢迎 https://kook.vip/6iH7o0 加入");
  expect(await editMessage("A-t1", "m-edit-kook", editorInitial)).toBe(true);
  expect(calls.filter((c) => c.cmd === "update_message").length).toBe(0);

  auto.update_message = () => {
    throw { kind: "rejected", message: "服务忙" };
  };
  expect(
    await editMessage(
      "A-t1",
      "m-edit-kook",
      "改看 https://en.wikipedia.org/wiki/Foo_(bar)",
    ),
  ).toBe(false);
  expect(session.messages["A-t1"]?.[0]?.content).toBe(wire0);

  auto.update_message = () => null;
  calls.length = 0;
  expect(
    await editMessage(
      "A-t1",
      "m-edit-kook",
      "改看 https://en.wikipedia.org/wiki/Foo_(bar)",
    ),
  ).toBe(true);
  const expectedWire =
    "改看 [https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_\\(bar\\))";
  expect(calls.find((c) => c.cmd === "update_message")?.args.content).toBe(expectedWire);
  expect(session.messages["A-t1"]?.[0]?.content).toBe(expectedWire);
});

test("A-04: closeInviteModals 仅关闭弹窗而不清空 inviteCache，resetInviteModals 同时清空缓存", () => {
  seedKookInviteCache({
    valid: true,
    expired: false,
    message: "",
    code: "Keep01",
    targetType: "text",
    guildId: "A",
    guildName: "缓存服",
    guildIcon: "",
    defaultChannelId: "",
    channelId: "",
    channelName: "",
    channelType: 1,
    joined: true,
    inviterName: "",
    inviterAvatar: "",
  });
  openInviteModal({ platform: "kook", guildId: "A", guildName: "缓存服" });
  expect(hasInviteOverlayOpen()).toBe(true);

  closeInviteModals();
  expect(hasInviteOverlayOpen()).toBe(false);
  expect(getCachedInvite("kook", "Keep01")?.name).toBe("缓存服");

  openInviteModal({ platform: "kook", guildId: "A", guildName: "缓存服" });
  resetInviteModals();
  expect(hasInviteOverlayOpen()).toBe(false);
  expect(getCachedInvite("kook", "Keep01")).toBeUndefined();
});

test("A-08: OOPZ 编辑帧携带空 embeds 数组或省略 embeds 时自动触发邀请卡片回填", async () => {
  await logout();
  setupOopzAuto(0, {
    oopz_invite_detail: ({ code }) => ({
      valid: true,
      expired: false,
      code,
      itemType: "AREA",
      areaId: "OA2",
      areaName: "编辑后回填域",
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
  await selectGuild("og1");

  onEvent({
    platform: "oopz",
    channelType: "GROUP",
    type: "CHANNEL_MSG",
    toUserId: "ot1",
    msgId: "om-1",
    msgTimestamp: 100,
    fromUserId: "oopz-me",
    content: { type: 1, content: "旧消息" },
    extra: { type: 1, author: { id: "oopz-me", username: "Me" } },
  });
  expect(session.messages["ot1"]?.[0]?.embeds).toBeUndefined();

  onUpdated("ot1", "om-1", {
    content: "来看看 https://oopz.cn/i/EdCode1",
    updated_at: 200,
    embeds: [],
  });
  await settle();
  expect(session.messages["ot1"]?.[0]?.embeds?.[0]).toMatchObject({
    t: "oopz-invite",
    code: "EdCode1",
    name: "编辑后回填域",
  });
});

test("A-09: 频道历史、翻页、跳转、私信历史与发送校验全链路接入 hydrateChannelInviteEmbeds", async () => {
  const previewOf = (code: string) => ({
    valid: true,
    expired: false,
    message: "",
    code,
    targetType: "text",
    guildId: "G",
    guildName: `服-${code}`,
    guildIcon: "",
    defaultChannelId: "",
    channelId: "",
    channelName: "",
    channelType: 1,
    joined: false,
    inviterName: "",
    inviterAvatar: "",
  });
  auto.kook_invite_preview = ({ code }) => previewOf(code);

  auto.messages = ({ before }) => {
    if (!before) {
      return {
        items: [hist("h-latest", 20, { type: 9, content: "https://kook.vip/Hist01" })],
        end: false,
      };
    }
    return {
      items: [hist("h-older", 10, { type: 9, content: "https://kook.vip/Older1" })],
      end: true,
    };
  };

  await selectGuild("A");
  await settle();
  expect(session.messages["A-t1"]?.find((m) => m.id === "h-latest")?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "Hist01",
    name: "服-Hist01",
  });

  await loadOlder("A-t1");
  await settle();
  expect(session.messages["A-t1"]?.find((m) => m.id === "h-older")?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "Older1",
  });

  auto.messages = () =>
    pg([
      hist("h-older", 10, { type: 9, content: "https://kook.vip/Older1" }),
      hist("h-latest", 20, { type: 9, content: "https://kook.vip/Hist01" }),
      hist("h-refresh", 30, { type: 9, content: "https://kook.vip/Refr01" }),
    ]);
  await loadHistory("A-t1");
  await settle();
  expect(session.messages["A-t1"]?.find((m) => m.id === "h-refresh")?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "Refr01",
  });

  setSession("history", "A-t1", { end: false, loading: false, failed: false, newer: true });
  auto.messages_after = () => ({
    items: [hist("h-newer", 40, { type: 9, content: "https://kook.vip/Newr01" })],
    end: true,
  });
  await loadNewer("A-t1");
  await settle();
  expect(session.messages["A-t1"]?.find((m) => m.id === "h-newer")?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "Newr01",
  });

  auto.locate_message = () => ({ channelId: "A-t1" });
  auto.messages_after = () => ({
    items: [hist("h-jump-after", 6, { type: 9, content: "https://kook.vip/JmpA01" })],
    end: false,
  });
  auto.messages = () => ({
    items: [hist("h-jump", 5, { type: 9, content: "https://kook.vip/Jump01" })],
    end: true,
  });
  setUi({ view: "A", target: { kind: "channel", guildId: "A", channelId: "A-t1" } });
  expect(await jumpTo("A-t1", "h-jump")).toBe("shown");
  await settle();
  expect(session.messages["A-t1"]?.find((m) => m.id === "h-jump")?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "Jump01",
  });

  setSession("history", "A-t1", { end: false, loading: false, failed: false, newer: true });
  setSession("messages", "A-t1", [
    {
      id: "h-verify",
      author: "me",
      createAt: 50,
      time: "",
      short: "",
      type: 9,
      content: "https://kook.vip/Verf01",
    },
  ]);
  setSession("outbox", "A-t1", [
    {
      localId: "loc-1",
      channelId: "A-t1",
      text: "https://kook.vip/Verf01",
      createAt: 50,
      status: "uncertain",
    },
  ]);
  auto.messages = () =>
    pg([hist("h-verify", 50, { type: 9, content: "https://kook.vip/Verf01" })]);
  await verify("A-t1", "loc-1");
  await settle();
  expect(session.messages["A-t1"]?.[0]?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "Verf01",
  });

  setSession("dms", [
    {
      code: "dm1",
      platform: "kook",
      target: {
        id: "u2",
        username: "u2",
        nickname: "",
        identifyNum: "1",
        avatar: "",
        online: true,
        bot: false,
        system: false,
      },
      preview: "",
      latestAt: 100,
      readAt: 100,
      unread: 0,
    },
  ]);
  auto.dm_messages = ({ before }) =>
    before
      ? { items: [hist("dm-old", 80, { type: 9, content: "https://kook.vip/DmOld1" })], end: true }
      : { items: [hist("dm-new", 90, { type: 9, content: "https://kook.vip/DmNew1" })], end: false };
  await loadDmHistory("dm1");
  await settle();
  expect(session.messages[dmKey("dm1")]?.find((m) => m.id === "dm-new")?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "DmNew1",
  });
  await loadDmOlder("dm1");
  await settle();
  expect(session.messages[dmKey("dm1")]?.find((m) => m.id === "dm-old")?.embeds?.[0]).toMatchObject({
    t: "kook-invite",
    code: "DmOld1",
  });
});

test("A-12: navigateToInvitedTarget 对文章频道仅切服务器不选中非聊天频道", async () => {
  auto.guilds = () => [{ id: "G-art", name: "社区服", icon: "" }];
  auto.guild_folders = () => [];
  auto.channels = () => [
    raw("c-hall", "大厅", 1),
    { ...raw("c-art", "版规帖", 4), type: 4 },
  ];
  auto.guild_access = ({ guildId }) =>
    access(guildId, { everyone: (1 << 11) | (1 << 12) });
  auto.messages = () => ({ items: [], end: true });

  await navigateToInvitedTarget({
    platform: "kook",
    guildId: "G-art",
    channelId: "c-art",
    isVoice: false,
    refreshGuildsFirst: true,
  });
  expect(ui.view).toBe("G-art");
  expect(ui.target).toEqual({ kind: "channel", guildId: "G-art", channelId: "c-hall" });
});
