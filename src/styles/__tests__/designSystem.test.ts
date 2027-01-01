import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const stylesRoot = join(import.meta.dir, "..");

function collectCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectCssFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".css")) out.push(full);
  }
  return out.sort();
}

function splitSelectors(group: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of group) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      const s = cur.trim().replace(/\s+/g, " ");
      if (s) out.push(s);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const last = cur.trim().replace(/\s+/g, " ");
  if (last) out.push(last);
  return out;
}

function collectRuleBlocks(css: string, out: Array<{ selector: string; body: string }> = []) {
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
        const group = head.trim().replace(/\s+/g, " ");
        if (/^@(?:media|supports|container)\b/i.test(group)) {
          collectRuleBlocks(body, out);
        } else if (group && !group.startsWith("@")) {
          for (const selector of splitSelectors(group)) {
            out.push({ selector, body });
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
  return out;
}

function collectKeyframes(css: string): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = [];
  const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
  for (const match of css.matchAll(re)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let i = start;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") depth -= 1;
      i += 1;
    }
    const rawBody = css.slice(start, i - 1).trim().replace(/\s+/g, " ");
    out.push({ name: match[1], body: rawBody });
  }
  return out;
}

const cssFiles = collectCssFiles(stylesRoot);
const themeCss = readFileSync(join(stylesRoot, "theme.css"), "utf8");

test("theme.css 定义完整的设计系统 Token 与公共动画", () => {
  const requiredTokens = [
    "--c-brand-soft:",
    "--c-brand-soft-hover:",
    "--c-brand-tint:",
    "--c-good-soft:",
    "--c-danger-soft:",
    "--c-fill-hover:",
    "--r-xs:",
    "--r-sm:",
    "--r-md:",
    "--r-lg:",
    "--r-panel:",
    "--r-card:",
    "--r-dialog:",
    "--r-pill:",
    "--z-card:",
    "--z-panel:",
    "--z-titlebar:",
    "--z-modal:",
    "--z-viewer:",
    "--z-chrome:",
    "--z-chrome-ctrl:",
    "--z-tip:",
    "--z-top:",
  ];
  for (const token of requiredTokens) {
    expect({ token, defined: themeCss.includes(token) }).toEqual({ token, defined: true });
  }
  const themeKeyframes = collectKeyframes(themeCss).map((k) => k.name);
  expect(themeKeyframes).toEqual(expect.arrayContaining(["cd-spin", "cd-pop-in", "cd-pop-in-x"]));
});

test("所有样式表禁用 !important", () => {
  const hits: string[] = [];
  for (const file of cssFiles) {
    const text = readFileSync(file, "utf8");
    if (/!important\b/i.test(text)) {
      hits.push(relative(stylesRoot, file));
    }
  }
  expect(hits).toEqual([]);
});

test("所有样式表禁止重复定义同名或同体 @keyframes", () => {
  const seenNames = new Map<string, string>();
  const seenBodies = new Map<string, string>();
  const dupNames: string[] = [];
  const dupBodies: string[] = [];

  for (const file of cssFiles) {
    const rel = relative(stylesRoot, file);
    for (const kf of collectKeyframes(readFileSync(file, "utf8"))) {
      if (seenNames.has(kf.name)) {
        dupNames.push(`${kf.name} (${seenNames.get(kf.name)} vs ${rel})`);
      } else {
        seenNames.set(kf.name, rel);
      }
      if (seenBodies.has(kf.body)) {
        dupBodies.push(`${kf.name}@${rel} duplicates ${seenBodies.get(kf.body)}`);
      } else {
        seenBodies.set(kf.body, `${kf.name}@${rel}`);
      }
    }
  }
  expect(dupNames).toEqual([]);
  expect(dupBodies).toEqual([]);
});

test("全局叠放层级统一使用 --z-* Token，禁止裸写大于等于 10 的 z-index", () => {
  const rawHighZ: string[] = [];
  for (const file of cssFiles) {
    const rel = relative(stylesRoot, file);
    if (rel === "theme.css") continue;
    for (const rule of collectRuleBlocks(readFileSync(file, "utf8"))) {
      for (const m of rule.body.matchAll(/z-index\s*:\s*([^;]+)/g)) {
        const val = m[1].trim();
        if (val.startsWith("var(--z-")) continue;
        const num = Number(val);
        if (!Number.isFinite(num) || num >= 10) {
          rawHighZ.push(`${rel} ${rule.selector} -> z-index: ${val}`);
        }
      }
    }
  }
  expect(rawHighZ).toEqual([]);
});

test("禁止裸写高优先级 .dialog 标签后代选择器覆盖组件样式", () => {
  const bad: string[] = [];
  for (const file of cssFiles) {
    const rel = relative(stylesRoot, file);
    for (const rule of collectRuleBlocks(readFileSync(file, "utf8"))) {
      if (/^\.dialog\s+(?:p|h[1-6]|span|a|ul|ol|li)\b/.test(rule.selector)) {
        bad.push(`${rel}: ${rule.selector}`);
      }
    }
  }
  expect(bad).toEqual([]);
});

test("标准语义柔色淡底统一引用 theme.css Token，禁止重复手写 color-mix", () => {
  const forbiddenMixes = [
    /color-mix\(in srgb,\s*var\(--c-brand\)\s*(?:12|14|16|22)%,\s*transparent\)/,
    /color-mix\(in srgb,\s*var\(--c-brand\)\s*10%,\s*var\(--c-float\)\)/,
    /color-mix\(in srgb,\s*var\(--c-good\)\s*16%,\s*transparent\)/,
    /color-mix\(in srgb,\s*var\(--c-danger\)\s*(?:10|12)%,\s*transparent\)/,
    /color-mix\(in srgb,\s*var\(--c-text\)\s*12%,\s*transparent\)/,
  ];
  const hits: string[] = [];
  for (const file of cssFiles) {
    const rel = relative(stylesRoot, file);
    if (rel === "theme.css") continue;
    const text = readFileSync(file, "utf8");
    for (const re of forbiddenMixes) {
      const m = re.exec(text);
      if (m) hits.push(`${rel}: ${m[0]}`);
    }
  }
  expect(hits).toEqual([]);
});

test("layout.css 保证 primitives 层先于 layout 业务层导入，且核心原语不重复定义在业务文件中", () => {
  const layoutEntry = readFileSync(join(stylesRoot, "layout.css"), "utf8");
  const imports = [...layoutEntry.matchAll(/@import\s+"([^"]+)"/g)].map((m) => m[1]);
  const firstLayoutIdx = imports.findIndex((p) => p.startsWith("./layout/"));
  const lastPrimitiveIdx = imports.reduce(
    (acc, p, i) => (p.startsWith("./primitives/") ? i : acc),
    -1,
  );
  expect(lastPrimitiveIdx).toBeGreaterThanOrEqual(0);
  expect(firstLayoutIdx).toBeGreaterThan(lastPrimitiveIdx);

  const primitiveOwners = [
    ".dialog-mask",
    ".dialog",
    ".dialog-actions",
    ".dialog-input",
    ".dialog-error",
    ".cm-dialog",
    ".cm-scroll",
    ".st-btn",
    ".btn-primary",
    ".st-switch",
    ".field-label",
    ".sub-tabs",
    ".sub-tab",
    ".cm-notice",
    ".cm-hint",
    ".cm-search-box",
    ".cm-select",
    ".range",
    ".check-box",
    ".audio-radio",
    ".tip",
    ".toast",
    ".conn-bar",
    ".collapse",
    ".skel",
  ];
  const primitiveRules = new Set<string>();
  const leaked: string[] = [];

  for (const file of cssFiles) {
    const rel = relative(stylesRoot, file).replace(/\\/g, "/");
    for (const rule of collectRuleBlocks(readFileSync(file, "utf8"))) {
      if (rel.startsWith("primitives/")) {
        primitiveRules.add(rule.selector);
      } else if (rel.startsWith("layout/") && primitiveOwners.includes(rule.selector)) {
        leaked.push(`${rel}: ${rule.selector}`);
      }
    }
  }

  for (const sel of primitiveOwners) {
    expect({ sel, inPrimitives: primitiveRules.has(sel) }).toEqual({ sel, inPrimitives: true });
  }
  expect(leaked).toEqual([]);
});

test("业务域样式表边界清晰，消除历史杂烩文件且全部由 layout.css 显式导入", () => {
  expect(existsSync(join(stylesRoot, "layout", "panels.css"))).toBe(false);

  const layoutEntry = readFileSync(join(stylesRoot, "layout.css"), "utf8");
  const imported = new Set([...layoutEntry.matchAll(/@import\s+"\.\/([^"]+)"/g)].map((m) => m[1]));
  const onDisk = cssFiles
    .map((f) => relative(stylesRoot, f).replace(/\\/g, "/"))
    .filter((rel) => rel.startsWith("primitives/") || rel.startsWith("layout/"));
  for (const rel of onDisk) {
    expect({ rel, imported: imported.has(rel) }).toEqual({ rel, imported: true });
  }

  const selectorsOf = (rel: string) =>
    new Set(collectRuleBlocks(readFileSync(join(stylesRoot, rel), "utf8")).map((r) => r.selector));

  const authSels = selectorsOf("layout/auth.css");
  for (const foreign of [".settings", ".msg-wrap", ".dm", ".share-dialog"]) {
    expect({ file: "layout/auth.css", foreign, present: authSels.has(foreign) }).toEqual({
      file: "layout/auth.css",
      foreign,
      present: false,
    });
  }

  const stageSels = selectorsOf("layout/stage.css");
  for (const foreign of [".message-box", ".members", ".send-wrap"]) {
    expect({ file: "layout/stage.css", foreign, present: stageSels.has(foreign) }).toEqual({
      file: "layout/stage.css",
      foreign,
      present: false,
    });
  }

  const requiredOwners: Array<[string, string[]]> = [
    ["layout/shell.css", [".app", ".sidebar", ".dm", ".access-note", ".me-entry"]],
    ["layout/chat.css", [".room-header", ".message-box", ".msg-wrap", ".send-wrap"]],
    ["layout/members.css", [".members-slot", ".member"]],
    ["layout/stage.css", [".voice-stage", ".screen-view", ".pip"]],
    ["layout/share.css", [".share-dialog", ".share-grid"]],
    ["layout/popovers.css", [".vol-pop", ".audio-panel", ".emoji-picker"]],
    ["layout/auth.css", [".login-stage", ".boot-screen"]],
    ["layout/settings.css", [".settings", ".st-nav", ".st-card"]],
  ];
  for (const [rel, expected] of requiredOwners) {
    const set = selectorsOf(rel);
    for (const sel of expected) {
      expect({ rel, sel, owned: set.has(sel) }).toEqual({ rel, sel, owned: true });
    }
  }
});

test("theme.css 不保留未消费的闲置 Token，且禁止已清理的死样式与跨文件侧栏覆盖回流", () => {
  const allCss = cssFiles.map((f) => readFileSync(f, "utf8")).join("\n");
  const definedVars = [...new Set([...themeCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]))];
  const unusedVars = definedVars.filter(
    (v) => !new RegExp(`var\\(${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(allCss),
  );
  expect(unusedVars).toEqual([]);

  const allSelectors = new Set(
    cssFiles.flatMap((f) => collectRuleBlocks(readFileSync(f, "utf8")).map((r) => r.selector)),
  );
  const deadLegacy = [
    ".chat-placeholder",
    ".new-line",
    ".send-wrap textarea",
    ".msg-edit-tip a",
    ".guild-item.static",
    ".group:focus-visible",
    ".conn-bar.ok",
  ];
  for (const sel of deadLegacy) {
    expect({ sel, present: allSelectors.has(sel) }).toEqual({ sel, present: false });
  }

  const cmSels = new Set(
    collectRuleBlocks(readFileSync(join(stylesRoot, "layout", "channelManage.css"), "utf8")).map(
      (r) => r.selector,
    ),
  );
  for (const shadowed of [".sidebar-top", ".sidebar-title", ".group", ".group .name", ".channel"]) {
    expect({ shadowed, inChannelManage: cmSels.has(shadowed) }).toEqual({
      shadowed,
      inChannelManage: false,
    });
  }
});
