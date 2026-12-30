import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReleaseNotes } from "../../src/lib/releaseNotes";
import { buildNightlyNotes, computeNightlyVersion } from "../nightly";
import {
  assembleLatestJson,
  extractChangelogSection,
  readCargoVersion,
  readProjectVersion,
  verifyMinisignVersion,
} from "../release";

function makeSig(trustedComment: string): string {
  const raw = [
    "untrusted comment: signature from tauri secret key",
    "RURphn3fWW/ROv/6Xg8He5nw9Cqxv69Cjsb5nNowXZLFaKj+at/BcH5v5o9z61wpM4uNvkDDiaoLYwKp9cUHKwmCTgy30tkxggM=",
    `trusted comment: ${trustedComment}`,
    "vP7r/mAF1kdynqLMYUY8uoO4yeF1Vy0Wql/uvMfiafKr3O/aetcA6yVKklGsC3ijnZxVspfFPQnYQb86NveZCA==",
  ].join("\n");
  return Buffer.from(raw, "utf8").toString("base64");
}

describe("scripts/release", () => {
  test("readCargoVersion 仅提取 [package] 下的版本号", () => {
    const toml = [
      "[workspace]",
      'members = ["."]',
      "",
      "[package]",
      'name = "cdapp"',
      'version = "0.2.1"',
      "",
      "[dependencies]",
      'version = "9.9.9"',
    ].join("\n");
    expect(readCargoVersion(toml)).toBe("0.2.1");
  });

  test("readProjectVersion 校验三端版本号与标签严格一致", () => {
    const dir = mkdtempSync(join(tmpdir(), "cdapp-rel-"));
    try {
      mkdirSync(join(dir, "src-tauri"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.2.0" }));
      writeFileSync(
        join(dir, "src-tauri", "tauri.conf.json"),
        JSON.stringify({ productName: "CD", version: "0.2.0" }),
      );
      writeFileSync(join(dir, "src-tauri", "Cargo.toml"), '[package]\nname = "cdapp"\nversion = "0.2.0"\n');

      expect(readProjectVersion(dir, "v0.2.0")).toEqual({
        productName: "CD",
        version: "0.2.0",
        tag: "v0.2.0",
        prerelease: false,
      });
      expect(() => readProjectVersion(dir, "v0.2.1")).toThrow("标签版本");
      expect(() => readProjectVersion(dir, "0.2.0")).toThrow("必须以 v 开头");

      writeFileSync(
        join(dir, "src-tauri", "tauri.conf.json"),
        JSON.stringify({ productName: "CD", version: "0.2.1" }),
      );
      expect(() => readProjectVersion(dir)).toThrow("版本号不一致");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extractChangelogSection 精确提取目标版本并兼容前端 ReleaseNotes 解析器", () => {
    const md = [
      "# 更新日志",
      "",
      "## [Unreleased]",
      "- 未发布草稿",
      "",
      "## [0.2.0-rc.1] - 2026-12-31",
      "- 预发布项",
      "",
      "## [0.2.0] - 2026-12-30",
      "",
      "### 新增",
      "- 支持 `NSIS` 自动更新",
      "",
      "### 修复",
      "- 修复并发检查竞态",
      "",
      "## [0.1.0] - 2026-12-01",
      "- 初版",
    ].join("\n");

    const notes = extractChangelogSection(md, "0.2.0");
    expect(notes).toContain("### 新增");
    expect(notes).toContain("- 修复并发检查竞态");
    expect(notes).not.toContain("预发布项");
    expect(notes).not.toContain("初版");

    const parsed = parseReleaseNotes(notes);
    expect(parsed.some((b) => b.kind === "heading" && b.text === "新增")).toBe(true);
    expect(parsed.some((b) => b.kind === "list")).toBe(true);

    expect(() => extractChangelogSection(md, "0.9.0")).toThrow("未找到版本 0.9.0");
    expect(() => extractChangelogSection("## [0.3.0]\n\n## [0.2.0]\n- ok", "0.3.0")).toThrow("为空");
  });

  test("verifyMinisignVersion 与 assembleLatestJson 校验签名版本并生成合法 latest.json", () => {
    const validSig = makeSig("timestamp:1798606208\tfile:cdapp_0.2.0_x64-setup.exe\tversion:0.2.0");
    const wrongSig = makeSig("timestamp:1798606208\tfile:cdapp_0.2.0_x64-setup.exe\tversion:0.1.0");
    const noVerSig = makeSig("timestamp:1798606208\tfile:cdapp_0.2.0_x64-setup.exe");

    expect(verifyMinisignVersion(validSig, "0.2.0")).toBe(validSig);
    expect(() => verifyMinisignVersion(wrongSig, "0.2.0")).toThrow("version:0.2.0");
    expect(() => verifyMinisignVersion(noVerSig, "0.2.0")).toThrow("version:0.2.0");

    const latest = assembleLatestJson({
      version: "0.2.0",
      tag: "v0.2.0",
      repo: "peter2500zz/cdapp",
      notes: "### 新增\n- 自动更新",
      pubDate: "2026-12-30T06:00:00Z",
      entries: [
        {
          targets: ["windows-x86_64", "windows-x86_64-nsis"],
          assetName: "CD_0.2.0_x64-setup.exe",
          signature: validSig,
        },
      ],
    });

    expect(latest.version).toBe("0.2.0");
    expect(latest.platforms["windows-x86_64"].url).toBe(
      "https://github.com/peter2500zz/cdapp/releases/download/v0.2.0/CD_0.2.0_x64-setup.exe",
    );
    expect(latest.platforms["windows-x86_64-nsis"].signature).toBe(validSig);
  });

  test("当前仓库三端版本与 CHANGELOG.md 保持对齐", () => {
    const root = join(import.meta.dir, "..", "..");
    const info = readProjectVersion(root);
    expect(info.productName).toBe("CD");
    const md = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    const notes = extractChangelogSection(md, info.version);
    expect(parseReleaseNotes(notes).length).toBeGreaterThan(0);
  });

  test("computeNightlyVersion 在已打正式 tag 时自动递增补丁位并保持 SemVer 递增", () => {
    const afterTag = computeNightlyVersion({
      baseVersion: "0.1.0",
      baseTagExists: true,
      date: "20261230",
      runNumber: 12,
    });
    expect(afterTag).toBe("0.1.1-nightly.20261230.12");

    const beforeTag = computeNightlyVersion({
      baseVersion: "0.2.0",
      baseTagExists: false,
      date: "20261230",
      runNumber: 13,
    });
    expect(beforeTag).toBe("0.2.0-nightly.20261230.13");

    expect(() =>
      computeNightlyVersion({
        baseVersion: "0.1.0",
        baseTagExists: true,
        date: "2026-12-30",
        runNumber: 1,
      }),
    ).toThrow("构建日期格式无效");
  });

  test("buildNightlyNotes 生成前端可解析的预览版更新说明", () => {
    const notes = buildNightlyNotes({
      version: "0.1.1-nightly.20261230.12",
      sha: "3fdd3775ee339e7092bac50b4b6ad74e8d532102",
      commits: ["支持镜像源回退", "新增预览版渠道切换"],
    });
    expect(notes).toContain("`0.1.1-nightly.20261230.12`");
    expect(notes).toContain("`3fdd377`");
    expect(notes).toContain("- 新增预览版渠道切换");
    const blocks = parseReleaseNotes(notes);
    expect(blocks.some((b) => b.kind === "heading" && b.text === "近期改动")).toBe(true);
    expect(blocks.some((b) => b.kind === "list")).toBe(true);

    const emptyCommits = buildNightlyNotes({
      version: "0.1.1-nightly.20261230.12",
      sha: "3fdd377",
      commits: [],
    });
    expect(emptyCommits).toContain("与当前稳定基线保持一致");
  });
});
