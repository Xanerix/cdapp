import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("浏览器响应式 DOM 套件验证 Kmd、Editor、EmbedView、Modal、Tip、InviteModal 与 InvitePreviewModal", async () => {
  const script = `
    import solidPlugin from "vite-plugin-solid";
    import { Window } from "happy-dom";
    const sp = solidPlugin();
    sp.configResolved?.({ root: process.cwd(), command: "serve", isProduction: false, define: {} });
    Bun.plugin({
      name: "solid-tsx",
      setup(build) {
        build.onLoad({ filter: /\\.tsx$/ }, async (args) => {
          const src = await Bun.file(args.path).text();
          const fn = typeof sp.transform === "function" ? sp.transform : sp.transform.handler;
          const res = await fn.call({}, src, args.path, { ssr: false });
          return { contents: res.code, loader: "ts" };
        });
      },
    });
    const w = new Window({ url: "http://localhost:1420/" });
    Object.assign(globalThis, {
      window: w,
      document: w.document,
      navigator: w.navigator,
      Node: w.Node,
      Element: w.Element,
      HTMLElement: w.HTMLElement,
      HTMLButtonElement: w.HTMLButtonElement,
      HTMLInputElement: w.HTMLInputElement,
      HTMLSelectElement: w.HTMLSelectElement,
      HTMLTextAreaElement: w.HTMLTextAreaElement,
      HTMLDialogElement: w.HTMLDialogElement,
      HTMLImageElement: w.HTMLImageElement,
      HTMLHeadElement: w.HTMLHeadElement,
      SVGElement: w.SVGElement,
      Event: w.Event,
      MouseEvent: w.MouseEvent,
      PointerEvent: w.PointerEvent ?? w.MouseEvent,
      KeyboardEvent: w.KeyboardEvent,
      FocusEvent: w.FocusEvent,
      MutationObserver: w.MutationObserver,
      requestAnimationFrame: (cb) => setTimeout(cb, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      innerWidth: 1280,
      innerHeight: 800,
    });
    const { runInviteDomCoreSuite } = await import("./src/stores/__tests__/helpers/inviteDomSuite.ts");
    const { runInviteModalSuite } = await import("./src/stores/__tests__/helpers/inviteModalSuite.ts");
    const { runInviteJsxMenuSuite } = await import("./src/stores/__tests__/helpers/inviteJsxMenuSuite.tsx");
    const { runInviteJsxOverlaySuite } = await import("./src/stores/__tests__/helpers/inviteJsxOverlaySuite.tsx");
    await runInviteDomCoreSuite();
    await runInviteModalSuite();
    await runInviteJsxMenuSuite();
    await runInviteJsxOverlaySuite();
    console.log("DOM_SUITE_OK");
    await w.happyDOM.close();
  `;
  const child = Bun.spawn({
    cmd: [process.execPath, "--conditions=browser", "-e", script],
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`DOM suite failed (code ${code}):\n${stderr}\n${stdout}`);
  }
  expect(stdout).toContain("DOM_SUITE_OK");
}, 20000);
