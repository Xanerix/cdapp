import { expect } from "bun:test";
import { Perm } from "../../../lib/perms";
import { mountDom } from "./inviteDomSuite";
import {
  access,
  auto,
  hold,
  installSessionMocks,
  raw,
  release,
  resetKookSession,
  settle,
} from "./sessionFixture";

installSessionMocks();

const { logout, logoutOopz, setOopzSession, setSession } = await import("../../session");
const { setVoice } = await import("../../voice");
const { inviteStore, resetInviteModals } = await import("../../invite");
const { modalForKookAction, modalForOopzAction } = await import(
  "../../../components/layout/sidebar/ChannelModals"
);
const { default: InviteModal } = await import(
  "../../../components/invite/InviteModal"
);
const { default: InviteModals } = await import(
  "../../../components/invite/InviteModals"
);
const { default: InvitePreviewModal } = await import(
  "../../../components/invite/InvitePreviewModal"
);
const { default: GuildFolderMenu } = await import(
  "../../../components/layout/guild/GuildFolderMenu"
);

export async function runInviteModalSuite() {
  await resetKookSession(logout, setSession);
  resetInviteModals();

  {
    auto.guilds = () => [];
    auto.unread = () => [];
    await setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
    auto.oopz_friends = () => [
      {
        id: "f1",
        username: "好友甲",
        nickname: "好友甲",
        identifyNum: "101",
        avatar: "",
        online: true,
      },
    ];
    hold.add("oopz_invite_generate");
    const oopzModal = mountDom(() =>
      InviteModal({
        spec: { platform: "oopz", guildId: "OA", guildName: "域A" },
        onClose: () => {},
      }),
    );
    await settle();
    const sendBtn = document.querySelector<HTMLButtonElement>(".inv-send-btn")!;
    expect(sendBtn.disabled).toBe(true);
    release("oopz_invite_generate", { url: "https://oopz.cn/i/Oopz01", code: "Oopz01" });
    await settle();
    expect(sendBtn.disabled).toBe(false);
    oopzModal.cleanup();
    hold.delete("oopz_invite_generate");
    await logoutOopz().catch(() => {});

    setSession("dms", [
      {
        code: "dm-u2",
        platform: "kook",
        target: {
          id: "u2",
          username: "鲍勃",
          nickname: "鲍勃",
          identifyNum: "1234",
          avatar: "",
          online: true,
          bot: false,
          system: false,
        },
        preview: "",
        latestAt: 1,
        readAt: 1,
        unread: 0,
      },
    ]);
    setSession("dmList", { loaded: true, loading: false, failed: false, page: 1, pageTotal: 1 });
    let createCount = 0;
    auto.kook_invite_defaults = () => ({ duration: 604800, settingTimes: -1, saveAsDefault: true });
    auto.kook_invite_create = () => {
      createCount++;
      return {
        url: `https://kook.vip/K0${createCount}`,
        urlCode: `K0${createCount}`,
        remainExpTime: 604800,
        remainTimes: -1,
      };
    };
    auto.kook_invite_send = () => null;
    const kookModal = mountDom(() =>
      InviteModal({
        spec: { platform: "kook", guildId: "GV", guildName: "语音服" },
        onClose: () => {},
      }),
    );
    await settle();
    const kSendBtn = document.querySelector<HTMLButtonElement>(".inv-send-btn")!;
    kSendBtn.click();
    await settle();
    expect(kSendBtn.textContent?.trim()).toBe("已发送");

    document.querySelector<HTMLButtonElement>(".inv-settings-trigger")!.click();
    await settle();
    const chk = document.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
    const applyBtn = document.querySelector<HTMLButtonElement>(
      ".inv-settings-panel .dialog-primary",
    )!;
    expect(chk.getAttribute("aria-checked")).toBe("false");
    expect(applyBtn.disabled).toBe(true);

    chk.click();
    await settle();
    expect(chk.getAttribute("aria-checked")).toBe("true");
    expect(applyBtn.disabled).toBe(false);

    applyBtn.click();
    await settle();
    const kSendBtnAfter = document.querySelector<HTMLButtonElement>(".inv-send-btn")!;
    expect(kSendBtnAfter.textContent?.trim()).toBe("邀请");
    expect(kSendBtnAfter.disabled).toBe(false);

    document.querySelector<HTMLButtonElement>(".inv-settings-trigger")!.click();
    await settle();
    expect(
      document.querySelector<HTMLButtonElement>('[role="checkbox"]')!.getAttribute("aria-checked"),
    ).toBe("false");
    kookModal.cleanup();
  }

  {
    setSession("guilds", [
      {
        id: "G-pv",
        name: "预览服",
        loaded: true,
        groups: [
          {
            id: "_0",
            name: "",
            loose: true,
            channels: [
              { id: "c-txt", name: "大厅", type: "text" },
              { id: "c-art", name: "帖子", type: "unknown", article: true },
              { id: "c-voc", name: "开黑", type: "voice" },
            ],
          },
        ],
      },
    ]);
    setSession("access", "G-pv", {
      status: "ready",
      data: access("G-pv", { everyone: Perm.VIEW | Perm.VOICE_CONNECT }),
    });
    auto.guilds = () => [{ id: "G-pv", name: "预览服", icon: "" }];
    auto.channels = () => [
      raw("c-txt", "大厅", 1),
      { ...raw("c-art", "帖子", 4), type: 4 },
      raw("c-voc", "开黑", 2),
    ];
    auto.guild_access = ({ guildId }) =>
      access(guildId, { everyone: Perm.VIEW | Perm.VOICE_CONNECT });
    auto.messages = () => ({ items: [], end: true });

    auto.kook_invite_preview = () => ({
      valid: true,
      expired: false,
      message: "",
      code: "ArtPv1",
      targetType: "article",
      guildId: "G-pv",
      guildName: "预览服",
      guildIcon: "",
      defaultChannelId: "c-txt",
      channelId: "c-art",
      channelName: "帖子",
      channelType: 4,
      joined: true,
      inviterName: "",
      inviterAvatar: "",
    });
    const artPv = mountDom(() =>
      InvitePreviewModal({
        spec: { platform: "kook", code: "ArtPv1", url: "https://kook.vip/ArtPv1" },
        onClose: () => {},
      }),
    );
    await settle();
    expect(
      document.querySelector(".inv-preview-primary-group .dialog-primary")?.textContent?.trim(),
    ).toBe("打开服务器");
    artPv.cleanup();

    const order: string[] = [];
    auto.voice_join = () => {
      order.push("voice_join");
      return 1;
    };
    auto.kook_invite_preview = () => ({
      valid: true,
      expired: false,
      message: "",
      code: "VocPv1",
      targetType: "voice",
      guildId: "G-pv",
      guildName: "预览服",
      guildIcon: "",
      defaultChannelId: "c-txt",
      channelId: "c-voc",
      channelName: "开黑",
      channelType: 2,
      joined: true,
      inviterName: "",
      inviterAvatar: "",
    });
    const vocPv = mountDom(() =>
      InvitePreviewModal({
        spec: { platform: "kook", code: "VocPv1", url: "https://kook.vip/VocPv1" },
        onClose: () => {
          order.push("onClose");
        },
      }),
    );
    await settle();
    document
      .querySelector<HTMLButtonElement>(".inv-preview-primary-group .dialog-primary")!
      .click();
    await settle();
    expect(order).toEqual(["onClose", "voice_join"]);
    vocPv.cleanup();

    order.length = 0;
    setVoice({ channelId: "", guildId: "", phase: "idle", me: null, peers: [] });
    setSession("guilds", []);
    auto.kook_invite_preview = () => ({
      valid: true,
      expired: false,
      message: "",
      code: "VocNew",
      targetType: "voice",
      guildId: "G-pv",
      guildName: "预览服",
      guildIcon: "",
      defaultChannelId: "c-txt",
      channelId: "c-voc",
      channelName: "开黑",
      channelType: 2,
      joined: false,
      inviterName: "",
      inviterAvatar: "",
    });
    auto.kook_invite_accept = () => ({
      guildId: "G-pv",
      defaultChannelId: "c-txt",
      channelId: "c-voc",
    });
    const vocAccept = mountDom(() =>
      InvitePreviewModal({
        spec: { platform: "kook", code: "VocNew", url: "https://kook.vip/VocNew" },
        onClose: () => {
          order.push("onClose");
        },
      }),
    );
    await settle();
    document
      .querySelector<HTMLButtonElement>(".inv-preview-primary-group .dialog-primary")!
      .click();
    await settle();
    const confirmBtn = document.querySelector<HTMLButtonElement>(
      ".inv-preview-primary-group .dialog-primary",
    )!;
    expect(confirmBtn.textContent?.trim()).toBe("进入语音频道");
    confirmBtn.click();
    await settle();
    expect(order).toEqual(["onClose", "voice_join"]);
    vocAccept.cleanup();

    modalForKookAction({
      kind: "invite_channel",
      guildId: "G-pv",
      channel: { id: "c-art", name: "帖子", type: "unknown", article: true },
    });
    expect(inviteStore.createModal?.channelType).toBe("article");
    modalForOopzAction({
      kind: "invite_channel",
      guildId: "G-pv",
      channel: { id: "oc-art", name: "攻略帖", type: "unknown", article: true },
    });
    expect(inviteStore.createModal?.channelType).toBe("article");
    resetInviteModals();

    setSession("access", "G-pv", {
      status: "ready",
      data: access("G-pv", { everyone: Perm.VIEW | Perm.CREATE_INVITE }),
    });
    const guildBtn = document.createElement("div");
    guildBtn.className = "guild-item";
    guildBtn.tabIndex = 0;
    document.body.append(guildBtn);
    const { openInviteModal } = await import("../../invite");
    const modalsHost = mountDom(() => InviteModals());
    const gfMenuHost = mountDom(() =>
      GuildFolderMenu({
        x: 16,
        y: 16,
        guild: { platform: "kook", guildId: "G-pv", name: "预览服" },
        folder: null,
        restoreEl: guildBtn,
        canExpandAll: false,
        canCollapseAll: false,
        onInviteGuild: (g) =>
          openInviteModal({ platform: g.platform, guildId: g.guildId, guildName: g.name }),
        onSettings: () => {},
        onDissolve: () => {},
        onExpandAll: () => {},
        onCollapseAll: () => {},
        onClose: () => {},
      }),
    );
    await settle();
    const gMenuItem = document.querySelector<HTMLButtonElement>(
      '.guild-folder-menu button[role="menuitem"]',
    )!;
    gMenuItem.click();
    await settle();
    const gDlg = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(gDlg).toBeTruthy();
    gDlg.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement === guildBtn).toBe(true);
    gfMenuHost.cleanup();
    modalsHost.cleanup();
    guildBtn.remove();
  }
}
