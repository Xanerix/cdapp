import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const stylesRoot = join(import.meta.dir, "..");
const blockCommentOpen = "/" + "*";

function collectCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectCssFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".css")) out.push(full);
  }
  return out.sort();
}

function splitSelectors(selGroup: string): string[] {
  const out: string[] = [];
  let parenDepth = 0;
  let cur = "";
  for (const ch of selGroup) {
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    if (ch === "," && parenDepth === 0) {
      const sel = cur.trim().replace(/\s+/g, " ");
      if (sel) out.push(sel);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const last = cur.trim().replace(/\s+/g, " ");
  if (last) out.push(last);
  return out;
}

function normalizeDecl(raw: string): string {
  const idx = raw.indexOf(":");
  if (idx < 0) return raw.trim().replace(/\s+/g, " ");
  const prop = raw.slice(0, idx).trim();
  const val = raw.slice(idx + 1).replace(/\s*!important\s*$/i, "").trim().replace(/\s+/g, " ");
  return `${prop}: ${val}`;
}

function parseRules(css: string, into = new Map<string, string[]>()): Map<string, string[]> {
  let depth = 0;
  let head = "";
  let body = "";
  for (const ch of css) {
    if (ch === "{") {
      if (depth === 0) body = "";
      else body += ch;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const selGroup = head.trim().replace(/\s+/g, " ");
        if (/^@(?:media|supports|container)\b/i.test(selGroup)) {
          parseRules(body, into);
        } else if (selGroup && !selGroup.startsWith("@")) {
          const decls = body.split(";").map((d) => d.trim()).filter(Boolean).map(normalizeDecl);
          for (const sel of splitSelectors(selGroup)) {
            const prev = into.get(sel) ?? [];
            prev.push(...decls);
            into.set(sel, prev);
          }
        }
        head = "";
      } else {
        body += ch;
      }
    } else if (depth === 0) {
      if (ch === ";") head = "";
      else head += ch;
    } else {
      body += ch;
    }
  }
  return into;
}

function overflowAxes(decls: string[]): { x: Set<string>; y: Set<string> } {
  const x = new Set<string>();
  const y = new Set<string>();
  for (const d of decls) {
    const idx = d.indexOf(":");
    if (idx < 0) continue;
    const prop = d.slice(0, idx).trim();
    const val = d.slice(idx + 1).replace(/\s*!important\s*$/i, "").trim();
    if (prop === "overflow") {
      const parts = val.split(/\s+/);
      x.add(parts[0]);
      y.add(parts[1] ?? parts[0]);
    } else if (prop === "overflow-x") x.add(val);
    else if (prop === "overflow-y") y.add(val);
  }
  const hasScrollY = y.has("auto") || y.has("scroll");
  const hasScrollX = x.has("auto") || x.has("scroll");
  if (hasScrollY && (x.size === 0 || x.has("visible"))) x.add("auto");
  if (hasScrollX && (y.size === 0 || y.has("visible"))) y.add("auto");
  return { x, y };
}

const cssFiles = collectCssFiles(stylesRoot);
const rules = new Map<string, string[]>();
for (const file of cssFiles) parseRules(readFileSync(file, "utf8"), rules);

const declsOf = (selector: string): string[] => rules.get(selector) ?? [];
const hasPropPrefix = (selector: string, prefix: string): boolean =>
  declsOf(selector).some((d) => d.startsWith(prefix));

test("规则解析器递归提取条件块、剥离 !important 并推导双轴隐式 overflow", () => {
  const sample = parseRules(
    "@media (min-width: 1px) { @supports (display: grid) { .a:is(.x, .y), .b { overflow: hidden auto !important; } .vy { overflow-y: auto !IMPORTANT; } .hx { overflow-x: scroll !important; overflow-y: visible !important; } } }",
  );
  expect(sample.get(".a:is(.x, .y)")).toEqual(["overflow: hidden auto"]);
  expect(sample.get(".b")).toEqual(["overflow: hidden auto"]);
  const axes = overflowAxes(sample.get(".b") ?? []);
  expect([...axes.x]).toEqual(["hidden"]);
  expect([...axes.y]).toEqual(["auto"]);
  const vy = overflowAxes(sample.get(".vy") ?? []);
  expect([...vy.x]).toEqual(["auto"]);
  expect([...vy.y]).toEqual(["auto"]);
  const hx = overflowAxes(sample.get(".hx") ?? []);
  expect([...hx.x]).toEqual(["scroll"]);
  expect(hx.y.has("auto")).toBe(true);
  const directImp = overflowAxes(["overflow: visible scroll !important"]);
  expect(directImp.x.has("auto")).toBe(true);
  expect([...directImp.y]).toEqual(["scroll"]);
});

test("所有 CSS 文件均无注释且单文件不超过 500 行", () => {
  expect(cssFiles.length).toBeGreaterThanOrEqual(12);
  for (const file of cssFiles) {
    const rel = relative(stylesRoot, file);
    const text = readFileSync(file, "utf8");
    expect({ file: rel, hasComment: text.includes(blockCommentOpen) }).toEqual({ file: rel, hasComment: false });
    expect(text.split(/\r?\n/).length).toBeLessThanOrEqual(500);
  }
});

test("全局滚动条同时固定纵向宽度与横向高度为 4px", () => {
  const scrollbar = parseRules(readFileSync(join(stylesRoot, "theme.css"), "utf8")).get("::-webkit-scrollbar") ?? [];
  expect(scrollbar).toContain("width: 4px");
  expect(scrollbar).toContain("height: 4px");
});

test("频道悬停按钮焦点可达且与语音成员行保持盒尺寸恒定", () => {
  expect(declsOf(".channel-invite-btn")).toContain("margin: -1px 0 -1px 2px");
  expect(declsOf(".channel-chat-btn")).toContain("margin: -1px 4px -1px 0");
  expect(declsOf(".channel:focus-within .channel-chat-btn")).toContain("opacity: 1");
  expect(declsOf(".channel-chat-btn:focus")).toContain("opacity: 1");
  expect(declsOf(".channel-chat-btn:focus-visible")).toEqual(
    expect.arrayContaining(["opacity: 1", "outline: 2px solid var(--c-brand)", "outline-offset: -1px"]),
  );
  expect(declsOf(".channel.has-preview .channel-row")).toContain("min-height: 20px");
  expect(declsOf(".channel.has-preview")).toContain("contain-intrinsic-size: auto 51px");
  expect(declsOf(".voice-member")).toEqual(
    expect.arrayContaining(["margin: 0 2px 0 32px", "padding: 0 6px", "border-radius: 8px"]),
  );
  for (const sel of [".voice-member:not(.elsewhere):hover", ".voice-member.speaking"]) {
    expect(hasPropPrefix(sel, "margin")).toBe(false);
    expect(hasPropPrefix(sel, "padding")).toBe(false);
  }
});

test("全部可滚动容器配置稳定滚动槽、焦点框无裁切且右侧对齐对称", () => {
  const stableContainers = [
    ".channel-list", ".member-menu.menu-sub", ".screen-viewer-list", ".message-box",
    ".msg-edit textarea", ".send-wrap textarea", ".members", ".audio-list",
    ".composer-input", ".ep-body", ".st-nav", ".st-main", ".kmd-pre", ".share-grid",
    ".uc-invite-list", ".inv-candidate-list", ".inv-table-body", ".cm-scroll",
    ".cm-textarea", ".cm-role-list", ".cm-add-list", ".cm-target-list", ".cm-perm-matrix",
  ];
  for (const sel of stableContainers) {
    expect({ sel, decls: declsOf(sel) }).toEqual({ sel, decls: expect.arrayContaining(["scrollbar-gutter: stable"]) });
  }
  expect(declsOf(".login-stage")).toContain("scrollbar-gutter: stable both-edges");

  for (const sel of [".guild-scroll", ".ep-tabs"]) {
    expect(declsOf(sel)).toContain("scrollbar-width: none");
    expect(declsOf(`${sel}::-webkit-scrollbar`)).toContain("display: none");
  }
  expect(declsOf(".stage-grid")).toEqual(
    expect.arrayContaining(["overflow-x: scroll", "overflow-y: hidden", "margin: -3px", "padding: 3px"]),
  );
  expect(declsOf(".stage-grid")).not.toContain("overflow-x: auto");

  expect(declsOf(".user-card")).toContain("container-type: inline-size");
  expect(declsOf(".user-card-banner")).toContain("width: 100cqw");
  expect(declsOf(".user-card-scroll")).toEqual(expect.arrayContaining(["overflow-x: hidden", "overflow-y: auto"]));
  expect(declsOf(".user-card-body")).toEqual(
    expect.arrayContaining(["width: calc(100cqw - 4px)", "padding: 16px 12px 16px 16px"]),
  );

  for (const [sel, decls] of rules) {
    const axes = overflowAxes(decls);
    const scrollY = axes.y.has("auto") || axes.y.has("scroll");
    const scrollX = axes.x.has("auto") || axes.x.has("scroll");
    if (scrollX && scrollY) {
      expect(sel).toBe(".kmd-pre");
    }
    const hiddenBar =
      decls.includes("scrollbar-width: none") && declsOf(`${sel}::-webkit-scrollbar`).includes("display: none");
    if (scrollY) {
      const lockedX = axes.x.has("hidden") || axes.x.has("clip") || sel === ".kmd-pre";
      const inherited = sel === ".cm-add-panel .cm-add-list" && declsOf(".cm-add-list").includes("scrollbar-gutter: stable");
      const cqwGuarded = sel === ".user-card-scroll" && declsOf(".user-card-body").includes("width: calc(100cqw - 4px)");
      const guardedY = lockedX && (inherited || cqwGuarded || hiddenBar || decls.some((d) => d.startsWith("scrollbar-gutter: stable")));
      expect({ sel, axis: "y", guarded: guardedY }).toEqual({ sel, axis: "y", guarded: true });
    }
    if (scrollX) {
      const lockedY = axes.y.has("hidden") || axes.y.has("clip");
      const fixedSlotX = decls.includes("overflow-x: scroll") && decls.includes("overflow-y: hidden");
      const codeBlock = sel === ".kmd-pre" && decls.includes("scrollbar-gutter: stable");
      expect({ sel, axis: "x", guarded: (hiddenBar && lockedY) || fixedSlotX || codeBlock }).toEqual({ sel, axis: "x", guarded: true });
    }
  }

  for (const sel of [".audio-list", ".uc-invite-list", ".cm-role-list", ".cm-add-list", ".cm-target-list", ".screen-viewer-list"]) {
    expect({ sel, decls: declsOf(sel) }).toEqual({ sel, decls: expect.arrayContaining(["margin-right: -4px"]) });
  }
  expect(declsOf(".screen-viewer-box")).toEqual(
    expect.arrayContaining(["position: relative", "flex: 1", "min-height: 0", "display: flex", "flex-direction: column"]),
  );
  expect(declsOf(":root[data-keyboard] .screen-viewer-box:has(> .screen-viewer-list:focus-visible)::after")).toEqual(
    expect.arrayContaining([
      'content: ""', "position: absolute", "inset: 0", "border-radius: 8px",
      "box-shadow: inset 0 0 0 2px var(--c-brand)", "pointer-events: none", "z-index: 1",
    ]),
  );
  expect(declsOf(".screen-viewer-list")).toContain("outline: none");
  expect(hasPropPrefix(".screen-viewer-list:focus-visible", "outline")).toBe(false);
  expect(declsOf(".member-menu.menu-sub")).toContain("padding-right: 1px");
  expect(declsOf(".cm-add-row:focus-visible")).toEqual(
    expect.arrayContaining(["outline: 2px solid var(--c-brand)", "outline-offset: -2px"]),
  );

  const companions: Array<[string, string]> = [
    [".channel-list", "padding: 8px 12px 8px 8px"], [".msg", "margin: 0 12px 0 16px"],
    [".new-line", "margin: 17px 20px 0 24px"], [".outgoing", "margin: 0 16px 0 76px"],
    [".members-content", "width: 237px"], [".member-title", "padding: 16px 8px 0 24px"],
    [".member", "margin: 0 8px 2px 12px"], [".ep-body", "padding: 0 4px 8px 8px"],
    [".st-nav", "left: calc(var(--st-left) - var(--st-gap) - var(--st-nav) - 4px)"],
    [".st-nav", "width: calc(var(--st-nav) + 12px)"], [".st-nav", "padding: 48px 4px 40px"],
    [".st-page", "width: min(var(--st-w), 100% - var(--st-left) - 20px)"],
    [".settings", "--st-left: max(calc(50vw - var(--st-w) / 2), calc(var(--st-nav) + var(--st-gap) + 24px))"],
    [".kmd-pre", "padding: 8px 6px 8px 10px"], [".user-card-bio .kmd-pre", "padding: 6px 4px 6px 8px"],
    [".share-grid", "padding: 4px 4px 4px 8px"], [".cm-perm-matrix", "padding: 12px 10px 12px 14px"],
    [".cm-scroll", "margin: 0 -8px 0 -4px"], [".cm-scroll", "padding: 4px"],
    [".inv-candidates", "margin: -4px"], [".inv-candidates", "padding: 4px"],
    [".inv-invitees-view", "margin: -4px"], [".inv-invitees-view", "padding: 4px"],
    [".inv-candidate-row", "padding: 5px 4px 5px 8px"],
    [".inv-manage-row", "padding-right: 8px"], [".inv-detail-row", "padding-right: 8px"],
  ];
  for (const [sel, expected] of companions) {
    expect({ sel, decls: declsOf(sel) }).toEqual({ sel, decls: expect.arrayContaining([expected]) });
  }
  expect(hasPropPrefix(".inv-candidate-list", "padding-right")).toBe(false);
});

test("动态文案按钮最小宽度、字重与条件占位高度保持稳定", () => {
  const minWidths: Array<[string, string]> = [
    [".uc-invite-send", "min-width: 68px"], [".inv-send-btn", "min-width: 62px"],
    [".inv-copy-btn", "min-width: 82px"], [".inv-settings-panel .dialog-primary", "min-width: 102px"],
    [".st-mictest .st-btn", "min-width: 96px"], [".inv-more-row .st-btn", "min-width: 82px"],
    [".inv-preview-primary-group .dialog-primary", "min-width: 86px"],
    [".inv-preview-primary-group .dialog-cancel + .dialog-primary", "min-width: 114px"],
    [".audio-rate-btn", "min-width: 42px"], [".audio-rate-btn", "text-align: center"],
    [".viewer-rate-btn", "min-width: 50px"], [".viewer-rate-btn", "text-align: center"],
  ];
  for (const [sel, expected] of minWidths) {
    expect({ sel, decls: declsOf(sel) }).toEqual({ sel, decls: expect.arrayContaining([expected]) });
  }
  expect(declsOf(".inv-copy-btn")).toContain("justify-content: center");

  expect(declsOf(".st-nav-item")).toContain("font-weight: 500");
  expect(hasPropPrefix(".st-nav-item.active", "font-weight:")).toBe(false);
  expect(declsOf(".sub-tab")).toContain("font-weight: 600");
  expect(hasPropPrefix('.sub-tab[aria-selected="true"]', "font-weight:")).toBe(false);
  expect(declsOf(".share-tab")).toContain("font-weight: 600");
  expect(hasPropPrefix(".share-tab[aria-selected=true]", "font-weight:")).toBe(false);
  expect(declsOf(".card-countdown")).toContain("font-weight: 600");
  expect(hasPropPrefix(".card-countdown.ended", "font-weight:")).toBe(false);

  expect(declsOf(".st-custom-edit-input")).toEqual(
    expect.arrayContaining(["display: block", "height: 24px", "margin: -4px 0 0"]),
  );
  expect(declsOf(".cm-pw-clear-hint")).toEqual(
    expect.arrayContaining(["display: flex", "align-items: center", "min-height: 40px", "padding: 0 12px", "border-radius: 10px", "background: var(--c-fill)"]),
  );
  expect(declsOf(".qr-hint-slot")).toContain("height: 20px");
  const kookFields = readFileSync(join(stylesRoot, "..", "components", "channel", "kook", "KookChannelFields.tsx"), "utf8");
  expect(kookFields).toContain('class="cm-hint cm-pw-clear-hint"');
});
