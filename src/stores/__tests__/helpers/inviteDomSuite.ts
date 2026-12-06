import { expect, mock } from "bun:test";
import { Show, createSignal, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { Perm } from "../../../lib/perms";
import {
  access,
  auto,
  calls,
  installSessionMocks,
  resetKookSession,
  settle,
} from "./sessionFixture";

installSessionMocks();
mock.module("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    theme: async () => "light",
    onThemeChanged: async () => () => {},
    isFullscreen: async () => false,
    isMaximized: async () => false,
    onResized: async () => () => {},
  }),
}));
mock.module("@tauri-apps/plugin-opener", () => ({
  openUrl: async () => {},
}));
mock.module("@tauri-apps/plugin-dialog", () => ({
  open: async () => null,
}));

const { logout, logoutOopz, selectGuild, setOopzSession, setSession } =
  await import("../../session");
const { ui } = await import("../../ui");
const { setVoice } = await import("../../voice");
const { inviteStore, resetInviteModals } = await import("../../invite");
const { resetInviteCache } = await import("../../inviteCache");
const { modalForKookAction } = await import(
  "../../../components/layout/sidebar/ChannelModals"
);
const { default: Kmd } = await import("../../../components/message/Kmd");
const { default: MessageItem } = await import(
  "../../../components/message/MessageItem"
);
const { InviteEmbed } = await import("../../../components/message/EmbedView");
const { default: Modal } = await import("../../../components/common/Modal");
const { TipLayer } = await import("../../../components/common/Tip");
const { default: ChannelItem } = await import(
  "../../../components/layout/sidebar/ChannelItem"
);
const { default: KookChannelMenu } = await import(
  "../../../components/channel/kook/KookChannelMenu"
);
const { default: InviteModals } = await import(
  "../../../components/invite/InviteModals"
);

export function mountDom(fn: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(fn, host);
  return {
    host,
    cleanup: () => {
      dispose();
      host.remove();
    },
  };
}

export async function runInviteDomCoreSuite() {
  if (typeof HTMLDialogElement !== "undefined") {
    HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function () {
      this.removeAttribute("open");
    };
  }

  await resetKookSession(logout, setSession);
  resetInviteModals();
  calls.length = 0;

  {
    let windowClicks = 0;
    const onWinClick = () => {
      windowClicks++;
    };
    window.addEventListener("click", onWinClick);
    const { host, cleanup } = mountDom(() =>
      Kmd({ text: "[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)" }),
    );
    const anchors = host.querySelectorAll("a");
    expect(anchors.length).toBe(1);
    expect(host.querySelector("a a")).toBeNull();
    const clickEv = new MouseEvent("click", { bubbles: true, cancelable: true });
    anchors[0]!.dispatchEvent(clickEv);
    expect(clickEv.defaultPrevented).toBe(true);
    expect(windowClicks).toBe(0);
    expect(inviteStore.previewModal?.code).toBe("6iH7o0");
    window.removeEventListener("click", onWinClick);
    resetInviteModals();
    cleanup();
  }

  {
    await selectGuild("A");
    const wire =
      "看 [https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_\\(bar\\)) 与 [官网](https://kookapp.cn)";
    const { host, cleanup } = mountDom(() =>
      MessageItem({
        msg: {
          id: "m-dom-edit",
          author: "me",
          name: "me",
          createAt: 100,
          time: "12:00",
          short: "12:00",
          type: 9,
          content: wire,
        },
        first: true,
      }),
    );
    host.querySelector<HTMLButtonElement>('button[aria-label="更多"]')!.click();
    await settle();
    const editBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (b) => b.textContent?.includes("编辑"),
    )!;
    editBtn.click();
    await settle();
    const ta = host.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(ta.value).toBe(
      "看 https://en.wikipedia.org/wiki/Foo_(bar) 与 [官网](https://kookapp.cn)",
    );
    cleanup();
  }

  {
    auto.guilds = () => [];
    auto.unread = () => [];
    await setOopzSession({ uid: "oopz-me", pid: "1", name: "Me", avatar: "" });
    let detailCalls = 0;
    auto.oopz_invite_detail = ({ code }) => {
      detailCalls++;
      return {
        valid: true,
        expired: false,
        code,
        itemType: "TALKROOM",
        areaId: "",
        areaName: "真语音厅",
        areaAvatar: "",
        banner: "",
        desc: "",
        channelId: "",
        channelName: "",
        channelType: "",
      };
    };
    const { host, cleanup } = mountDom(() =>
      InviteEmbed({
        platform: "oopz",
        code: "Loop01",
        kind: "域邀请",
        name: "旧名",
        channelName: "残留频道名",
        channelType: "voice",
        icon: null,
        url: "https://oopz.cn/t/Loop01",
        expired: false,
      }),
    );
    await settle();
    expect(detailCalls).toBe(1);
    expect(host.querySelector(".embed-invite-name")?.textContent).toBe("真语音厅");
    expect(host.querySelector(".embed-invite-channel")).toBeNull();

    resetInviteCache("oopz");
    await settle();
    expect(detailCalls).toBe(1);
    cleanup();
    await logoutOopz().catch(() => {});
  }

  {
    const outsideBtn = document.createElement("button");
    document.body.append(outsideBtn);
    outsideBtn.focus();
    const [open1, setOpen1] = createSignal(true);
    const m1 = mountDom(() =>
      Show({
        get when() {
          return open1();
        },
        get children() {
          return Modal({ onClose: () => setOpen1(false), children: "x" });
        },
      }),
    );
    const settingsBox = document.createElement("div");
    settingsBox.className = "settings";
    const stBtn = document.createElement("button");
    settingsBox.append(stBtn);
    document.body.append(settingsBox);
    stBtn.focus();
    setOpen1(false);
    await settle();
    expect(document.activeElement === stBtn).toBe(true);

    const otherBtn = document.createElement("button");
    document.body.append(otherBtn);
    stBtn.focus();
    const [open2, setOpen2] = createSignal(true);
    const m2 = mountDom(() =>
      Show({
        get when() {
          return open2();
        },
        get children() {
          return Modal({ onClose: () => setOpen2(false), children: "y" });
        },
      }),
    );
    otherBtn.focus();
    setOpen2(false);
    await settle();
    expect(document.activeElement === stBtn).toBe(true);
    m1.cleanup();
    m2.cleanup();
    otherBtn.remove();
    settingsBox.remove();
    outsideBtn.remove();

    const row = document.createElement("div");
    row.className = "channel";
    row.tabIndex = 0;
    const invBtn = document.createElement("button");
    invBtn.className = "channel-invite-btn";
    let displayAtFocus = "";
    const origFocus = invBtn.focus.bind(invBtn);
    invBtn.checkVisibility = () => invBtn.style.display === "flex";
    invBtn.focus = () => {
      displayAtFocus = invBtn.style.display;
      origFocus();
    };
    row.append(invBtn);
    document.body.append(row);
    origFocus();
    const fallbackBtn = document.createElement("button");
    document.body.append(fallbackBtn);
    const [open3, setOpen3] = createSignal(true);
    const m3 = mountDom(() =>
      Show({
        get when() {
          return open3();
        },
        get children() {
          return Modal({ onClose: () => setOpen3(false), children: "z" });
        },
      }),
    );
    fallbackBtn.focus();
    displayAtFocus = "";
    setOpen3(false);
    await settle();
    expect(displayAtFocus).toBe("flex");
    expect(invBtn.style.display).toBe("");
    expect(document.activeElement === invBtn).toBe(true);
    m3.cleanup();
    fallbackBtn.remove();
    row.remove();
  }

  {
    setSession("guilds", [
      {
        id: "GV",
        name: "语音服",
        loaded: true,
        groups: [
          { id: "_0", name: "", loose: true, channels: [{ id: "vc-1", name: "一号房", type: "voice" }] },
        ],
      },
    ]);
    setSession("access", "GV", {
      status: "ready",
      data: access("GV", { everyone: Perm.VIEW | Perm.VOICE_CONNECT | Perm.SEND }),
    });
    auto.messages = () => ({ items: [], end: true });
    setVoice({
      channelId: "vc-1",
      guildId: "GV",
      platform: "kook",
      phase: "connected",
      me: {
        id: "me",
        name: "me",
        avatar: "",
        device: "",
        micOff: false,
        headsetOff: false,
        permissionSay: true,
        serverMute: false,
      },
      peers: [],
    });
    const { host, cleanup } = mountDom(() =>
      ChannelItem({
        guildId: "GV",
        platform: "kook",
        c: { id: "vc-1", name: "一号房", type: "voice" },
        active: false,
      }),
    );
    const chEl = host.querySelector<HTMLElement>(".channel")!;
    expect(chEl.getAttribute("tabindex")).toBe("0");
    chEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(ui.target).toEqual({ kind: "channel", guildId: "GV", channelId: "vc-1" });
    setVoice({ channelId: "", guildId: "", phase: "idle", me: null, peers: [] });
    cleanup();
  }

  {
    setSession("access", "GV", {
      status: "ready",
      data: access("GV", { everyone: Perm.VIEW | Perm.CREATE_INVITE }),
    });
    auto.kook_invite_defaults = () => ({ duration: 604800, settingTimes: -1, saveAsDefault: false });
    auto.kook_invite_create = () => ({
      url: "https://kook.vip/Menu01",
      urlCode: "Menu01",
      remainExpTime: 604800,
      remainTimes: -1,
    });
    const triggerRow = document.createElement("div");
    triggerRow.className = "channel";
    triggerRow.tabIndex = 0;
    document.body.append(triggerRow);
    document.body.focus();
    const [menuOpen, setMenuOpen] = createSignal(true);
    const modalsMount = mountDom(() => InviteModals());
    const menuMount = mountDom(() =>
      Show({
        get when() {
          return menuOpen();
        },
        get children() {
          return KookChannelMenu({
            x: 20,
            y: 20,
            target: {
              kind: "channel",
              guildId: "GV",
              channel: { id: "vc-1", name: "一号房", type: "voice" },
            },
            restoreEl: triggerRow,
            onAction: (a) => {
              modalForKookAction(a);
            },
            onClose: () => setMenuOpen(false),
          });
        },
      }),
    );
    await settle();
    document.querySelector<HTMLButtonElement>('[data-menu-action="invite-channel"]')!.click();
    await settle();
    const dlg = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(dlg).toBeTruthy();
    dlg.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement === triggerRow).toBe(true);
    menuMount.cleanup();
    modalsMount.cleanup();
    triggerRow.remove();
  }

  {
    const popCalls: string[] = [];
    (HTMLElement.prototype as unknown as Record<string, () => void>).showPopover = function () {
      popCalls.push("show");
    };
    (HTMLElement.prototype as unknown as Record<string, () => void>).hidePopover = function () {
      popCalls.push("hide");
    };
    const tipMount = mountDom(() => TipLayer());
    const tipTarget = document.createElement("button");
    tipTarget.dataset.tip = "关闭提示";
    document.body.append(tipTarget);
    tipTarget.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, buttons: 0 }));
    await settle();
    const tipEl = document.querySelector<HTMLElement>(".tip")!;
    expect(tipEl.getAttribute("popover")).toBe("manual");
    expect(popCalls).toContain("show");
    const hidesBefore = popCalls.filter((x) => x === "hide").length;
    tipTarget.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    await settle();
    expect(popCalls.filter((x) => x === "hide").length).toBeGreaterThan(hidesBefore);
    tipTarget.remove();
    tipMount.cleanup();
  }
}
