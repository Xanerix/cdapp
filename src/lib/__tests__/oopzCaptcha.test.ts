import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../webviews/oopzCaptcha.js", import.meta.url), "utf8");
type Result = { ret: number; ticket?: string; randstr?: string };

function captcha(theme: "light" | "dark") {
  const redirects: string[] = [];
  const sdk = Object.assign(new EventTarget(), { src: "" });
  const window = Object.assign(new EventTarget(), { location: { replace: (url: string) => redirects.push(url) } });
  const dataset = { appId: "test-app", callbackUrl: "https://callback.invalid/" };
  let respond!: (result: Result) => void;
  let shown: unknown;
  runInNewContext(source, {
    window, URLSearchParams,
    document: {
      currentScript: { dataset }, documentElement: { dataset: { theme } },
      getElementById: () => null,
      createElement: () => sdk,
      head: { appendChild: (script: unknown) => expect(script).toBe(sdk) },
    },
    TencentCaptcha: class {
      constructor(private id: string, callback: typeof respond, private options: unknown) {
        respond = callback;
      }
      show() { shown = { id: this.id, options: this.options }; }
    },
  });
  return {
    sdk, window, redirects,
    load() {
      sdk.dispatchEvent(new Event("load"));
      return { shown, respond };
    },
  };
}

test("OOPZ 验证页按主题加载嵌入式验证码，成功回调保留特殊字符且只触发一次", () => {
  const page = captcha("dark");
  expect(page.sdk.src).toBe("https://turing.captcha.qcloud.com/TJCaptcha.js");
  const { shown, respond } = page.load();
  expect(shown).toEqual({ id: "test-app", options: { type: "embed", enableDarkMode: "force", needFeedBack: false } });
  respond({ ret: 0, ticket: "a+b&c#", randstr: "x y=@" });
  respond({ ret: 2 });
  expect(page.redirects).toHaveLength(1);
  const url = new URL(page.redirects[0]);
  expect(url.origin).toBe("https://callback.invalid");
  expect(Object.fromEntries(url.searchParams)).toEqual({ ret: "0", ticket: "a+b&c#", randStr: "x y=@" });
});

test("OOPZ 验证页支持 Escape 取消，忽略迟到的成功回调", () => {
  const page = captcha("light");
  const { shown, respond } = page.load();
  expect(shown).toMatchObject({ options: { enableDarkMode: false } });
  const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  page.window.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  respond({ ret: 0, ticket: "late", randstr: "late" });
  expect(page.redirects).toEqual(["https://callback.invalid/?ret=2"]);
});

test("OOPZ 验证页区分 SDK 取消与加载失败", () => {
  const cancelled = captcha("light");
  cancelled.load().respond({ ret: 2 });
  expect(cancelled.redirects).toEqual(["https://callback.invalid/?ret=2"]);
  const failed = captcha("light");
  failed.sdk.dispatchEvent(new Event("error"));
  expect(failed.redirects).toEqual(["https://callback.invalid/?ret=1"]);
});
