import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import Headphones from "lucide-solid/icons/headphones";
import Lock from "lucide-solid/icons/lock";
import Mic from "lucide-solid/icons/mic";
import MicOff from "lucide-solid/icons/mic-off";
import PhoneOff from "lucide-solid/icons/phone-off";
import Volume2 from "lucide-solid/icons/volume-2";
import X from "lucide-solid/icons/x";
import ChevronRight from "lucide-solid/icons/chevron-right";
import { errorText } from "../../src/lib/api";
import { rawInvoke } from "../../src/lib/api/invoke";
import {
  cancelPassword, channelById, enterVoice, guildById, pwPrompt, voiceBlockIn,
} from "../../src/stores/session";
import {
  disconnectVoice, dismissVoice, isSpeaking, mic, micFailed, micText, output, setMuted,
  voice, voiceActive, voiceStatusText, type VoicePeer,
} from "../../src/stores/voice";
import type { Channel, Platform } from "../../src/stores/types";
import { Avatar, Badge, Unread } from "./parts";
import Microphone, { testingMic } from "./Microphone";
import type { Close, OpenSheet } from "./App";

type Room = { id: string; guildId: string; platform: Platform };
const checks = {
  playback: "手机音频输出",
  codec: "Opus 编解码与混音",
  webrtc: "KOOK · WebRTC 初始化",
  agora: "OOPZ · 声网组件加载",
};
type CheckResults = Record<keyof typeof checks, boolean> & { issue?: string };
const [checkingDevices, setCheckingDevices] = createSignal(false);
const [lastLoss, setLastLoss] = createSignal("");

// Only retain a time, platform and broad failure category for this app session.
export function watchVoiceHealth() {
  createEffect(() => {
    if (voice.phase !== "reconnecting" || !voice.platform) return;
    const reason = voice.message || "";
    const kind = /唤醒|休眠/.test(reason) ? "系统唤醒" :
      /信令|网关|WebSocket/i.test(reason) ? "信令中断" :
      /媒体|推流|拉流|ICE/.test(reason) ? "媒体连接中断" :
      /超时/.test(reason) ? "连接超时" : "语音连接中断";
    const now = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    setLastLoss(`${voice.platform.toUpperCase()} · ${now} · ${kind}`);
  });
}

function VoiceDiagnostics() {
  const [tab, setTab] = createSignal("麦克风");
  return <>
    <div class="filters" role="group" aria-label="选择语音检测">
      <For each={["麦克风", "组件检测"]}>{title =>
        <button aria-pressed={tab() === title} disabled={checkingDevices()}
          onClick={() => setTab(title)}><span>{title}</span></button>
      }</For>
    </div>
    <Show when={tab() === "麦克风"} fallback={<DeviceCheck />}>
      <div class="voice-panel">
        <div class="voice-origin line"><Badge platform="kook" />本机麦克风</div>
        <Microphone platform="kook" local />
      </div>
    </Show>
    <Show when={lastLoss()}><p class="meta">最近一次重连 · {lastLoss()}</p></Show>
  </>;
}

function DeviceCheck() {
  const [result, setResult] = createSignal<CheckResults>();
  const [error, setError] = createSignal("");
  async function run() {
    if (checkingDevices() || testingMic() || voiceActive()) return;
    setCheckingDevices(true);
    setError("");
    setResult(undefined);
    try { setResult(await rawInvoke<CheckResults>("voice_check")); }
    catch (e) { setError(errorText(e)); }
    finally { setCheckingDevices(false); }
  }
  return <section class="voice-panel">
    <p class="meta">本地检测会短暂打开静音输出，无需加入频道或使用麦克风。实际收听和通话效果需要在频道里确认。</p>
    <For each={Object.keys(checks) as (keyof typeof checks)[]}>{key =>
      <div class="voice-person line"><span class="grow">{checks[key]}</span>
        <span class="meta" classList={{ danger: result()?.[key] === false }}>
          {result() ? (result()?.[key] ? "通过" : "未通过") : "待检测"}
        </span>
      </div>
    }</For>
    <Show when={error() || result()?.issue}>{issue => <p class="danger" role="alert">{issue()}</p>}</Show>
    <button class="voice-join" disabled={checkingDevices() || testingMic() || voiceActive()} onClick={() => void run()}>
      {voiceActive() ? "请先退出语音频道" : checkingDevices() ? "检测中…" : result() ? "重新检测" : "开始检测"}
    </button>
  </section>;
}

export function VoiceCheck(props: { openSheet: OpenSheet }) {
  return <button class="info" onClick={() => props.openSheet("语音检测", () => <VoiceDiagnostics />)}>
    <Headphones /><span class="grow">语音检测</span><ChevronRight />
  </button>;
}

const current = (room: Room) => voice.channelId === room.id && voice.platform === room.platform;
const connected = () => voice.phase === "connected";
const blocked = () => !!voice.me?.serverMute || voice.me?.permissionSay === false;
const micOpen = () => !mic.muted && !micFailed() && !blocked();
const roomName = (room: Room) => channelById(room.id)?.channel.name || "语音频道";
const describe = () => {
  if (voice.phase === "reconnecting" && !voice.maxAttempts) return "正在重连";
  if (!connected()) return voiceStatusText();
  if (blocked()) return "仅收听 · 已被禁麦";
  if (mic.busy && mic.muted) return "正在切换麦克风";
  if (!mic.muted || micFailed()) return micText();
  return output.active ? "收听中 · 已静音" : "正在连接音频";
};
const problem = () => voice.phase === "disconnected" ? voice.message : mic.message || output.message;
function quit() {
  cancelPassword();
  if (voiceActive()) void disconnectVoice();
  else dismissVoice();
}

function openRoom(openSheet: OpenSheet, room: Room) {
  openSheet(roomName(room), close => <VoicePanel {...room} close={close} />);
}

export function VoiceRow(props: Room & {
  channel: Channel; openSheet: OpenSheet; openChat: () => void; canRead: boolean;
  unread: boolean; mentions: number;
}) {
  const channel = () => props.channel;
  const joined = () => current(props) && voiceActive();
  const count = () => joined() && voice.me ? voice.peers.length + 1 : channel().users?.length ?? 0;
  const denied = () => !joined() && voiceBlockIn(props.guildId, props.platform, channel()) === "denied";
  const show = () => openRoom(props.openSheet, { id: props.id, guildId: props.guildId, platform: props.platform });
  const hint = () => {
    if (denied()) return "暂无加入权限";
    const users = count() + (channel().limit ? "/" + channel().limit : "") + " 人";
    if (joined()) return connected() ? "已加入 · " + users : voiceStatusText();
    return users + (props.canRead ? " · 文字聊天" : channel().password ? " · 需要密码" : " · 语音频道");
  };
  return <div class="voice-row line" classList={{ joined: joined() }}>
    <button class="channel grow" classList={{ fresh: props.canRead && props.unread }}
      onClick={() => props.canRead ? props.openChat() : show()}>
      <Show when={!denied()} fallback={<Lock />}><Volume2 /></Show>
      <div class="grow">
        <strong class="clip">{channel().name}</strong>
        <div class="meta clip">{hint()}</div>
      </div>
      <Show when={props.canRead && props.unread}>
        <Show when={props.mentions} fallback={<span class="dot" aria-label="有未读消息" />}>
          <Unread count={props.mentions} />
        </Show>
      </Show>
    </button>
    <button class="voice-entry" disabled={denied()} onClick={show}
      aria-label={(joined() ? "查看语音 " : "加入语音 ") + channel().name}>
      <span>{joined() ? "详情" : "加入"}</span>
    </button>
  </div>;
}

function MicButton(props: { expanded?: boolean }) {
  const label = () => blocked() ? "已禁麦" : micOpen() ? "静音" : micFailed() ? "重试开麦" : "开麦";
  return <button class="voice-mic" classList={{ open: micOpen(), expanded: props.expanded }}
    aria-label={label()} aria-pressed={micOpen()} aria-busy={mic.busy}
    disabled={mic.busy || !connected() || !voice.me || blocked()}
    onClick={() => void setMuted(micOpen())}>
    <Show when={micOpen()} fallback={<MicOff />}><Mic /></Show>
    <Show when={props.expanded}>{label()}</Show>
  </button>;
}

function LeaveButton(props: { expanded?: boolean; close?: Close }) {
  const active = () => voiceActive();
  const label = () => !active() ? "关闭语音提示" : voice.phase === "connecting" ? "取消连接" : "退出语音";
  return <button class="voice-end" classList={{ expanded: props.expanded }} aria-label={label()}
    onClick={() => { quit(); props.close?.(); }}>
    <Show when={active()} fallback={<X />}><PhoneOff /></Show>
    <Show when={props.expanded}>{label()}</Show>
  </button>;
}

function Speaker(props: { peer: VoicePeer; self?: boolean }) {
  const talking = () => isSpeaking(props.peer.id);
  const off = () => props.self ? !micOpen() : props.peer.micOff || props.peer.serverMute;
  return <div class="voice-person line" classList={{ talking: talking() }}>
    <Avatar name={props.peer.name} src={props.peer.avatar} size={34} />
    <span class="grow clip">{props.peer.name || "频道成员"}{props.self ? "（我）" : ""}</span>
    <Show when={talking()} fallback={<Show when={off()}><MicOff aria-label="已静音" /></Show>}>
      <span class="meta">正在说话</span><Volume2 />
    </Show>
  </div>;
}

function VoicePanel(props: Room & { close: Close }) {
  const [password, setPassword] = createSignal("");
  const [checking, setChecking] = createSignal(false);
  const here = () => current(props);
  const active = () => here() && voiceActive();
  const channel = () => channelById(props.id)?.channel;
  const prompt = () => pwPrompt.channelId === props.id;
  const needsPassword = () => channel()?.password || prompt();
  const denied = () => {
    const ch = channel();
    return !ch || voiceBlockIn(props.guildId, props.platform, ch) === "denied";
  };
  const error = () => prompt() ? pwPrompt.error : here() && voice.phase === "disconnected" ?
    voice.message || voiceStatusText() : null;
  const join = async (event: SubmitEvent) => {
    event.preventDefault();
    if (checking() || testingMic() || checkingDevices() || denied() || (needsPassword() && !password())) return;
    const value = password();
    setPassword("");
    setChecking(true);
    try { await enterVoice(props.id, value || null, props.platform); }
    finally { setChecking(false); }
  };
  onCleanup(() => {
    if (checking() && !active()) cancelPassword();
    setPassword("");
  });
  return <section class="voice-panel">
    <div class="line voice-origin"><Badge platform={props.platform} />
      <span class="clip">{guildById(props.guildId)?.name}</span>
    </div>
    <Show when={active()} fallback={
      <form onSubmit={join}>
        <Show when={channel()?.users?.length}>
          <div class="voice-preview line">
            <For each={channel()?.users?.slice(0, 5)}>{user =>
              <Avatar name={user.name} src={user.avatar} size={30} />
            }</For>
            <span class="meta">{channel()?.users?.length} 人在线</span>
          </div>
        </Show>
        <p class="meta">{denied() ? "暂无加入该语音频道的权限" : voiceActive() ?
          "加入后将离开当前语音频道，并保持静音。" :
          "频道成员会看到你在线。加入时默认静音，开麦后切到后台会继续传声。"}</p>
        <Show when={!denied()}><p class="meta">允许通知后，可在通知栏闭麦或退出语音。</p></Show>
        <Show when={needsPassword() && !denied()}>
          <input aria-label="频道密码" placeholder="输入频道密码" type="password" autocomplete="off"
            value={password()} onInput={e => setPassword(e.currentTarget.value)} />
        </Show>
        <Show when={error()}>{text => <p class="danger" role="alert">{text()}</p>}</Show>
        <button class="voice-join" disabled={checkingDevices() || testingMic() || checking() || denied() || !!needsPassword() && !password()}>
          <Headphones />{checking() ? "正在检查权限" : voiceActive() ? "切换并静音加入" : "静音加入"}
        </button>
      </form>
    }>
      <div class="voice-status line">
        <Headphones /><span class="grow" role="status">{describe()}</span>
        <Show when={connected() && voice.rtt != null}><span class="meta">{voice.rtt} ms</span></Show>
      </div>
      <div class="voice-actions line">
        <MicButton expanded /><LeaveButton expanded close={props.close} />
      </div>
      <Show when={problem()}>{text => <p class="danger" role="alert">{text()}</p>}</Show>
      <p class="meta">切到后台会保持当前开麦状态。允许通知后可在通知栏闭麦或退出，断线重连后需重新开麦。</p>
      <Microphone platform={props.platform} />
      <Show when={lastLoss().startsWith(props.platform.toUpperCase())}>
        <p class="meta">最近一次重连 · {lastLoss()}</p>
      </Show>
      <Show when={voice.me}>{me => <>
        <h3>频道成员 · {voice.peers.length + 1}</h3>
        <Speaker peer={me()} self />
        <For each={voice.peers}>{peer => <Speaker peer={peer} />}</For>
      </>}</Show>
    </Show>
  </section>;
}

export function VoiceDock(props: { openSheet: OpenSheet }) {
  const room = (): Room => ({ id: voice.channelId, guildId: voice.guildId, platform: voice.platform ?? "kook" });
  const speaking = () => voice.peers.find(p => isSpeaking(p.id));
  return <Show when={voice.phase !== "idle"}>
    <aside class="voice-dock line" aria-label="语音控制">
      <button class="voice-details grow line" aria-label="语音详情"
        onClick={() => openRoom(props.openSheet, room())}>
        <span class="voice-symbol" classList={{ sounding: !!speaking() || mic.level > 22 }}>
          <Headphones />
        </span>
        <div class="grow">
          <strong class="clip">{roomName(room())}</strong>
          <div class="meta clip" classList={{ danger: !!problem() }}>
            {problem() || (speaking() ? speaking()?.name + " 正在说话" : describe())}
          </div>
        </div>
      </button>
      <Show when={voiceActive()}><MicButton /></Show>
      <LeaveButton />
    </aside>
  </Show>;
}
