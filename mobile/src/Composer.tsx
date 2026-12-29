import { For, Show, batch, createEffect, createSignal, onMount } from "solid-js";
import Paperclip from "lucide-solid/icons/paperclip";
import Send from "lucide-solid/icons/send";
import Smile from "lucide-solid/icons/face-slightly-smiling";
import X from "lucide-solid/icons/x";
import {
  SEND_BLOCK_TEXT, canSend, cancelUpload, discard, retry, sendBlock, stageFiles,
  submit, unstage, verify,
} from "../../src/stores/session";
import type { Outgoing, Platform } from "../../src/stores/types";
import { currentKey, setUi, ui } from "../../src/stores/ui";
import { chatIdentity } from "./session";
import type { OpenSheet } from "./App";

const emotes = ["😄", "😎", "🥹", "😆", "🤗", "🥳", "👍", "👏", "🌙", "🌊", "🐱", "✨", "🍊", "☕", "💙"];

export function Composer(props: {
  id: string; platform: Platform; title: string; openSheet: OpenSheet;
  onSent: () => void; setInput: (el: HTMLTextAreaElement) => void;
}) {
  const key = currentKey();
  const draft = () => ui.drafts[key] ?? "";
  const quote = () => ui.replies[key];
  const staged = () => ui.staged[key] ?? [];
  const [error, setError] = createSignal("");
  const canPost = () => canSend() && (!!draft().trim() || !!staged().length);
  let picker!: HTMLInputElement;
  let input: HTMLTextAreaElement | undefined;
  const resize = () => {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
  };
  createEffect(() => { draft(); resize(); });
  onMount(resize);
  function emojis() {
    if (!input) return;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    props.openSheet("表情", close => <div class="emotes">
      <For each={emotes}>{emoji =>
        <button onClick={() => {
          setUi("drafts", key, draft().slice(0, start) + emoji + draft().slice(end));
          close(() => {
            input?.focus({ preventScroll: true });
            input?.setSelectionRange(start + emoji.length, start + emoji.length);
          });
        }}>{emoji}</button>
      }</For>
    </div>);
  }
  function sendNow() {
    if (!canPost() || props.id !== chatIdentity() || currentKey() !== key) return;
    if (!submit(ui.target, draft(), quote())) return;
    batch(() => {
      setUi("drafts", key, "");
      setUi("replies", key, undefined);
      setError("");
    });
    props.onSent();
  }
  return <Show when={canSend()} fallback={
    <div class="readonly">{ui.target.kind === "dm" ? "此会话无法回复" : SEND_BLOCK_TEXT[sendBlock() ?? "none"]}</div>
  }>
    <Show when={quote()}>{q =>
      <div class="line quote"><span class="grow clip">回复 {q().author} · {q().text}</span>
        <button class="tool" aria-label="取消回复" onClick={() => setUi("replies", key, undefined)}><X /></button>
      </div>
    }</Show>
    <Show when={error()}><button class="warning" onClick={() => setError("")}>{error()}</button></Show>
    <Show when={staged().length}>
      <div class="files">
        <For each={staged()}>{f => <div class="line quote">
          <span class="grow clip">{f.name}</span><span class="meta">{Math.ceil(f.size / 1024)} KB</span>
          <button class="tool" aria-label="移除附件" onClick={() => unstage(key, f.id)}><X /></button>
        </div>}</For>
      </div>
    </Show>
    <div class="composer">
      <input hidden type="file" ref={picker} accept={props.platform === "oopz" ? "image/jpeg,image/png,image/webp,image/gif" : undefined}
        onChange={e => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (props.id === chatIdentity() && files.length) setError(stageFiles(ui.target, files).join("、"));
        }} />
      <button class="tool attach" aria-label={props.platform === "oopz" ? "添加图片" : "添加附件"} onClick={() => picker.click()}><Paperclip /></button>
      <div class="entry">
        <textarea ref={el => { input = el; props.setInput(el); }} rows={1} aria-label="输入消息" placeholder={"发消息到 " + props.title}
          value={draft()} onInput={e => setUi("drafts", key, e.currentTarget.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
              e.preventDefault();
              sendNow();
            }
          }} />
        <button class="tool" aria-label="表情" onClick={emojis}><Smile /></button>
      </div>
      <button class="tool send" disabled={!canPost()} aria-label="发送" onPointerDown={e => e.preventDefault()} onClick={sendNow}><Send /></button>
    </div>
  </Show>;
}

export function Delivery(props: { item: Outgoing }) {
  const o = props.item;
  const key = currentKey();
  const failed = () => o.status === "failed";
  const pending = () => o.status === "uncertain";
  const canRestore = () => !!o.file || !ui.drafts[key];
  return <div class="outgoing">
    <p>{o.file?.name ?? o.text}</p>
    <div class="line meta" role="status">
      <Show when={o.status === "uploading"}>
        上传中 {Math.round(100 * (o.file?.sent ?? 0) / Math.max(1, o.file?.size ?? 0))}%
        <button class="link" onClick={() => cancelUpload(o.channelId, o.localId)}>取消</button>
      </Show>
      <Show when={o.status === "sending"}>发送中…</Show>
      <Show when={failed() || pending()}>
        <span class="danger">{pending() ? "发送结果未知，请先核实" : "发送失败"} · {o.error}</span>
      </Show>
    </div>
    <Show when={failed() || pending()}>
      <div class="line delivery">
        <Show when={pending()} fallback={
          <button class="link" disabled={!canSend()} onClick={() => retry(o.channelId, o.localId)}>重试</button>
        }>
          <button class="link" onClick={() => void verify(o.channelId, o.localId)}>核实结果</button>
        </Show>
        <Show when={canRestore() && !pending()}>
          <button class="link" onClick={() => discard(o.channelId, o.localId, true)}>恢复草稿</button>
        </Show>
        <button class="link" onClick={() => discard(o.channelId, o.localId, false)}>移除</button>
      </div>
    </Show>
  </div>;
}
