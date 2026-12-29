import { For, Match, Show, Switch, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import Hash from "lucide-solid/icons/hash";
import Lock from "lucide-solid/icons/lock";
import type { OpenSheet } from "./App";
import { VoiceRow } from "./Voice";
import Refresh from "lucide-solid/icons/refresh-cw";
import {
  accessState, canOpenChat, channelCapsIn, dmKey, guildById, guildUnread, loadDms,
  readableIn, selectChannel, selectDm, selectGuild, session, visibleIn,
} from "../../src/stores/session";
import type { Channel, Guild, Platform } from "../../src/stores/types";
import { ui } from "../../src/stores/ui";
import { Avatar, Badge, Filters, Scene, Unread } from "./parts";
import { channelGuild, clockTime, displayText, refreshList, statusText } from "./session";

export type Filter = "全部" | "KOOK" | "OOPZ";
type ListProps = { positions: Map<string, number>; open: () => void; openSheet: OpenSheet };

function restoreScroll(el: HTMLElement, positions: Map<string, number>, key: string) {
  el.scrollTop = positions.get(key) ?? 0;
  const save = () => positions.set(key, el.scrollTop);
  el.addEventListener("scroll", save);
  onCleanup(() => el.removeEventListener("scroll", save));
}

function Preview(props: { msgKey: string; draftKey: string; fallback: string }) {
  const draft = () => ui.drafts[props.draftKey];
  const latest = () => session.messages[props.msgKey]?.slice(-1)[0];
  const summary = () => {
    const msg = latest();
    if (session.outbox[props.msgKey]?.length) return "有待发送的消息";
    if (msg) return displayText(msg);
    return props.fallback;
  };
  return <Show when={draft() || summary()}>
    <div class="meta clip"><Show when={draft()} fallback={summary()}>
      <span class="draft">[草稿] </span>{draft()}
    </Show></div>
  </Show>;
}

function ChannelRow(props: { guild: Guild; channel: Channel; platform: Platform; open: () => void; openSheet: OpenSheet }) {
  const ch = props.channel;
  const canRead = () => canOpenChat(props.guild, ch) && readableIn(props.guild.id, props.platform, ch);
  const caps = () => channelCapsIn(props.guild.id, props.platform, ch);
  const unread = () => session.unread[ch.id];
  const open = () => {
    if (!canRead()) return;
    void selectChannel(ch.id);
    props.open();
  };
  if (ch.type === "voice") return <VoiceRow id={ch.id} channel={ch} guildId={props.guild.id}
    openChat={open} openSheet={props.openSheet} platform={props.platform} canRead={canRead()}
    unread={!!unread()?.unread} mentions={unread()?.mentions ?? 0} />;
  return <button class="channel" disabled={!canRead()} classList={{ fresh: unread()?.unread }} onClick={open}>
    <Switch fallback={<Hash />}>
      <Match when={!canRead() || !caps()?.canSend}><Lock /></Match>
    </Switch>
    <div class="grow">
      <strong class="clip">{ch.name}</strong>
      <Show when={canRead()} fallback={
        <div class="meta">暂无查看权限</div>
      }>
        <Preview msgKey={ch.id} draftKey={"channel:" + ch.id} fallback={ch.preview || ch.topic || (!caps()?.canSend ? "只读" : "")} />
      </Show>
    </div>
    <Show when={canRead() && unread()?.unread}>
      <Show when={unread()?.mentions} fallback={<span class="dot" aria-label="有未读消息" />}>
        <Unread count={unread().mentions} />
      </Show>
    </Show>
  </button>;
}

function GuildPanel(props: ListProps & { guild: Guild }) {
  const g = props.guild;
  const platform = () => g.platform ?? "kook";
  const groups = createMemo(() => g.groups.map(grp => ({
    group: grp, channels: grp.channels.filter(ch => ch.type !== "unknown" && visibleIn(g.id, platform(), ch)),
  })).filter(it => it.channels.length));
  let list!: HTMLDivElement;
  onMount(() => restoreScroll(list, props.positions, "guild-" + g.id));
  return <div class="guild scroll grow" ref={list}>
    <section class="hero">
      <Scene />
      <h2 class="clip">{g.name}</h2>
      <div class="line"><b>{platform().toUpperCase()}</b> · {statusText[session.gateways[platform()].status]}</div>
    </section>
    <Switch>
      <Match when={g.failed || accessState(g.id) === "failed"}>
        <div class="empty">频道或权限加载失败<button class="link" onClick={() => void selectGuild(g.id)}>重新加载</button></div>
      </Match>
      <Match when={!g.loaded || accessState(g.id) === "loading"}><div class="empty" role="status">正在加载频道…</div></Match>
      <Match when={true}>
        <For each={groups()} fallback={<div class="empty">暂无可见频道</div>}>{item =>
          <section>
            <h3 class="clip">{item.group.loose ? "频道" : item.group.name || "未分组"}</h3>
            <For each={item.channels}>{ch =>
              <ChannelRow guild={g} channel={ch} platform={platform()} open={props.open} openSheet={props.openSheet} />
            }</For>
          </section>
        }</For>
      </Match>
    </Switch>
  </div>;
}

export function Channels(props: ListProps & { lastGuild: string }) {
  let rail!: HTMLElement;
  const [refreshing, setRefreshing] = createSignal(false);
  const refresh = async () => {
    if (refreshing()) return;
    setRefreshing(true);
    try { await refreshList(); } finally { setRefreshing(false); }
  };
  onMount(() => {
    restoreScroll(rail, props.positions, "rail");
    const selected = guildById(props.lastGuild) ?? session.guilds[0];
    if (!channelGuild() && selected) void selectGuild(selected.id);
  });
  return <>
    <header class="topbar">
      <img class="logo" src="/icon.svg" alt="" width="29" height="29" /><h1>频道</h1>
      <button class="tool end" disabled={refreshing()} aria-label="刷新服务器" onClick={() => void refresh()}><Refresh classList={{ spinning: refreshing() }} /></button>
    </header>
    <Show when={session.loadFailed || session.oopzLoadFailed}>
      <button class="warning" onClick={() => void refresh()}>
        {[session.loadFailed && "KOOK", session.oopzLoadFailed && "OOPZ"].filter(Boolean).join("、")} 列表加载失败，点此重试
      </button>
    </Show>
    <div class="channels">
      <nav class="servers scroll" ref={rail} aria-label="服务器">
        <For each={session.guilds}>{g =>
          <button class="server" aria-label={g.name + " · " + (g.platform ?? "kook").toUpperCase()}
            aria-pressed={ui.view === g.id} onClick={() => void selectGuild(g.id)}>
            <Avatar src={g.icon} name={g.name} size={43} />
            <span class="corner" classList={{ purple: g.platform === "oopz" }}>{g.platform === "oopz" ? "O" : "K"}</span>
            <Show when={guildUnread(g.id).unread}><i /></Show>
          </button>
        }</For>
      </nav>
      <Show when={channelGuild()} keyed fallback={
        <div class="guild scroll empty">
          {session.guilds.length ? "请选择服务器" : "还没有可显示的服务器"}
          <button class="link" disabled={refreshing()} onClick={() => void refresh()}>刷新列表</button>
        </div>
      }>{guild => <GuildPanel {...props} guild={guild} />}</Show>
    </div>
  </>;
}

export function DirectMessages(props: ListProps & { filter: Filter; choose: (v: Filter) => void }) {
  const visible = () => session.dms.filter(t => props.filter === "全部" || (t.platform ?? "kook").toUpperCase() === props.filter);
  const state = () => session.dmList;
  onMount(() => { if (!state().loaded && !state().loading) void loadDms(); });
  return <>
    <header class="topbar">
      <h1>私信</h1>
      <button class="tool end" disabled={state().loading} aria-label="刷新私信" onClick={() => void loadDms()}><Refresh classList={{ spinning: state().loading }} /></button>
    </header>
    <Filters<Filter> items={["全部", "KOOK", "OOPZ"]} selected={props.filter} choose={props.choose} />
    <Show when={props.filter} keyed>{filter => {
      let list!: HTMLDivElement;
      onMount(() => restoreScroll(list, props.positions, "dm-" + filter));
      return <div class="conversations scroll" ref={list}>
        <Show when={state().failed}><button class="warning" onClick={() => void loadDms()}>私信加载失败，点此重试</button></Show>
        <For each={visible()} fallback={<div class="empty">{state().loading ? "正在加载私信…" : "暂无私信"}</div>}>{t => {
          const title = () => t.target.nickname || t.target.username || t.target.id;
          return <button class="conversation" onClick={() => { void selectDm(t.code); props.open(); }}>
            <Avatar src={t.target.avatar} name={title()} size={46} />
            <div class="line grow conversation-body">
              <div class="grow">
                <div class="line"><strong class="clip">{title()}</strong><Badge platform={t.platform ?? "kook"} /></div>
                <Preview msgKey={dmKey(t.code)} draftKey={dmKey(t.code)} fallback={t.preview} />
              </div>
              <div class="tail"><time>{clockTime(t.latestAt)}</time><Unread count={t.unread} /></div>
            </div>
          </button>;
        }}</For>
        <Show when={filter !== "OOPZ" && state().page < state().pageTotal && state().loaded && session.me}>
          <button class="link more" disabled={state().loading} onClick={() => void loadDms(true)}>加载更多私信</button>
        </Show>
      </div>;
    }}</Show>
  </>;
}
