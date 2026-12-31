import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../../src-tauri/src/share/receiver.js", import.meta.url), "utf8");
const origin = "http://tauri.localhost";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
type Packet = { kind: string; [key: string]: unknown };
type Hook = (event: Record<string, unknown>) => void;
type Port = {
  onmessage?: (event: { data: Packet }) => void;
  postMessage(packet: Packet): void;
  close(): void;
};

function receiver() {
  const parent = {};
  const output: Packet[] = [];
  const calls: unknown[][] = [];
  const hooks: Record<string, Hook> = {};
  const streams: ReadableStreamDefaultController<unknown>[] = [];
  let connect!: (event: { source: object; origin: string; ports: Port[] }) => void;
  const port: Port = {
    postMessage: (packet: Packet) => output.push(packet),
    close: () => calls.push(["close"]),
  };
  const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const engine = {
    on: (key: string, fn: Hook) => { hooks[key] = fn; },
    setRemoteStreamRenderSync: record("sync"),
    setPlaybackVolume: record("volume"),
    joinRoom: record("join"),
    leaveRoom: record("leave"),
    subscribeScreen: record("subscribe"),
    getRemoteStreamTrack: () => ({ readyState: "live" }),
    updateToken: record("token"),
  };
  runInNewContext(source, {
    parent, window: {}, console: {}, performance: { now: () => 1 },
    addEventListener: (kind: string, fn: typeof connect) => { if (kind === "message") connect = fn; },
    RTCPeerConnection: class {},
    MediaStreamTrackProcessor: class {
      readable = new ReadableStream({ start: (controller) => { streams.push(controller); } });
    },
    createImageBitmap: async () => ({}),
    VERTC: {
      events: new Proxy({}, { get: (_, key) => key }),
      setLogConfig() {},
      setParameter() {},
      createEngine: () => engine,
      destroyEngine: () => calls.push(["destroy"]),
    },
  });
  function open() {
    connect({ source: parent, origin, ports: [port] });
    send({ kind: "open", appId: "app", uid: "10", liver: "20", room: "r", token: "private", volume: 60 });
  }
  const send = (data: Packet) => port.onmessage!({ data });
  const frame = (i: number) => streams[i]!.enqueue({ displayWidth: 1280, displayHeight: 720, close: record("release") });
  const publish = (userId = "20", mediaType = 2) => hooks.onUserPublishScreen!({ userId, mediaType });
  return { open, send, parent, connect, port, frame, publish, hooks, output, calls };
}

test("播放页只接受指定父页面的一次握手，关闭与错误事件不带授权数据", async () => {
  const r = receiver();
  r.connect({ source: {}, origin, ports: [r.port] });
  r.connect({ source: r.parent, origin: "https://example.invalid", ports: [r.port] });
  expect(r.output).toEqual([]);
  r.open();
  r.connect({ source: r.parent, origin, ports: [r.port] });
  await flush();
  expect(r.calls).toContainEqual(["join", "private", "r", { userId: "10" }, {
    isAutoPublish: false, isAutoSubscribeVideo: false, isAutoSubscribeAudio: false,
  }]);
  r.hooks.onError!({ reason: "private" });
  r.hooks.onAutoplayFailed!({});
  r.send({ kind: "close" });
  await flush();
  expect(r.output).toEqual([{ kind: "ready" }, { kind: "joined" }, { kind: "failed" }, { kind: "closed" }]);
  expect(r.calls.slice(-3)).toEqual([["leave"], ["destroy"], ["close"]]);
});

test("只订阅目标屏幕，保留暂停、音量和续期，重新发布后能再次播放", async () => {
  const r = receiver();
  r.open();
  r.publish("30");
  r.publish("20", 1);
  r.publish();
  r.publish();
  await flush();
  expect(r.calls.filter(c => c[0] === "subscribe")).toEqual([["subscribe", "20", 3]]);
  r.frame(0);
  await flush();
  r.hooks.onRoomMessageReceived!({ userId: "30", message: "mute-video" });
  r.hooks.onRoomMessageReceived!({ userId: "20", message: "mute-video" });
  r.hooks.onUserUnpublishScreen!({ userId: "20", mediaType: 2 });
  r.send({ kind: "volume", volume: 0 });
  r.hooks.onTokenWillExpire!({});
  r.send({ kind: "token", token: "renewed" });
  r.hooks.onUserMessageReceived!({ userId: "20", message: "unmute-video" });
  r.publish();
  await flush();
  r.frame(1);
  await flush();
  expect(r.calls).toContainEqual(["token", "renewed"]);
  expect(r.calls.filter(c => c[0] === "volume")).toEqual([
    ["volume", "20", 1, 60], ["volume", "20", 1, 60],
    ["volume", "20", 1, 0], ["volume", "20", 1, 0],
  ]);
  expect(r.output.filter(p => p.kind === "paused")).toEqual([
    { kind: "paused", paused: true }, { kind: "paused", paused: false },
  ]);
  expect(r.output.map(p => p.kind)).toEqual([
    "ready", "joined", "size", "playing", "paused", "waiting", "expiring", "paused", "playing",
  ]);
  r.send({ kind: "close" });
  await flush();
  expect(r.calls.filter(c => c[0] === "release")).toHaveLength(2);
});

test("小窗仅保留一帧待确认，旧窗口的回执不能解除限制", async () => {
  const r = receiver();
  r.open();
  r.publish();
  await flush();
  r.send({ kind: "pip", seq: 2 });
  r.frame(0);
  await flush();
  r.send({ kind: "presented", seq: 1 });
  r.frame(0);
  await flush();
  const delivered = () => r.output.filter(p => p.kind === "pip").map(p => p.seq);
  expect(delivered()).toEqual([2]);
  r.send({ kind: "presented", seq: 2 });
  r.frame(0);
  await flush();
  expect(delivered()).toEqual([2, 2]);
  r.send({ kind: "close" });
  await flush();
});
