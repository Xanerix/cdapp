import { beforeEach, expect, test } from "bun:test";
import type { UserProfileDto } from "../../lib/api";
import { Perm } from "../../lib/perms";
import {
  access,
  auto,
  calls,
  flush,
  installSessionMocks,
  raw,
  resetKookSession,
  settle,
} from "./helpers/sessionFixture";

installSessionMocks();

const {
  channelCapsIn,
  dmKey,
  expire,
  expireOopz,
  logout,
  logoutKook,
  logoutOopz,
  openPlatformLogin,
  session,
  setOopzSession,
  setSession,
} = await import("../session");
const { ui, setUi, DM_VIEW } = await import("../ui");
const {
  canInviteUser,
  canMessageUser,
  isUserLocallyKnownInGuild,
  openUserCard,
  resetUserCard,
} = await import("../userCard");
const {
  hasInviteOverlayOpen,
  inviteStore,
  navigateToInvitedTarget,
  openInviteManageModal,
  openInviteModal,
  openInvitePreviewModal,
  resetInviteModals,
  sendOopzDirectInvite,
  tryOpenInviteLink,
} = await import("../invite");
const { getCachedInvite, seedKookInviteCache, seedOopzInviteCache } = await import("../inviteCache");
const {
  canChannelHoverInvite,
  hasKookMenuActions,
  hasOopzMenuActions,
} = await import("../../lib/channelMenuGates");

const ANCHOR = { left: 100, top: 100, right: 220, bottom: 132, width: 120, height: 32 };

function sampleProfile(overrides: Partial<UserProfileDto> = {}): UserProfileDto {
  return {
    id: "u2",
    platform: "kook",
    username: "bob",
    nickname: "鲍勃",
    identifyNum: "1234",
    publicId: "#1234",
    avatar: "",
    online: true,
    guild: null,
    ...overrides,
  };
}

beforeEach(async () => {
  await resetKookSession(logout, setSession);
  resetUserCard();
  resetInviteModals();
  await logoutOopz().catch(() => {});
  calls.length = 0;
});

test("tryOpenInviteLink 仅在目标平台已登录时拦截为应用内预览弹窗", async () => {
  expect(tryOpenInviteLink("https://kook.vip/6iH7o0")).toBe(true);
  expect(inviteStore.previewModal).toEqual({
    platform: "kook",
    code: "6iH7o0",
    url: "https://kook.vip/6iH7o0",
  });

  resetInviteModals();
  expect(tryOpenInviteLink("https://oopz.cn/i/QU4dGZ")).toBe(false);
  expect(inviteStore.previewModal).toBeNull();

  auto.guilds = () => [];
  auto.unread = () => [];
  await setOopzSession({ uid: "oopz-me", pid: "888", name: "OopzMe", avatar: "" });
  expect(tryOpenInviteLink("oopz://oopz.vip/s/QU4dGZ")).toBe(true);
  expect(inviteStore.previewModal).toEqual({
    platform: "oopz",
    code: "QU4dGZ",
    url: "https://oopz.cn/s/QU4dGZ",
  });
});

test("sendOopzDirectInvite 同步左侧私信摘要并在已加载会话中追加卡片消息而不污染未加载历史", async () => {
  auto.guilds = () => [];
  auto.unread = () => [];
  await setOopzSession({ uid: "oopz-me", pid: "888", name: "OopzMe", avatar: "" });
  calls.length = 0;

  auto.oopz_invite_generate = ({ channel }) => ({
    url: `https://oopz.cn/i/${channel ? "CHCODE" : "ARCODE"}`,
    code: channel ? "CHCODE" : "ARCODE",
  });
  auto.oopz_invite_detail = ({ code }) => ({
    valid: true,
    expired: false,
    code,
    itemType: "TEXT_CHANNEL",
    areaId: "area-1",
    areaName: "来瓦杯",
    areaAvatar: "https://areacdn.oopz.cn/a.webp",
    banner: "",
    desc: "",
    channelId: "ch-1",
    channelName: "综合文字",
    channelType: "TEXT",
    onlineCount: 5,
    memberCount: 20,
  });
  auto.open_dm = ({ userId }) => ({
    code: `dm-${userId}`,
    platform: "oopz",
    target: {
      id: userId,
      username: "好友甲",
      nickname: "好友甲",
      identifyNum: "9001",
      avatar: "",
      online: true,
      bot: false,
      system: false,
    },
    preview: "",
    latestAt: 100,
    readAt: 100,
    unread: 0,
  });
  auto.send_direct = () => ({
    id: "1001",
    code: "dm-u9",
    createAt: 200,
    rawTimestamp: "200000",
  });

  const url = await sendOopzDirectInvite("area-1", "u9", "ch-1");
  expect(url).toBe("https://oopz.cn/i/CHCODE");
  expect(session.messages[dmKey("dm-u9")]).toBeUndefined();
  expect(session.dms.find((d) => d.code === "dm-u9")).toMatchObject({
    preview: "[域邀请]",
    latestAt: 200,
  });
  await settle();
  expect(session.messages[dmKey("dm-u9")]).toBeUndefined();
  expect(session.dms.find((d) => d.code === "dm-u9")?.preview).toBe("[域邀请] 来瓦杯");

  setSession("messages", dmKey("dm-u9"), []);
  auto.send_direct = () => ({
    id: "1002",
    code: "dm-u9",
    createAt: 300,
    rawTimestamp: "300000",
  });
  calls.length = 0;
  await sendOopzDirectInvite("area-1", "u9", "ch-1", url);
  await settle();
  expect(calls.some((c) => c.cmd === "oopz_invite_generate")).toBe(false);
  expect(calls.some((c) => c.cmd === "open_dm")).toBe(false);
  const list = session.messages[dmKey("dm-u9")]!;
  expect(list.length).toBe(1);
  expect(list[0]).toMatchObject({
    id: "1002",
    content: "https://oopz.cn/i/CHCODE",
    platform: "oopz",
  });
  expect(list[0]?.embeds?.[0]).toMatchObject({
    t: "oopz-invite",
    code: "CHCODE",
    name: "来瓦杯",
    channelName: "综合文字",
    channelType: "text",
  });
  expect(session.dms.find((d) => d.code === "dm-u9")?.preview).toBe("[域邀请] 来瓦杯");
});

test("navigateToInvitedTarget 支持文字频道直达且对语音频道严格遵守显式确认门控", async () => {
  auto.guilds = () => [{ id: "G2", name: "新服", icon: "" }];
  auto.guild_folders = () => [];
  auto.channels = () => [raw("c-text", "大厅", 1), raw("c-voice", "开黑", 2)];
  auto.guild_access = ({ guildId }) =>
    access(guildId, { everyone: (1 << 11) | (1 << 12) | (1 << 15) });
  auto.messages = () => ({ items: [], end: true });
  auto.voice_join = () => 1;

  await navigateToInvitedTarget({
    platform: "kook",
    guildId: "G2",
    channelId: "c-text",
    isVoice: false,
    refreshGuildsFirst: true,
  });
  expect(ui.view).toBe("G2");
  expect(ui.target).toEqual({ kind: "channel", guildId: "G2", channelId: "c-text" });
  expect(calls.some((c) => c.cmd === "voice_join")).toBe(false);

  await navigateToInvitedTarget({
    platform: "kook",
    guildId: "G2",
    channelId: "c-voice",
    isVoice: true,
    joinVoiceAfterSelect: false,
  });
  expect(calls.some((c) => c.cmd === "voice_join")).toBe(false);
});

test("canInviteUser 与 isUserLocallyKnownInGuild 遵守权限门控且零跨服请求判定本地成员态", async () => {
  auto.user_profile = ({ userId }) => sampleProfile({ id: userId });

  await openUserCard({ userId: "me", platform: "kook", anchor: ANCHOR });
  expect(canInviteUser()).toBe(false);

  auto.user_profile = () => sampleProfile({ id: "u-bot", bot: true });
  await openUserCard({ userId: "u-bot", platform: "kook", anchor: ANCHOR });
  expect(canInviteUser()).toBe(false);

  auto.user_profile = () =>
    sampleProfile({
      id: "u-ok",
      guild: { guildId: "A", inGuild: true, isOwner: false, roles: [] },
    });
  setSession("dms", [
    {
      code: "c1",
      platform: "kook",
      target: {
        id: "u-ok",
        username: "u-ok",
        nickname: "",
        identifyNum: "1",
        avatar: "",
        online: true,
        bot: false,
        system: false,
      },
      preview: "",
      latestAt: 1,
      readAt: 0,
      unread: 0,
    },
  ]);
  setUi({ view: DM_VIEW, target: { kind: "dm", chatId: "c1" } });
  await openUserCard({ userId: "u-ok", platform: "kook", anchor: ANCHOR, fromDmHeader: true });
  await flush();
  expect(canMessageUser()).toBe(false);
  expect(canInviteUser()).toBe(true);
  expect(isUserLocallyKnownInGuild("u-ok", "A")).toBe(true);
  expect(isUserLocallyKnownInGuild("u-ok", "B")).toBe(false);

  setSession("members", {
    key: "B:all",
    guildId: "B",
    channelId: "",
    items: [
      {
        id: "u-ok",
        username: "u-ok",
        nickname: "",
        identifyNum: "1",
        avatar: "",
        online: true,
        bot: false,
        roles: [],
        color: 0,
      },
    ],
    page: 1,
    pageTotal: 1,
    total: 1,
    online: 1,
    offline: 0,
    loading: false,
    failed: false,
  });
  expect(isUserLocallyKnownInGuild("u-ok", "B")).toBe(true);

  setSession("guilds", 2, "groups", [
    {
      id: "_0",
      name: "",
      loose: true,
      channels: [
        {
          id: "vc-e",
          name: "开黑",
          type: "voice",
          users: [{ id: "u-ok", name: "u-ok", online: true }],
        },
      ],
    },
  ]);
  expect(isUserLocallyKnownInGuild("u-ok", "gEmpty")).toBe(true);

  for (const gid of ["A", "B", "gEmpty"]) {
    setSession("access", gid, {
      status: "ready",
      data: access(gid, { everyone: Perm.VIEW }),
    });
  }
  expect(canInviteUser()).toBe(false);

  setSession("guilds", []);
  expect(canInviteUser()).toBe(false);
});

test("频道悬停邀请按钮开放无语音连接权限的语音频道与帖子频道", () => {
  setSession("access", "A", {
    status: "ready",
    data: access("A", { everyone: Perm.VIEW | Perm.CREATE_INVITE }),
  });
  const voiceCh = { id: "v1", name: "语音", type: "voice" as const };
  const voiceCaps = channelCapsIn("A", "kook", voiceCh);
  expect(voiceCaps?.canConnectVoice).toBe(false);
  expect(voiceCaps?.canCreateInvite).toBe(true);
  expect(canChannelHoverInvite(voiceCh, false, voiceCaps)).toBe(true);

  const articleCh = { id: "art1", name: "帖子", type: "unknown" as const, article: true };
  const articleCaps = channelCapsIn("A", "kook", articleCh);
  expect(articleCaps?.canCreateInvite).toBe(true);
  expect(canChannelHoverInvite(articleCh, false, articleCaps)).toBe(true);
  expect(canChannelHoverInvite(articleCh, true, articleCaps)).toBe(false);

  const realUnknown = { id: "unk1", name: "未知", type: "unknown" as const };
  const unkCaps = channelCapsIn("A", "kook", realUnknown);
  expect(canChannelHoverInvite(realUnknown, false, unkCaps)).toBe(false);
});

test("登录切换、单平台登出与会话失效精确清理对应邀请弹窗与缓存", async () => {
  auto.guilds = () => [{ id: "OA", name: "域A", icon: "" }];
  auto.unread = () => [];
  await setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });

  seedKookInviteCache({
    valid: true,
    expired: false,
    message: "",
    code: "K1",
    targetType: "text",
    guildId: "A",
    guildName: "服A",
    guildIcon: "",
    defaultChannelId: "",
    channelId: "",
    channelName: "",
    channelType: 1,
    joined: true,
    inviterName: "",
    inviterAvatar: "",
  });
  seedOopzInviteCache({
    valid: true,
    expired: false,
    code: "O1",
    itemType: "AREA",
    areaId: "OA",
    areaName: "域A",
    areaAvatar: "",
    banner: "",
    desc: "",
    channelId: "",
    channelName: "",
    channelType: "",
  });

  openInviteManageModal({ guildId: "A", guildName: "服A" });
  expect(hasInviteOverlayOpen()).toBe(true);
  await logoutKook();
  expect(inviteStore.manageModal).toBeNull();
  expect(getCachedInvite("kook", "K1")).toBeUndefined();
  expect(getCachedInvite("oopz", "O1")?.name).toBe("域A");

  openInvitePreviewModal({ platform: "oopz", code: "O1", url: "https://oopz.cn/i/O1" });
  expireOopz("签名过期");
  expect(inviteStore.previewModal).toBeNull();
  expect(getCachedInvite("oopz", "O1")).toBeUndefined();

  setSession({ phase: "ready", me: { id: "me", name: "me", online: true } });
  openInviteModal({ platform: "kook", guildId: "A", guildName: "服A" });
  openPlatformLogin("oopz");
  expect(hasInviteOverlayOpen()).toBe(false);

  setSession({ phase: "ready", me: { id: "me", name: "me", online: true } });
  openInviteModal({ platform: "kook", guildId: "A", guildName: "服A" });
  expire("令牌失效");
  expect(hasInviteOverlayOpen()).toBe(false);
});

test("菜单门控对仅拥有邀请或邀请管理权限的成员开放右键入口", async () => {
  setSession("access", "A", {
    status: "ready",
    data: access("A", { everyone: Perm.VIEW | Perm.CREATE_INVITE }),
  });
  expect(hasKookMenuActions({ kind: "guild", guildId: "A", name: "服A" })).toBe(true);
  expect(
    hasKookMenuActions({
      kind: "channel",
      guildId: "A",
      channel: { id: "c1", name: "文字", type: "text" },
    }),
  ).toBe(true);

  auto.guilds = () => [{ id: "OA", name: "域A", icon: "" }];
  auto.unread = () => [];
  await setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
  setSession("access", "OA", {
    status: "ready",
    data: {
      guildId: "OA",
      ownerId: "other",
      master: false,
      myRoles: [],
      roles: [],
      privilegeKeys: [],
    },
  });
  expect(hasOopzMenuActions({ kind: "guild", guildId: "OA", name: "域A" })).toBe(true);
  expect(
    hasOopzMenuActions({
      kind: "channel",
      guildId: "OA",
      channel: { id: "oc1", name: "综合", type: "text" },
    }),
  ).toBe(true);
});
