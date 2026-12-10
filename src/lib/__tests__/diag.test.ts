import { beforeAll, beforeEach, expect, mock, test } from "bun:test";

type LogCall = { cmd: string; args: { level: string; message: string } };
const calls: LogCall[] = [];
let failNextIpc: unknown = null;

function installMocks() {
  mock.module("@tauri-apps/api/core", () => ({
    invoke: (cmd: string, args: any) => {
      if (cmd === "client_log") {
        calls.push({ cmd, args });
        return Promise.resolve();
      }
      if (failNextIpc !== null) {
        const err = failNextIpc;
        failNextIpc = null;
        return Promise.reject(err);
      }
      return Promise.resolve(null);
    },
    Channel: class {},
  }));
}

installMocks();

const diagMod = await import("../diag");
const invokeMod = await import("../api/invoke");
const convertMod = await import("../../stores/session/convert");
const userCardViewMod = await import("../../stores/userCardView");
const decoderMod = await import("../screenDecoder");

beforeAll(() => installMocks());

beforeEach(() => {
  calls.length = 0;
  failNextIpc = null;
  diagMod.resetDiagDedup();
});

test("scrubLogText 剥离查询参数并脱敏凭据、路径、手机号与控制字符", () => {
  const dirty = [
    "req https://www.kookapp.cn/api/v3/user/qr-code-info?content=qr-secret#hash",
    "ws wss://ws.oopz.cn/?v=91507&d=dev-id&s=sig-secret",
    "Authorization: Bearer tok_abcdef123456",
    'signature="oopz_sig_999" password=my_pw phone=13800138000',
    "win=C:\\Users\\alice\\AppData\\Roaming\\cdapp mac=/Users/bob/Library",
  ].join("\n");
  const clean = diagMod.scrubLogText(dirty);
  expect(clean.includes("\n")).toBe(false);
  expect(clean.includes("qr-secret")).toBe(false);
  expect(clean.includes("sig-secret")).toBe(false);
  expect(clean.includes("tok_abcdef123456")).toBe(false);
  expect(clean.includes("oopz_sig_999")).toBe(false);
  expect(clean.includes("my_pw")).toBe(false);
  expect(clean.includes("13800138000")).toBe(false);
  expect(clean.includes("alice")).toBe(false);
  expect(clean.includes("bob")).toBe(false);
  expect(clean.includes("https://www.kookapp.cn/api/v3/user/qr-code-info")).toBe(true);
  expect(clean.includes("[REDACTED]")).toBe(true);
  expect(clean.includes("[USER_HOME]")).toBe(true);
});

test("logUiAnomaly 在时间窗内去重并在过期后恢复记录", () => {
  expect(diagMod.logUiAnomaly("k1", "首次异常", "warn", 1_000)).toBe(true);
  expect(diagMod.logUiAnomaly("k1", "重复异常", "warn", 10_000)).toBe(false);
  expect(calls.length).toBe(1);
  expect(calls[0]!.args).toEqual({
    level: "warn",
    message: "界面预期异常 [k1] 首次异常",
  });
  expect(diagMod.logUiAnomaly("k1", "窗口后异常", "warn", 32_000)).toBe(true);
  expect(calls.length).toBe(2);
});

test("extractEngineTag 与 reportWebRuntimeEnv 输出前端环境且在 pip 窗口跳过", () => {
  expect(
    diagMod.extractEngineTag(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36 Edg/134.0.3124.51",
    ),
  ).toBe("WebView2/134.0.3124.51");
  expect(diagMod.extractEngineTag("Mozilla/5.0 AppleWebKit/605.1.15")).toBe("WebKit/605.1.15");

  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { search: "", href: "http://localhost:1420/", origin: "http://localhost:1420" },
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        userAgent: "Mozilla/5.0 Chrome/134.0.0.0 Edg/134.0.1.2",
        platform: "Win32",
        hardwareConcurrency: 16,
        language: "zh-CN",
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1.5, screen: { width: 2560, height: 1440 } },
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        documentElement: {
          dataset: { platform: "windows", theme: "dark" },
          hasAttribute: (n: string) => n === "data-backdrop",
        },
      },
    });

    diagMod.reportWebRuntimeEnv();
    expect(calls.length).toBe(1);
    expect(calls[0]!.args.level).toBe("info");
    expect(calls[0]!.args.message).toContain("前端环境 engine=WebView2/134.0.1.2");
    expect(calls[0]!.args.message).toContain("viewport=1280x800");
    expect(calls[0]!.args.message).toContain("dpr=1.50");
    expect(calls[0]!.args.message).toContain("backdrop=true");

    calls.length = 0;
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { search: "?pip=1", href: "http://localhost:1420/?pip=1", origin: "http://localhost:1420" },
    });
    diagMod.reportWebRuntimeEnv();
    expect(calls.length).toBe(0);
  } finally {
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else Reflect.deleteProperty(globalThis, "location");
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (origWin) Object.defineProperty(globalThis, "window", origWin);
    else Reflect.deleteProperty(globalThis, "window");
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("installGlobalErrorLogger 捕获未处理脚本错误、本地资源失败与 Promise 拒绝且忽略外部头像失败", () => {
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { search: "", href: "http://localhost:1420/", origin: "http://localhost:1420" },
  });
  const listeners = new Map<string, (ev: any) => void>();
  const fakeWin = {
    addEventListener: (type: string, cb: (ev: any) => void) => listeners.set(type, cb),
    removeEventListener: (type: string) => listeners.delete(type),
  } as unknown as Window;

  try {
    const off = diagMod.installGlobalErrorLogger(fakeWin);
    listeners.get("error")!({
      message: "Cannot read properties of null",
      filename: "http://localhost:1420/src/App.tsx",
      lineno: 42,
      colno: 9,
    });
    listeners.get("error")!({
      target: { tagName: "IMG", src: "https://img.kookapp.cn/avatars/404.png" },
    });
    listeners.get("error")!({
      target: { tagName: "IMG", src: "http://localhost:1420/missing-icon.svg" },
    });
    listeners.get("unhandledrejection")!({
      reason: new Error("异步状态断裂"),
    });
    off();

    expect(calls.map((c) => c.args)).toEqual([
      {
        level: "error",
        message: "界面预期异常 [uncaught:Cannot read properties of null (App.tsx:42:9)] 未捕获脚本异常：Cannot read properties of null (App.tsx:42:9)",
      },
      {
        level: "warn",
        message: "界面预期异常 [asset:/missing-icon.svg] 本地界面资源加载失败 tag=img path=/missing-icon.svg",
      },
      {
        level: "error",
        message: "界面预期异常 [unhandledrejection:异步状态断裂] 未处理的异步异常：异步状态断裂",
      },
    ]);
  } finally {
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("invoke 仅记录非业务结构化的通道异常且界面几何与载荷异常均被兜底记录", async () => {
  failNextIpc = JSON.stringify({ kind: "rejected", message: "数量超过限制" });
  await expect(invokeMod.invoke("kook_invite_create")).rejects.toBeDefined();
  expect(calls.length).toBe(0);

  failNextIpc = new Error("command not allowed by ACL");
  await expect(invokeMod.invoke("forbidden_cmd")).rejects.toThrow("command not allowed by ACL");
  expect(calls.some((c) => c.args.level === "warn" && c.args.message.includes("ipc:forbidden_cmd"))).toBe(true);

  calls.length = 0;
  const pos = userCardViewMod.computeUserCardPosition(
    { left: Number.NaN, top: 10, right: 20, bottom: 30, width: 10, height: 20 },
    320,
    240,
    32,
    1200,
    800,
  );
  expect(pos).toEqual({ left: 8, top: 40 });
  expect(calls.some((c) => c.args.message.includes("usercard-geom"))).toBe(true);

  calls.length = 0;
  expect(convertMod.parse("{broken")).toBeNull();
  expect(convertMod.stamp(Number.NaN).short).not.toContain("NaN");
  convertMod.toChannel({
    id: "c99",
    name: "神秘频道",
    kind: "unknown",
    rawType: 99,
    parentId: null,
    level: 0,
    limit: 0,
  });
  expect(calls.some((c) => c.args.message.includes("json-parse"))).toBe(true);
  expect(calls.some((c) => c.args.message.includes("invalid-timestamp"))).toBe(true);
  expect(calls.some((c) => c.args.message.includes("unknown-channel:99"))).toBe(true);

  calls.length = 0;
  const dec = new decoderMod.ScreenDecoder(() => {}, () => {});
  dec.push(new ArrayBuffer(6));
  const badCodec = new ArrayBuffer(20);
  new DataView(badCodec).setUint8(1, 99);
  dec.push(badCodec);
  dec.close();
  expect(calls.some((c) => c.args.message.includes("decoder-short-frame"))).toBe(true);
  expect(calls.some((c) => c.args.message.includes("decoder-codec:99"))).toBe(true);
});
