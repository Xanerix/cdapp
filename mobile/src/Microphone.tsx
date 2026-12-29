import { Show, createSignal, onCleanup, onMount } from "solid-js";
import { listen } from "@tauri-apps/api/event";
import Mic from "lucide-solid/icons/mic";
import Square from "lucide-solid/icons/square";
import { errorText } from "../../src/lib/api";
import { rawInvoke } from "../../src/lib/api/invoke";
import type { Platform } from "../../src/stores/types";
import { mic, voiceActive } from "../../src/stores/voice";

type Input = { gain: number; denoise: boolean };
type Levels = { request: number; input: number; output: number };
const [testing, setTesting] = createSignal(false);
export const testingMic = testing;

function Meter(props: { name: string; value: number }) {
  return <div class="input-meter line">
    <span class="meta">{props.name}</span>
    <div class="grow" role="meter" aria-label={props.name} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={props.value}>
      <div classList={{ high: props.value >= 94 }} style={{ width: props.value + "%" }} />
    </div>
    <span class="meta">{props.value}</span>
  </div>;
}

function advice(levels: Levels) {
  if (levels.input <= 2) return "几乎没收到声音。请检查系统麦克风开关、耳机和设备占用。";
  if (levels.output >= 95) return "输出接近上限。如果听起来有破音，可以调低增益。";
  if (levels.output + 10 < levels.input) return "处理后声音明显变小。试试关闭降噪，用相同距离和音量再测一次。";
  if (levels.input < 33 && levels.output < 45) return "采集到的声音偏轻。可以尝试靠近麦克风或换一副耳机，再调高增益。";
  return "本机已收到声音。可对比不同增益和降噪设置，再请频道里的朋友确认音量。";
}

export default function Microphone(props: { platform: Platform; local?: boolean; disabled?: boolean }) {
  const [settings, setSettings] = createSignal<Input>();
  const [levels, setLevels] = createSignal<Levels>();
  const [error, setError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [running, setRunning] = createSignal(false);
  const [waiting, setWaiting] = createSignal(false);
  const [done, setDone] = createSignal(false);
  let request = 0;
  let disposed = false;
  let saved: Input | undefined;
  const platform = props.platform;
  const store = async (next?: Input) => {
    if (saving()) return;
    setSaving(true);
    setError("");
    try {
      saved = await rawInvoke<Input>("voice_input", { platform, settings: next });
      setSettings(saved);
      if (next) { setDone(false); setLevels(undefined); }
    } catch (e) {
      setSettings(saved);
      setError(errorText(e));
    } finally { setSaving(false); }
  };
  onMount(() => void store());
  const stop = () => {
    if (!request) return;
    const id = request;
    request = 0;
    void rawInvoke("voice_mic_test_stop", { request:id }).catch(() => {});
  };
  onCleanup(() => { disposed = true; stop(); });
  const run = async () => {
    if (testing() || voiceActive() || saving() || props.disabled) return;
    const id = request = Date.now();
    setTesting(true);
    setRunning(true);
    setWaiting(true);
    setDone(false);
    setLevels(undefined);
    setError("");
    let remove: (() => void) | undefined;
    try {
      remove = await listen<Levels>("voice://sample", ({ payload }) => {
        if (request !== payload.request || disposed) return;
        setWaiting(false);
        setLevels(payload);
      });
      if (disposed || request !== id) return;
      const result = await rawInvoke<Levels>("voice_mic_test", { request:id });
      if (request === id && !disposed) {
        setLevels(result);
        setDone(true);
      }
    } catch (e) {
      if (request === id && !disposed) setError(errorText(e));
    } finally {
      remove?.();
      request = 0;
      setTesting(false);
      setWaiting(false);
      setRunning(false);
    }
  };
  const unavailable = () => saving() || testing() || !!props.disabled;
  return <section class="input-tools" aria-label="麦克风设置">
    <div class="line">
      <label class="grow" for="voice-gain">麦克风增益</label>
      <b>{settings()?.gain ?? "—"}%</b>
      <button class="link" disabled={unavailable() || !settings()} onClick={() => void store({ gain:100, denoise:settings()?.denoise ?? true })}>恢复 100%</button>
    </div>
    <input id="voice-gain" class="gain" type="range" min="50" max="200" step="5"
      value={settings()?.gain ?? 100} disabled={unavailable() || !settings()}
      onInput={e => setSettings({gain:e.currentTarget.valueAsNumber, denoise:settings()?.denoise ?? true})}
      onChange={e => void store({gain:e.currentTarget.valueAsNumber, denoise:settings()?.denoise ?? true})} />
    <div class="line meta input-scale"><span>50%</span><span>100%</span><span>150%</span><span>200%</span></div>
    <Show when={platform === "kook"}>
      <button class="line denoise-toggle" role="switch" aria-checked={settings()?.denoise ?? true}
        disabled={unavailable() || !settings()} onClick={() => void store({gain:settings()!.gain, denoise:!settings()!.denoise})}>
        <span class="grow">麦克风降噪</span><span class="input-toggle" />
      </button>
    </Show>
    <Show when={props.local} fallback={<Meter name="发言电平" value={mic.muted ? 0 : mic.level} />}>
      <p class="meta">用 KOOK 的采集和降噪流程检测 8 秒。请正常说话，声音只在本机处理，不保存、不上传。</p>
      <Meter name="采集输入" value={levels()?.input ?? 0} />
      <Meter name="处理输出" value={levels()?.output ?? 0} />
      <Show when={running()} fallback={
        <button class="voice-join" disabled={unavailable() || voiceActive() || !settings()} onClick={() => void run()}>
          <Mic />{voiceActive() ? "请先退出语音频道" : done() ? "再测一次" : "测试麦克风"}
        </button>
      }>
        <button class="voice-join stop-test" onClick={stop}><Square />{waiting() ? "取消检测" : "停止检测"}</button>
      </Show>
      <Show when={done() && levels()}>{sample => <p class="meta" role="status">
        上方显示本次峰值。{advice(sample())}
      </p>}</Show>
    </Show>
    <Show when={error()}><p class="danger" role="alert">{error()}</p></Show>
  </section>;
}
