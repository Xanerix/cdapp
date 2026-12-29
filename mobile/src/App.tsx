import { For, Match, Show, Switch, batch, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import Check from "lucide-solid/icons/check";
import ChevronRight from "lucide-solid/icons/chevron-right";
import Hash from "lucide-solid/icons/hash";
import MessageCircle from "lucide-solid/icons/message-circle";
import Moon from "lucide-solid/icons/moon";
import User from "lucide-solid/icons/user";
import X from "lucide-solid/icons/x";
import {
  boot, dmUnreadTotal, logoutKook, logoutOopz, openPlatformLogin, platformMeUser,
  dmOf, selectChannel, selectDm, session, setSession,
} from "../../src/stores/session";
import { NONE, currentChannelId, setUi } from "../../src/stores/ui";
import type { Platform } from "../../src/lib/api";
import { Channels, DirectMessages, type Filter } from "./Lists";
import { Chat } from "./Chat";
import { VoiceCheck, VoiceDock, watchVoiceHealth } from "./Voice";
import { Gate, hasBridge } from "./Login";
import { Avatar, Badge, Sheet, Unread } from "./parts";
import {
  activePlatform, channelGuild, chatIdentity, connected, platforms, ready,
  recover, statusText, watchConnection,
} from "./session";
import "./mobile.css";
import "./connected.css";
import "./voice.css";

type Tab = "channels" | "dm" | "profile";
type Route = { tab: Tab; chat?: boolean; sheet?: boolean; fromChannel?: boolean };
export type Close = (after?: () => void) => void;
type Overlay = { title: string; render: (close: Close) => JSX.Element };
export type OpenSheet = (title: string, render: Overlay["render"]) => void;
const home: Route = { tab: "channels" };
const tabs = [
  { id: "channels", label: "频道", Icon: Hash },
  { id: "dm", label: "私信", Icon: MessageCircle },
  { id: "profile", label: "我的", Icon: User },
] as const;
const themes = { system: "跟随系统", light: "浅色", dark: "深色" } as const;
type Theme = keyof typeof themes;
type Appearance = { theme: Theme; change: (t: Theme) => void };

function Profile(props: Appearance & { openSheet: OpenSheet }) {
  const [busy, setBusy] = createSignal(false);
  function appearance() {
    props.openSheet("外观", close => <For each={Object.keys(themes) as Theme[]}>{name =>
      <button class="info" aria-pressed={name === props.theme} onClick={() => { props.change(name); close(); }}>
        <span class="grow">{themes[name]}</span><Show when={props.theme === name}><Check /></Show>
      </button>
    }</For>);
  }
  async function logout(p: Platform) {
    setBusy(true);
    try { await (p === "kook" ? logoutKook() : logoutOopz()); }
    finally { setBusy(false); }
  }
  function settings(p: Platform) {
    const user = platformMeUser(p);
    if (!user) return openPlatformLogin(p);
    props.openSheet(p.toUpperCase() + " · " + user.name, close => <>
      <p>退出后将清除此账号在本机的登录凭据和当前草稿。</p>
      <button class="info" onClick={() => close(() => void recover(p))}>重新连接并同步</button>
      <button class="info danger" onClick={() => close(() => void logout(p))}>退出 {p.toUpperCase()} 登录</button>
    </>);
  }
  return <>
    <header class="topbar"><h1>我的</h1></header>
    <div class="scroll profile">
      <h3>平台账号</h3>
      <section class="setting">
        <For each={platforms}>{p =>
          <button class="info" disabled={busy()} onClick={() => settings(p)}>
            <Show when={platformMeUser(p)} fallback={<><Badge platform={p} /><span class="link grow">添加账号</span></>}>
              {user => <>
                <Avatar name={user().name} src={user().avatar} size={44} />
                <div class="grow">
                  <strong class="clip">{user().name}</strong>
                  <div class="line"><Badge platform={p} /><span class="meta">{statusText[session.gateways[p].status]}</span></div>
                </div>
              </>}
            </Show>
            <ChevronRight />
          </button>
        }</For>
      </section>
      <Show when={!session.me && session.notice}><p>KOOK · {session.notice}</p></Show>
      <Show when={!session.oopz && session.oopzNotice}><p>OOPZ · {session.oopzNotice}</p></Show>
      <h3>偏好设置</h3>
      <section class="setting">
        <button class="info" onClick={appearance}><Moon /><span class="grow">外观</span><span class="meta">{themes[props.theme]}</span><ChevronRight /></button>
        <VoiceCheck openSheet={props.openSheet} />
      </section>
      <p>登录信息加密保存在此设备上。发送的消息会同步到对应平台。</p>
    </div>
  </>;
}

function Workspace(props: Appearance) {
  watchVoiceHealth();
  const positions = new Map<string, number>();
  const [filter, setFilter] = createSignal<Filter>("全部");
  const [route, setRoute] = createSignal<Route>(home);
  const [chat, setChat] = createSignal("");
  const [sheet, setSheet] = createSignal<Overlay>();
  const [lastGuild, setLastGuild] = createSignal("");
  const inChat = () => route().chat && chat() && chat() === chatIdentity() ? chat() : "";
  let afterClose: (() => void) | undefined;
  let closing = false;
  let returnChannel = "";

  const back = () => {
    if (closing) return;
    closing = true;
    window.history.back();
  };
  const close: Close = after => { afterClose = after; back(); };
  const openSheet: OpenSheet = (title, render) => {
    if (sheet() || closing) return;
    window.history.pushState({ ...route(), sheet: true }, "");
    setSheet({ title, render });
  };
  const open = () => {
    const id = chatIdentity();
    if (!id || closing || route().chat) return;
    const next = { tab: route().tab, chat: true };
    window.history.pushState(next, "");
    batch(() => { setChat(id); setRoute(next); });
  };
  const enterDirect = (code: string) => {
    if (!sheet() || closing || !inChat() || !currentChannelId() || !dmOf(code)) return;
    returnChannel = currentChannelId();
    const next = { ...route(), fromChannel: true };
    // Reuse the member sheet's history entry. Back now returns to the channel.
    window.history.replaceState(next, "");
    batch(() => {
      setSheet(undefined);
      setUi("atBottom", false);
      void selectDm(code);
      setChat(chatIdentity());
      setRoute(next);
    });
  };
  function choose(tab: Tab) {
    if (tab === route().tab || closing) return;
    if (tab === "channels") { back(); return; }
    const next = { tab };
    if (route().tab === "channels") window.history.pushState(next, "");
    else window.history.replaceState(next, "");
    setRoute(next);
  }
  createEffect(() => {
    const g = channelGuild();
    if (g) setLastGuild(g.id);
  });
  createEffect(() => {
    // Expiry changes guilds, messages and target separately. Pop this route once.
    if (ready() && route().chat && !inChat() && !closing) {
      closing = true;
      afterClose = undefined;
      window.history.go(-1 - Number(!!sheet()) - Number(!!route().fromChannel));
    }
  });
  onMount(() => {
    const here = window.history.state as Route | null;
    if (here?.tab === "profile") setRoute({ tab: here.tab });
    window.history.replaceState(route(), "");
    const pop = (event: PopStateEvent) => {
      closing = false;
      const target = event.state as Route | null;
      const next = target && tabs.some(t => t.id === target.tab) ? target : home;
      const then = afterClose;
      afterClose = undefined;
      batch(() => {
        setSheet(undefined);
        if (route().fromChannel && !next.fromChannel && next.chat) {
          setUi({ atBottom: false, target: NONE });
          void selectChannel(returnChannel);
          setChat(chatIdentity());
          returnChannel = "";
        } else if (!next.chat && chat()) {
          setUi({ atBottom: false, target: NONE });
          setChat("");
          returnChannel = "";
        }
        setRoute(next);
      });
      then?.();
    };
    window.addEventListener("popstate", pop);
    onCleanup(() => window.removeEventListener("popstate", pop));
  });
  const list = { positions, open, openSheet };
  const reconnecting = () => connected().filter(p => {
    const phase = session.gateways[p].status;
    return (phase === "offline" || phase === "reconnecting") && (!inChat() || p === activePlatform());
  });
  return <>
    <Show when={session.error}>
      <div class="warning line" role="alert"><span class="grow">{session.error}</span>
        <button class="tool" aria-label="关闭提示" onClick={() => setSession("error", null)}><X /></button>
      </div>
    </Show>
    <For each={reconnecting()}>{p =>
      <button class="warning" onClick={() => void recover(p)}>{p.toUpperCase()} · {statusText[session.gateways[p].status]}，点此重连</button>
    }</For>
    <Show when={inChat()} keyed fallback={<>
      <Switch>
        <Match when={route().tab === "channels"}><Channels {...list} lastGuild={lastGuild()} /></Match>
        <Match when={route().tab === "dm"}><DirectMessages {...list} filter={filter()} choose={setFilter} /></Match>
        <Match when={route().tab === "profile"}><Profile {...props} openSheet={openSheet} /></Match>
      </Switch>
      <VoiceDock openSheet={openSheet} />
      <nav class="bottomnav" aria-label="主导航">
        <For each={tabs}>{tab => <button aria-current={route().tab === tab.id ? "page" : undefined} onClick={() => choose(tab.id)}>
          <span class="navicon"><tab.Icon /><Show when={tab.id === "dm"}><Unread count={dmUnreadTotal()} /></Show></span>
          {tab.label}
        </button>}</For>
      </nav>
    </>}>
      {id => <Chat id={id} obscured={!!sheet()} openSheet={openSheet} enterDirect={enterDirect} back={back} />}
    </Show>
    <Show when={sheet()} keyed>{panel =>
      <Sheet title={panel.title} close={back}>{panel.render(close)}</Sheet>
    }</Show>
  </>;
}

export default function App() {
  const saved = localStorage.getItem("cdapp.theme");
  const [theme, setTheme] = createSignal<Theme>(saved === "dark" || saved === "light" ? saved : "system");
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const applyTheme = () => {
    document.documentElement.dataset.theme = theme() === "system" ? (dark.matches ? "dark" : "light") : theme();
  };
  createEffect(applyTheme);
  dark.addEventListener("change", applyTheme);
  onCleanup(() => dark.removeEventListener("change", applyTheme));
  onMount(() => {
    window.history.replaceState(home, "");
    if (hasBridge()) {
      onCleanup(watchConnection());
      void boot();
    }
  });
  return <main>
    <Show when={ready()} fallback={<Gate />}>
      <Workspace theme={theme()} change={t => { localStorage.setItem("cdapp.theme", t); setTheme(t); }} />
    </Show>
  </main>;
}
