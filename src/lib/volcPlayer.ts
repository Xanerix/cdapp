import { Channel } from "@tauri-apps/api/core";
import { pipFrames } from "./pip";

type Open = {
  kind: "open";
  generation: number;
  appId: string;
  room: string;
  uid: string;
  liver: string;
  token: string;
  volume: number;
};
export type PlayerCommand = Open | { kind: "close" } | { kind: "volume"; volume: number } | { kind: "token"; token: string };
export type PlayerEvent =
  | { kind: "joined" | "waiting" | "playing" | "expiring" | "failed" | "closed" }
  | { kind: "paused"; paused: boolean }
  | { kind: "stats"; kbps: number; width: number; height: number; stalls: number }
  | { kind: "peer"; uid: string; joined: boolean };
type Reply = PlayerEvent | { kind: "ready" } | { kind: "size"; width: number; height: number }
  | { kind: "pip"; bitmap: ImageBitmap; seq: number };

const origin = "http://rtc.tauri.localhost";
const dev = import.meta.env.DEV && globalThis.location?.origin === "http://localhost:1420";

export function supportsPlayer() {
  return (dev || globalThis.location?.origin === "http://tauri.localhost") &&
    !!globalThis.HTMLCanvasElement?.prototype.transferControlToOffscreen && !!globalThis.MessageChannel;
}

export class VolcPlayer {
  readonly channel = new Channel<PlayerCommand>();
  private generation = 0;
  private frame?: HTMLIFrameElement;
  private port?: MessagePort;
  private opening?: Open;
  private original: HTMLCanvasElement | null = null;
  private surface?: HTMLCanvasElement;
  private pipSeq = 0;
  private pipChannel?: BroadcastChannel;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private done?: () => void;
  private closing?: Promise<void>;

  constructor(
    private readonly signal: (generation: number, event: PlayerEvent) => Promise<void>,
    private readonly onSize: (width: number, height: number) => void,
  ) {
    this.channel.onmessage = (command) => {
      if (this.closing) return;
      try {
        if (command.kind === "open") this.open(command);
        else if (command.kind === "close") void this.close();
        else if (!this.opening) this.port?.postMessage(command);
        else if (command.kind === "volume") this.opening.volume = command.volume;
        else this.opening.token = command.token;
      } catch {
        this.fail();
      }
    };
  }

  private emit(event: PlayerEvent) {
    void this.signal(this.generation, event).catch(() => this.close());
  }

  private fail = () => {
    if (!this.closing) this.emit({ kind: "failed" });
  };

  private open(command: Open) {
    this.generation = command.generation;
    this.opening = command;
    const frame = this.frame = document.createElement("iframe");
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
    frame.allow = "camera 'none'; microphone 'none'; display-capture 'none'; autoplay";
    frame.sandbox.add("allow-scripts", "allow-same-origin");
    frame.referrerPolicy = "no-referrer";
    frame.onerror = this.fail;
    frame.onload = () => {
      if (this.closing) return;
      if (this.port || !frame.contentWindow) return this.fail();
      const { port1, port2 } = new MessageChannel();
      this.port = port1;
      port1.onmessageerror = this.fail;
      port1.onmessage = ({ data }: MessageEvent<Reply>) => {
        try {
          this.receive(data);
        } catch {
          this.fail();
        }
      };
      frame.contentWindow.postMessage(null, dev ? location.origin : origin, [port2]);
    };
    if (dev) {
      frame.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none';
        script-src ${origin}; worker-src blob:; media-src blob:; style-src 'unsafe-inline';
        connect-src https://*.rtc.volcvideo.com wss://*.rtc.volcvideo.com https://*.volcvideos.com wss://*.volcvideos.com;
        form-action 'none'; base-uri 'none'"></head><body>
        <script src="${origin}/receiver.js"></script><script src="${origin}/rtc.js"></script></body></html>`;
    } else {
      frame.src = origin + "/";
    }
    document.body.append(frame);
  }

  private receive(data: Reply) {
    if (data.kind === "closed") return this.finish();
    if (data.kind === "pip") {
      if (!(data.bitmap instanceof ImageBitmap)) return this.fail();
      try {
        if (!this.pipChannel || this.pipSeq !== data.seq) return;
        this.pipChannel.postMessage(data.bitmap);
        this.ackTimer = setTimeout(this.fail, 2000);
      } finally {
        data.bitmap.close();
      }
      return;
    }
    if (this.closing) return;
    if (data.kind === "ready") {
      if (!this.opening) return;
      this.port?.postMessage(this.opening);
      this.opening = undefined;
      this.attach(this.original);
      if (this.pipSeq) this.pip(this.pipSeq);
    } else if (data.kind === "size") {
      this.onSize(data.width, data.height);
    } else {
      this.emit(data);
    }
  }

  private detach() {
    if (!this.surface) return;
    this.surface.remove();
    this.surface = undefined;
    if (this.original) {
      this.original.classList.add("screen-canvas");
      this.original.style.removeProperty("display");
    }
  }

  attach(canvas: HTMLCanvasElement | null) {
    this.detach();
    this.original = canvas;
    if (!this.port || this.opening || this.closing) return;
    try {
      if (!canvas) {
        this.port.postMessage({ kind: "surface", canvas: null });
        return;
      }
      const surface = canvas.cloneNode(false) as HTMLCanvasElement;
      surface.dataset.surface = "true";
      const target = surface.transferControlToOffscreen();
      this.surface = surface;
      canvas.classList.remove("screen-canvas");
      canvas.style.display = "none";
      canvas.after(surface);
      this.port.postMessage({ kind: "surface", canvas: target }, [target]);
    } catch {
      this.fail();
    }
  }

  private stopPip() {
    clearTimeout(this.ackTimer);
    this.pipChannel?.close();
    this.pipChannel = undefined;
    this.pipSeq = 0;
  }

  pip(seq: number) {
    this.stopPip();
    if (this.closing) return;
    this.pipSeq = seq;
    if (!this.port || this.opening) return;
    try {
      if (seq) {
        const channel = this.pipChannel = pipFrames(this.generation, seq);
        channel.onmessageerror = this.fail;
        channel.onmessage = ({ data }) => {
          if (channel !== this.pipChannel) return;
          clearTimeout(this.ackTimer);
          if (data !== "presented") return this.fail();
          this.port?.postMessage({ kind: "presented", seq });
        };
      }
      this.port.postMessage({ kind: "pip", seq });
    } catch {
      this.fail();
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = new Promise((resolve) => { this.done = resolve; });
    this.detach();
    this.original = null;
    this.stopPip();
    if (this.port && !this.opening) {
      this.closeTimer = setTimeout(() => this.finish(), 1500);
      this.port.postMessage({ kind: "close" });
    } else {
      this.finish();
    }
    return this.closing;
  }

  private finish() {
    if (!this.done) return;
    clearTimeout(this.closeTimer);
    this.opening = undefined;
    this.port?.close();
    this.port = undefined;
    this.frame?.remove();
    this.frame = undefined;
    this.done();
    this.done = undefined;
    if (this.generation) this.emit({ kind: "closed" });
  }
}
