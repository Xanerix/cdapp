import { expect } from "bun:test";
import { Show, createEffect, createSignal, untrack } from "solid-js";
import { Perm } from "../../../lib/perms";
import { mountDom } from "./inviteDomSuite";
import {
  access,
  auto,
  calls,
  installSessionMocks,
  resetKookSession,
  settle,
} from "./sessionFixture";

installSessionMocks();

const { cancelPassword, logout, pwPrompt, selectGuild, setSession } =
  await import("../../session");
const { setPwPrompt } = await import("../../session/access");
const { setUi, ui } = await import("../../ui");
const { closeInviteModals, openInviteModal, resetInviteModals } = await import("../../invite");
const { default: InviteModals } = await import("../../../components/invite/InviteModals");
const {
  default: KookInviteManageModal,
} = await import("../../../components/invite/KookInviteManageModal");
const { default: ChannelSidebar } = await import("../../../components/layout/ChannelSidebar");
const { default: ChannelModals } = await import(
  "../../../components/layout/sidebar/ChannelModals"
);
const { default: GuildBar } = await import("../../../components/layout/GuildBar");
const { default: Settings } = await import("../../../components/settings/Settings");
const { default: PasswordPrompt } = await import("../../../components/layout/PasswordPrompt");
const {
  default: ScreenSharePicker,
  closeSharePicker,
  openSharePicker,
} = await import("../../../components/layout/ScreenSharePicker");
const { TipLayer } = await import("../../../components/common/Tip");

export async function runInviteJsxOverlaySuite() {
  await resetKookSession(logout, setSession);
  resetInviteModals();
  calls.length = 0;

  {
    setSession("guilds", [
      {
        id: "GS",
        name: "设置服",
        loaded: true,
        groups: [
          {
            id: "grp-1",
            name: "分组一",
            channels: [{ id: "ch-1", name: "闲聊", type: "text" }],
          },
        ],
      },
    ]);
    setSession("access", "GS", {
      status: "ready",
      data: access("GS", {
        everyone: Perm.VIEW | Perm.SEND | Perm.CREATE_INVITE | Perm.MANAGE_CHANNELS,
      }),
    });
    auto.guild_access = ({ guildId }) =>
      access(guildId, {
        everyone: Perm.VIEW | Perm.SEND | Perm.CREATE_INVITE | Perm.MANAGE_CHANNELS,
      });
    auto.channels = () => [
      { id: "grp-1", name: "分组一", kind: "category", rawType: 0, parentId: null, level: 1, limit: 0 },
      { id: "ch-1", name: "闲聊", kind: "text", rawType: 1, parentId: "grp-1", level: 2, limit: 0 },
    ];
    auto.messages = () => ({ items: [], end: true });
    auto.share_sources = () => [];
    auto.kook_invite_defaults = () => ({ duration: 604800, settingTimes: -1, saveAsDefault: false });
    auto.kook_invite_create = () => ({
      url: "https://kook.vip/St01",
      urlCode: "St01",
      remainExpTime: 604800,
      remainTimes: -1,
    });
    await selectGuild("GS");
    await settle();

    const origFocus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (options?: FocusOptions) {
      const openDialog = document.querySelector("dialog[open]");
      if (openDialog && !openDialog.contains(this)) return;
      origFocus.call(this, options);
    };

    const shellHost = mountDom(() => {
      createEffect(() => {
        if (ui.settings !== null) {
          untrack(() => {
            closeInviteModals();
            cancelPassword();
            closeSharePicker();
          });
        }
      });
      return (
        <>
          <GuildBar />
          <ChannelSidebar />
          <Show when={ui.settings}>
            <Settings />
          </Show>
          <PasswordPrompt />
          <ScreenSharePicker />
          <InviteModals />
        </>
      );
    });
    await settle();

    document.querySelector<HTMLButtonElement>('[data-sidebar-add="true"]')!.click();
    await settle();
    expect(document.querySelector('[role="menu"]')).toBeTruthy();
    document.querySelector<HTMLButtonElement>('[data-menu-action="create-channel"]')!.click();
    await settle();
    expect(document.querySelector("dialog[open]")).toBeTruthy();

    openInviteModal({ platform: "kook", guildId: "GS", guildName: "设置服" });
    setPwPrompt({ channelId: "vc-1", error: null });
    openSharePicker();
    await settle();
    const dlgBtn = document.querySelector<HTMLElement>("dialog[open] button")!;
    dlgBtn.focus();
    expect(Boolean(dlgBtn.closest("dialog"))).toBe(true);

    setUi("settings", "account");
    await settle();
    expect(document.querySelectorAll("dialog[open], .dialog-mask, [role='menu']").length).toBe(0);
    expect(pwPrompt.channelId).toBe("");
    expect(document.activeElement?.id).toBe("st-tab-account");

    document.body.focus();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(ui.settings).toBeNull();
    expect(document.activeElement?.classList.contains("me-entry")).toBe(true);

    setUi("settings", "account");
    await settle();
    document.querySelector<HTMLButtonElement>(".st-nav-item.danger")!.click();
    await settle();
    const logoutDlg = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(logoutDlg).toBeTruthy();

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(ui.settings).toBe("account");
    expect(document.querySelector("dialog[open]")).toBeTruthy();

    logoutDlg.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(ui.settings).toBe("account");

    auto.storage_info = () => ({ status: "ready", root: "/data", custom: true });
    setUi("settings", "storage");
    await settle();
    document.querySelector<HTMLButtonElement>(".st-actions .st-btn")!.click();
    await settle();
    const storageDlg = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(storageDlg).toBeTruthy();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(ui.settings).toBe("storage");
    storageDlg.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(ui.settings).toBe("storage");

    auto.activity_running_processes = () => [];
    auto.activity_custom_games = () => [];
    auto.activity_prefs = () => ({ enabled: true, detectGame: true, detectMusic: true });
    auto.activity_status = () => ({ detectedGame: null, detectedMusic: null });
    setUi("settings", "activity");
    await settle();
    document.querySelector<HTMLButtonElement>("#st-act-custom-add")!.click();
    await settle();
    const actDlg = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(actDlg).toBeTruthy();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(ui.settings).toBe("activity");
    actDlg.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(ui.settings).toBe("activity");

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(ui.settings).toBeNull();

    HTMLElement.prototype.focus = origFocus;
    shellHost.cleanup();

    const deletedTargets: string[] = [];
    auto.kook_channel_delete = ({ channelId, guildId }) => {
      deletedTargets.push(`${guildId}:${channelId}`);
      return null;
    };
    const [cmState, setCmState] = createSignal<{
      kind: "delete_channel";
      platform: "kook";
      guildId: string;
      channelId: string;
      name: string;
    } | null>({
      kind: "delete_channel",
      platform: "kook",
      guildId: "G1",
      channelId: "ch-a",
      name: "频道甲",
    });
    const cmHost = mountDom(() => (
      <ChannelModals modal={cmState()} onClose={() => setCmState(null)} />
    ));
    await settle();
    expect(document.querySelector(".dialog p")?.textContent).toContain("频道甲");
    setCmState({
      kind: "delete_channel",
      platform: "kook",
      guildId: "G2",
      channelId: "ch-b",
      name: "频道乙",
    });
    await settle();
    expect(document.querySelector(".dialog p")?.textContent).toContain("频道乙");
    document.querySelector<HTMLButtonElement>(".dialog-danger")!.click();
    await settle();
    expect(deletedTargets).toEqual(["G2:ch-b"]);
    cmHost.cleanup();
  }

  {
    const now = Date.now();
    auto.kook_invite_list = () => ({
      items: [
        {
          urlCode: "Act01",
          url: "https://kook.vip/Act01",
          guildId: "G1",
          guildName: "服一",
          channelId: "",
          channelName: "",
          inviteType: 1,
          status: 0,
          expireTime: now + 3_600_000,
          usingTimes: 1,
          remainingTimes: 9,
          inviteesCount: 1,
          createdAt: now - 1000,
          user: { id: "me", username: "me", nickname: "me", identifyNum: "1", avatar: "" },
        },
        {
          urlCode: "Rev01",
          url: "https://kook.vip/Rev01",
          guildId: "G1",
          guildName: "服一",
          channelId: "",
          channelName: "",
          inviteType: 1,
          status: 255,
          expireTime: now + 3_600_000,
          usingTimes: 0,
          remainingTimes: -1,
          inviteesCount: 0,
          createdAt: now - 1000,
          user: { id: "me", username: "me", nickname: "me", identifyNum: "1", avatar: "" },
        },
        {
          urlCode: "Exp01",
          url: "https://kook.vip/Exp01",
          guildId: "G1",
          guildName: "服一",
          channelId: "",
          channelName: "",
          inviteType: 1,
          status: 0,
          expireTime: now - 5000,
          usingTimes: 0,
          remainingTimes: -1,
          inviteesCount: 0,
          createdAt: now - 10000,
          user: { id: "me", username: "me", nickname: "me", identifyNum: "1", avatar: "" },
        },
      ],
      page: 1,
      pageTotal: 1,
      total: 3,
      inviteesStartTime: 0,
    });
    const mgrHost = mountDom(() => (
      <KookInviteManageModal guildId="G1" guildName="服一" onClose={() => {}} />
    ));
    await settle();
    const rows = document.querySelectorAll(".inv-manage-row");
    expect(rows.length).toBe(3);
    const actBtns = rows[0]!.querySelectorAll("button");
    expect(actBtns[0]!.getAttribute("data-tip")).toBe("复制链接");
    expect(actBtns[2]!.getAttribute("data-tip")).toBe("作废邀请");
    const revBtns = rows[1]!.querySelectorAll("button");
    expect(revBtns[0]!.disabled).toBe(true);
    expect(revBtns[0]!.getAttribute("data-tip")).toBeNull();
    expect(revBtns[2]!.disabled).toBe(true);
    expect(revBtns[2]!.getAttribute("data-tip")).toBeNull();
    const expBtns = rows[2]!.querySelectorAll("button");
    expect(expBtns[0]!.disabled).toBe(true);
    expect(expBtns[0]!.getAttribute("data-tip")).toBeNull();
    expect(expBtns[2]!.disabled).toBe(false);
    expect(expBtns[2]!.getAttribute("data-tip")).toBe("作废邀请");
    mgrHost.cleanup();

    const tipHost = mountDom(() => <TipLayer />);
    const wrap = document.createElement("div");
    const disBtn = document.createElement("button");
    disBtn.disabled = true;
    disBtn.dataset.tip = "禁用提示";
    const disSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    disBtn.append(disSvg);
    const focusInput = document.createElement("input");
    focusInput.dataset.focusTip = "聚焦黏性提示";
    wrap.append(disBtn, focusInput);
    document.body.append(wrap);
    const origFromPoint = document.elementFromPoint;
    document.elementFromPoint = (x: number) => (x < 30 ? disSvg : x < 50 ? disBtn : wrap);
    wrap.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 40, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("禁用提示");
    wrap.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 80, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")).toBeNull();

    disBtn.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 40, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("禁用提示");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(document.querySelector(".tip")).toBeNull();

    disSvg.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 15, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("禁用提示");

    wrap.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 80, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")).toBeNull();
    disBtn.disabled = false;
    disBtn.dataset.tip = "可用提示";
    disSvg.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, buttons: 0 }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("可用提示");
    disSvg.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    disBtn.disabled = true;
    disBtn.dataset.tip = "禁用提示";
    disSvg.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, buttons: 0 }));
    await settle();
    expect(document.querySelector(".tip")).toBeNull();
    disSvg.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 18, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("禁用提示");

    focusInput.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("聚焦黏性提示");
    disBtn.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 40, clientY: 10 }));
    disSvg.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 15, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("聚焦黏性提示");

    focusInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    await settle();
    expect(document.querySelector(".tip")).toBeNull();

    disSvg.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 15, clientY: 10 }));
    focusInput.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("聚焦黏性提示");

    focusInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    await settle();
    disBtn.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 40, clientY: 10 }));
    await settle();
    expect(document.querySelector(".tip")?.textContent).toBe("禁用提示");

    document.elementFromPoint = origFromPoint;
    wrap.remove();
    tipHost.cleanup();
  }
}
