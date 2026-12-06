import { expect } from "bun:test";
import { Show, createSignal } from "solid-js";
import { Perm } from "../../../lib/perms";
import { mountDom } from "./inviteDomSuite";
import {
  access,
  auto,
  calls,
  hold,
  installSessionMocks,
  release,
  resetKookSession,
  settle,
} from "./sessionFixture";

installSessionMocks();

const { logout, logoutOopz, session, setOopzSession, setSession } = await import("../../session");
const {
  closeInviteModal,
  closeInvitePreviewModal,
  openInviteModal,
  openInvitePreviewModal,
  resetInviteModals,
} = await import("../../invite");
const {
  default: KookChannelMenu,
} = await import("../../../components/channel/kook/KookChannelMenu");
const {
  default: OopzChannelMenu,
} = await import("../../../components/channel/oopz/OopzChannelMenu");
const {
  default: GuildFolderMenu,
} = await import("../../../components/layout/guild/GuildFolderMenu");
const {
  modalForKookAction,
  modalForOopzAction,
} = await import("../../../components/layout/sidebar/ChannelModals");
const { default: InviteModals } = await import("../../../components/invite/InviteModals");

export async function runInviteJsxMenuSuite() {
  await resetKookSession(logout, setSession);
  resetInviteModals();
  calls.length = 0;

  {
    setSession("guilds", [
      {
        id: "GV",
        name: "语音服",
        loaded: true,
        groups: [
          {
            id: "_0",
            name: "",
            loose: true,
            channels: [{ id: "vc-1", name: "一号房", type: "voice" }],
          },
        ],
      },
    ]);
    setSession("access", "GV", {
      status: "ready",
      data: access("GV", { everyone: Perm.VIEW | Perm.CREATE_INVITE }),
    });
    auto.kook_invite_defaults = () => ({
      duration: 604800,
      settingTimes: -1,
      saveAsDefault: false,
    });
    auto.kook_invite_create = ({ req }) => ({
      url: `https://kook.vip/${req.guildId}-${req.channelId ?? "root"}`,
      urlCode: `${req.guildId}-${req.channelId ?? "root"}`,
      remainExpTime: 604800,
      remainTimes: -1,
    });

    const triggerRow = document.createElement("div");
    triggerRow.className = "channel";
    triggerRow.tabIndex = 0;
    document.body.append(triggerRow);

    type KMenu = {
      x: number;
      y: number;
      restoreEl: HTMLElement | null;
      target: {
        kind: "channel";
        guildId: string;
        channel: { id: string; name: string; type: "voice" };
      };
    };
    const [menu, setMenu] = createSignal<KMenu | null>({
      x: 16,
      y: 16,
      restoreEl: triggerRow,
      target: {
        kind: "channel",
        guildId: "GV",
        channel: { id: "vc-1", name: "一号房", type: "voice" },
      },
    });
    const jsxMenuHost = mountDom(() => (
      <>
        <InviteModals />
        <Show when={menu()}>
          {(m) => (
            <KookChannelMenu
              x={m().x}
              y={m().y}
              target={m().target}
              restoreEl={m().restoreEl}
              onAction={(act) => {
                modalForKookAction(act);
              }}
              onClose={() => setMenu(null)}
            />
          )}
        </Show>
      </>
    ));
    await settle();
    document.querySelector<HTMLButtonElement>('[data-menu-action="invite-channel"]')!.click();
    await settle();
    expect(menu()).toBeNull();
    const dlg = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(dlg).toBeTruthy();
    dlg.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement === triggerRow).toBe(true);

    setMenu({
      x: 20,
      y: 20,
      restoreEl: triggerRow,
      target: {
        kind: "channel",
        guildId: "GV",
        channel: { id: "vc-1", name: "一号房", type: "voice" },
      },
    });
    await settle();
    document
      .querySelector('[role="menu"]')!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    await settle();
    expect(menu()).toBeNull();
    expect(document.activeElement === triggerRow).toBe(true);
    jsxMenuHost.cleanup();

    await setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
    setSession("guilds", [
      {
        id: "OA",
        platform: "oopz",
        name: "域A",
        loaded: true,
        groups: [
          {
            id: "_0",
            name: "",
            loose: true,
            channels: [{ id: "oc-1", name: "文字厅", type: "text" }],
          },
        ],
      },
    ]);
    setSession("access", "OA", {
      status: "ready",
      data: access("OA", { master: true, everyone: Perm.VIEW | Perm.CREATE_INVITE }),
    });
    auto.oopz_invite_generate = () => ({ url: "https://oopz.cn/i/Opz1", code: "Opz1" });
    auto.oopz_friends = () => [];
    const [oMenu, setOMenu] = createSignal<{
      x: number;
      y: number;
      restoreEl: HTMLElement;
      target: {
        kind: "channel";
        guildId: string;
        channel: { id: string; name: string; type: "text" };
      };
    } | null>({
      x: 12,
      y: 12,
      restoreEl: triggerRow,
      target: {
        kind: "channel",
        guildId: "OA",
        channel: { id: "oc-1", name: "文字厅", type: "text" },
      },
    });
    const oopzMenuHost = mountDom(() => (
      <Show when={oMenu()}>
        {(m) => (
          <OopzChannelMenu
            x={m().x}
            y={m().y}
            target={m().target}
            restoreEl={m().restoreEl}
            onAction={(act) => {
              modalForOopzAction(act);
            }}
            onClose={() => setOMenu(null)}
          />
        )}
      </Show>
    ));
    await settle();
    document.querySelector<HTMLButtonElement>('[data-menu-action="invite-channel"]')!.click();
    await settle();
    expect(oMenu()).toBeNull();
    expect(document.activeElement === triggerRow).toBe(true);
    resetInviteModals();
    oopzMenuHost.cleanup();
    await logoutOopz().catch(() => {});

    const guildBtn = document.createElement("div");
    guildBtn.className = "guild-item";
    guildBtn.tabIndex = 0;
    document.body.append(guildBtn);
    setSession("access", "GV", {
      status: "ready",
      data: access("GV", { everyone: Perm.VIEW | Perm.CREATE_INVITE }),
    });
    let invitedGuildId = "";
    type GFState = {
      x: number;
      y: number;
      guild: { platform: "kook"; guildId: string; name: string };
      restoreEl: HTMLElement;
    };
    const [gfMenu, setGfMenu] = createSignal<GFState | null>({
      x: 10,
      y: 10,
      guild: { platform: "kook", guildId: "GV", name: "语音服" },
      restoreEl: guildBtn,
    });
    const gfHost = mountDom(() => (
      <Show when={gfMenu()}>
        {(m) => (
          <GuildFolderMenu
            x={m().x}
            y={m().y}
            guild={m().guild}
            folder={null}
            restoreEl={m().restoreEl}
            canExpandAll={false}
            canCollapseAll={false}
            onInviteGuild={(g) => {
              invitedGuildId = g.guildId;
            }}
            onSettings={() => {}}
            onDissolve={() => {}}
            onExpandAll={() => {}}
            onCollapseAll={() => {}}
            onClose={() => setGfMenu(null)}
          />
        )}
      </Show>
    ));
    await settle();
    document
      .querySelector<HTMLButtonElement>('.guild-folder-menu button[role="menuitem"]')!
      .click();
    await settle();
    expect(gfMenu()).toBeNull();
    expect(invitedGuildId).toBe("GV");
    expect(document.activeElement === guildBtn).toBe(true);

    setGfMenu({
      x: 10,
      y: 10,
      guild: { platform: "kook", guildId: "GV", name: "语音服" },
      restoreEl: guildBtn,
    });
    await settle();
    document
      .querySelector(".guild-folder-menu")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    await settle();
    expect(gfMenu()).toBeNull();
    expect(document.activeElement === guildBtn).toBe(true);

    setSession("error", null);
    setSession("access", "G-fail", { status: "loading" });
    setGfMenu({
      x: 10,
      y: 10,
      guild: { platform: "kook", guildId: "G-fail", name: "失败服" },
      restoreEl: guildBtn,
    });
    await settle();
    expect(document.querySelector(".guild-folder-menu")).toBeTruthy();
    setSession("access", "G-fail", { status: "failed" });
    await settle();
    expect(gfMenu()).toBeNull();
    expect(session.error).toBe("无法读取服务器权限");
    expect(document.activeElement === guildBtn).toBe(true);
    setSession("error", null);
    gfHost.cleanup();
    guildBtn.remove();
    triggerRow.remove();
  }

  {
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
    const createdTargets: string[] = [];
    auto.kook_invite_create = ({ req }) => {
      const tag = `${req.guildId}:${req.channelId ?? "root"}`;
      createdTargets.push(tag);
      return {
        url: `https://kook.vip/${tag.replace(":", "-")}`,
        urlCode: tag.replace(":", "-"),
        remainExpTime: 604800,
        remainTimes: -1,
      };
    };
    auto.kook_invite_send = () => null;
    const modalsHost = mountDom(() => <InviteModals />);
    openInviteModal({ platform: "kook", guildId: "G1", guildName: "服一" });
    await settle();
    expect(document.querySelector("#inv-modal-title")?.textContent).toBe("邀请好友加入 服一");
    expect(document.querySelector<HTMLInputElement>(".inv-link-input")?.value).toBe(
      "https://kook.vip/G1-root",
    );
    document.querySelector<HTMLButtonElement>(".inv-send-btn")!.click();
    await settle();
    expect(document.querySelector<HTMLButtonElement>(".inv-send-btn")?.textContent?.trim()).toBe(
      "已发送",
    );

    openInviteModal({
      platform: "kook",
      guildId: "G2",
      guildName: "服二",
      channelId: "C2",
      channelName: "频二",
    });
    await settle();
    expect(createdTargets).toEqual(["G1:root", "G2:C2"]);
    expect(document.querySelector("#inv-modal-title")?.textContent).toBe("邀请好友加入 服二");
    expect(document.querySelector<HTMLInputElement>(".inv-link-input")?.value).toBe(
      "https://kook.vip/G2-C2",
    );
    expect(document.querySelector<HTMLButtonElement>(".inv-send-btn")?.textContent?.trim()).toBe(
      "邀请",
    );
    closeInviteModal();
    await settle();

    let sendCalls = 0;
    auto.kook_invite_send = () => {
      sendCalls++;
      return null;
    };
    let failInitial = true;
    auto.kook_invite_create = ({ req }) => {
      if (failInitial) {
        failInitial = false;
        throw { kind: "rejected", message: "临时失败" };
      }
      return {
        url: `https://kook.vip/${req.guildId}`,
        urlCode: req.guildId,
        remainExpTime: 604800,
        remainTimes: -1,
      };
    };
    openInviteModal({ platform: "kook", guildId: "G3", guildName: "服三" });
    await settle();
    hold.add("kook_invite_create");
    document.querySelector<HTMLButtonElement>(".inv-send-btn")!.click();
    await settle();
    closeInviteModal();
    await settle();
    release("kook_invite_create", {
      url: "https://kook.vip/G3",
      urlCode: "G3",
      remainExpTime: 604800,
      remainTimes: -1,
    });
    hold.delete("kook_invite_create");
    await settle();
    expect(sendCalls).toBe(0);

    let guildRefreshCalls = 0;
    auto.guilds = () => {
      guildRefreshCalls++;
      return [];
    };
    auto.kook_invite_preview = () => ({
      valid: true,
      expired: false,
      message: "",
      code: "PvHold",
      targetType: "text",
      guildId: "G-new",
      guildName: "新服",
      guildIcon: "",
      defaultChannelId: "",
      channelId: "",
      channelName: "",
      channelType: 1,
      joined: false,
      inviterName: "",
      inviterAvatar: "",
    });
    openInvitePreviewModal({
      platform: "kook",
      code: "PvHold",
      url: "https://kook.vip/PvHold",
    });
    await settle();
    hold.add("kook_invite_accept");
    document
      .querySelector<HTMLButtonElement>(".inv-preview-primary-group .dialog-primary")!
      .click();
    await settle();
    closeInvitePreviewModal();
    await settle();
    release("kook_invite_accept", { guildId: "G-new", defaultChannelId: "", channelId: "" });
    hold.delete("kook_invite_accept");
    await settle();
    expect(guildRefreshCalls).toBe(0);
    modalsHost.cleanup();
  }
}
