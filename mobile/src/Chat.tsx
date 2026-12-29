import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import ArrowDown from "lucide-solid/icons/arrow-down";
import ArrowLeft from "lucide-solid/icons/arrow-left";
import Reply from "lucide-solid/icons/reply";
import Users from "lucide-solid/icons/users";
import {
  canSend, channelById, closeMembers, dmOf, ensureMembers, guildById, loadDmHistory,
  loadDmOlder, loadHistory, loadMoreMembers, loadOlder, openDmWith, platformMeId, readCurrent, refreshMembers, session,
} from "../../src/stores/session";
import type { Message } from "../../src/stores/types";
import { currentKey, currentMsgKey, setUi, ui } from "../../src/stores/ui";
import { Avatar, Badge } from "./parts";
import { Composer, Delivery } from "./Composer";
import { VoiceDock } from "./Voice";
import { activePlatform, author, chatIdentity, displayText, photos } from "./session";
import type { OpenSheet } from "./App";

function Members(props: { enterDirect: (code: string) => void }) {
  const platform = activePlatform();
  const [opening, setOpening] = createSignal("");
  const [error, setError] = createSignal("");
  let active = true;
  async function contact(id: string) {
    if (!id || opening()) return;
    setOpening(id);
    const code = await openDmWith(id, platform, value => {
      if (active) props.enterDirect(value);
    });
    if (active) {
      setOpening("");
      if (!code) setError(session.error || "无法打开私信，请重试");
    }
  }
  onMount(() => {
    setUi("showMembers", true);
    void ensureMembers();
  });
  onCleanup(() => {
    active = false;
    setUi("showMembers", false);
    closeMembers();
  });
  return <Show when={session.members}>{members => <>
    <p class="meta">{members().total} 名成员 · {members().online} 人在线</p>
    <Show when={error()}><p role="alert" class="danger">{error()}</p></Show>
    <For each={members().items}>{m =>
      <div class="info">
        <Avatar name={m.nickname || m.username} src={m.avatar} size={34} />
        <span class="grow clip">{m.nickname || m.username}</span><span class="meta">{m.online ? "在线" : "离线"}</span>
        <Show when={!m.bot && m.id && m.id !== platformMeId(platform)}>
          <button class="link" disabled={!!opening()} onClick={() => void contact(m.id)}>{opening() === m.id ? "打开中" : "发私信"}</button>
        </Show>
      </div>
    }</For>
    <Show when={members().loading}><p role="status">正在加载成员…</p></Show>
    <Show when={!members().loading && members().failed}>
      <button class="link more" onClick={() => void refreshMembers()}>加载失败，重试</button>
    </Show>
    <Show when={!members().loading && !members().failed && members().page < members().pageTotal}>
      <button class="link more" onClick={() => void loadMoreMembers()}>更多成员</button>
    </Show>
  </>}</Show>;
}

export function Chat(props: { id: string; obscured: boolean; back: () => void; openSheet: OpenSheet; enterDirect: (code: string) => void }) {
  const selected = { ...ui.target };
  if (selected.kind === "none") return null;
  const t = selected;
  const platform = activePlatform();
  const key = currentKey();
  const msgKey = currentMsgKey();
  const list = () => session.messages[msgKey] ?? [];
  const outbox = () => session.outbox[msgKey] ?? [];
  const history = () => session.history[msgKey];
  const title = () => {
    if (t.kind === "channel") return "# " + (channelById(t.channelId)?.channel.name ?? "频道");
    const peer = dmOf(t.chatId)?.target;
    return peer?.nickname || peer?.username || "私信";
  };
  let input: HTMLTextAreaElement | undefined;
  let feed!: HTMLDivElement;
  let items!: HTMLDivElement;
  let frame = 0;
  let restoring = false;
  let alive = true;
  const [pinned, setPinned] = createSignal(true);
  const present = () => alive && props.id === chatIdentity();
  const mark = () => {
    if (!present()) return;
    const bottom = pinned() && !props.obscured && !document.hidden && document.hasFocus()
      && !!session.messages[msgKey] && !history()?.loading && !history()?.failed;
    setUi("atBottom", bottom);
    if (bottom) readCurrent();
  };
  const onScroll = () => {
    if (restoring) return;
    setPinned(feed.scrollHeight - feed.scrollTop - feed.clientHeight < 42);
    mark();
  };
  function recalculate() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!present() || restoring) return;
      if (pinned()) feed.scrollTop = feed.scrollHeight;
      mark();
    });
  }
  const bottom = () => { setPinned(true); recalculate(); };
  async function earlier() {
    if (restoring || history()?.loading || !present()) return;
    if (!list().length) {
      await (t.kind === "dm" ? loadDmHistory(t.chatId) : loadHistory(t.channelId));
      return;
    }
    const anchor = feed.querySelector<HTMLElement>(".post");
    const before = anchor?.getBoundingClientRect().top;
    restoring = true;
    setUi("atBottom", false);
    try {
      await (t.kind === "dm" ? loadDmOlder(t.chatId) : loadOlder(t.channelId));
    } finally {
      restoring = false;
      if (present() && anchor?.isConnected && before !== undefined) {
        feed.scrollTop += anchor.getBoundingClientRect().top - before;
        onScroll();
      }
    }
  }
  function reply(m: Message) {
    if (!canSend() || !present()) return;
    setUi("replies", key, {
      id: m.id, authorId: m.author, author: author(m, platform).name,
      content: m.content, type: m.type, text: displayText(m), sticker: m.sticker,
      item: m.item, embeds: m.embeds, platform,
    });
    input?.focus({ preventScroll: true });
  }
  function photo(url: string) {
    props.openSheet("查看图片", () => <img class="full-photo" referrerpolicy="no-referrer" src={url} alt="消息图片" />);
  }
  createEffect(() => {
    list()[list().length - 1]?.id;
    outbox().length;
    history()?.loading;
    if (props.obscured) setUi("atBottom", false);
    recalculate();
  });
  onMount(() => {
    const observer = new ResizeObserver(recalculate);
    observer.observe(feed);
    observer.observe(items);
    window.addEventListener("focus", recalculate);
    window.addEventListener("blur", mark);
    document.addEventListener("visibilitychange", mark);
    onCleanup(() => {
      alive = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("focus", recalculate);
      window.removeEventListener("blur", mark);
      document.removeEventListener("visibilitychange", mark);
      setUi("atBottom", false);
    });
  });
  return <>
    <header class="topbar chatbar">
      <button class="tool" aria-label="返回" onClick={props.back}><ArrowLeft /></button>
      <div class="grow">
        <div class="line"><h2 class="clip">{title()}</h2><Badge platform={platform} /></div>
        <Show when={t.kind === "channel" && guildById(t.guildId)?.name}>
          {name => <div class="meta clip">{name()}</div>}
        </Show>
      </div>
      <Show when={t.kind === "channel"}>
        <button class="tool" aria-label="频道成员" onClick={() => props.openSheet("频道成员", () => <Members enterDirect={props.enterDirect} />)}><Users /></button>
      </Show>
    </header>
    <VoiceDock openSheet={props.openSheet} />
    <div class="timeline">
      <div ref={feed} class="scroll feed" onScroll={onScroll}>
        <div ref={items}>
          <Show when={!history()?.end || history()?.failed}>
            <button class="link more" disabled={history()?.loading} onClick={() => void earlier()}>
              {history()?.loading ? "正在加载消息…" : history()?.failed ? "加载失败，点此重试" : "加载更早的消息"}
            </button>
          </Show>
          <Show when={history()?.end && !list().length && !outbox().length}><p class="empty">暂无消息</p></Show>
          <For each={list()}>{(msg, index) => {
            const user = () => author(msg, platform);
            const images = createMemo(() => photos(msg));
            const day = () => msg.time.split(" ")[0];
            const sameDay = () => index() > 0 && list()[index() - 1]?.time.split(" ")[0] === day();
            return <>
              <Show when={!sameDay()}><div class="day">{day()}</div></Show>
              <article class="post">
                <Avatar name={user().name} src={user().avatar} size={38} />
                <div class="grow">
                  <div class="line">
                    <strong class="clip">{user().name}</strong><time>{msg.short}</time>
                    <Show when={msg.updatedAt}><span class="meta">已编辑</span></Show>
                    <Show when={canSend() && !msg.system && !msg.id.startsWith("local-")}>
                      <button class="reply-action end" aria-label="回复" onClick={() => reply(msg)}><Reply /></button>
                    </Show>
                  </div>
                  <Show when={msg.quote}>{q =>
                    <div class="excerpt clip">{q().gone ? "原消息已删除" : q().author + " · " + q().text}</div>
                  }</Show>
                  <Show when={!images().length || msg.type !== 2}><p>{displayText(msg)}</p></Show>
                  <For each={images()}>{url =>
                    <button class="photo" onClick={() => photo(url)}>
                      <img src={url} alt="消息图片" loading="lazy" referrerpolicy="no-referrer" />
                    </button>
                  }</For>
                  <Show when={msg.reactions?.length}>
                    <div class="reactions"><For each={msg.reactions}>{r => <span>{r.name} {r.count}</span>}</For></div>
                  </Show>
                </div>
              </article>
            </>;
          }}</For>
          <For each={outbox()}>{item => <Delivery item={item} />}</For>
        </div>
      </div>
      <Show when={!pinned()}><button class="tool latest" aria-label="回到最新消息" onClick={bottom}><ArrowDown /></button></Show>
    </div>
    <Composer id={props.id} title={title()} platform={platform} setInput={el => { input = el; }} openSheet={props.openSheet} onSent={bottom} />
  </>;
}
