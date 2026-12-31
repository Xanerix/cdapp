import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { cmdPrepareNightly } from "./nightly";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const CHANGELOG_HEADING_RE = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s|$|[-–—])/;
const GIT_TREE_COMMIT_RE = /^160000\s+commit\s+([0-9a-f]{40})\t/;

export type PlatformManifest = {
  targets: string[];
  assetName: string;
  signature: string;
};

export type LatestJson = {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
};

export function readCargoVersion(toml: string): string {
  const lines = toml.replace(/\r\n?/g, "\n").split("\n");
  let inPackage = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inPackage = line === "[package]";
      continue;
    }
    if (!inPackage) continue;
    const match = /^version\s*=\s*"([^"]+)"/.exec(line);
    if (match) return match[1].trim();
  }
  throw new Error("src-tauri/Cargo.toml 缺少 [package] version");
}

export function readProjectVersion(rootDir: string, tag?: string): {
  productName: string;
  version: string;
  tag: string;
  prerelease: boolean;
} {
  const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")) as { version?: string };
  const tauri = JSON.parse(
    readFileSync(join(rootDir, "src-tauri", "tauri.conf.json"), "utf8"),
  ) as { productName?: string; version?: string };
  const cargoVersion = readCargoVersion(
    readFileSync(join(rootDir, "src-tauri", "Cargo.toml"), "utf8"),
  );
  const pkgVersion = (pkg.version ?? "").trim();
  const tauriVersion = (tauri.version ?? "").trim();
  const productName = (tauri.productName ?? "").trim();
  if (!productName) {
    throw new Error("src-tauri/tauri.conf.json 缺少 productName");
  }

  for (const [label, value] of [
    ["package.json", pkgVersion],
    ["src-tauri/Cargo.toml", cargoVersion],
    ["src-tauri/tauri.conf.json", tauriVersion],
  ]) {
    if (!SEMVER_RE.test(value)) {
      throw new Error(`${label} 版本号无效：${value || "(空)"}`);
    }
  }
  if (pkgVersion !== cargoVersion || pkgVersion !== tauriVersion) {
    throw new Error(
      `版本号不一致：package.json=${pkgVersion}, Cargo.toml=${cargoVersion}, tauri.conf.json=${tauriVersion}`,
    );
  }
  if (tag) {
    if (!tag.startsWith("v")) {
      throw new Error(`发布标签必须以 v 开头：${tag}`);
    }
    const tagVersion = tag.slice(1);
    if (tagVersion !== pkgVersion) {
      throw new Error(`标签版本 ${tag} 与项目版本 ${pkgVersion} 不一致`);
    }
  }
  return {
    productName,
    version: pkgVersion,
    tag: `v${pkgVersion}`,
    prerelease: pkgVersion.includes("-"),
  };
}

export function extractChangelogSection(markdown: string, version: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let collecting = false;
  const collected: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      if (collecting) break;
      const match = CHANGELOG_HEADING_RE.exec(trimmed);
      if (match && match[1] === version) {
        collecting = true;
      }
      continue;
    }
    if (collecting) collected.push(line);
  }

  if (!collecting) {
    throw new Error(`CHANGELOG.md 中未找到版本 ${version} 的更新说明`);
  }
  const body = collected.join("\n").trim();
  if (!body) {
    throw new Error(`CHANGELOG.md 中版本 ${version} 的更新说明为空`);
  }
  return body;
}

export function verifyMinisignVersion(sigContent: string, expectedVersion: string): string {
  const trimmed = sigContent.trim();
  if (!trimmed) {
    throw new Error("签名文件内容为空");
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  const lines = decoded.replace(/\r\n?/g, "\n").split("\n");
  const trustedLine = lines.find((line) => line.startsWith("trusted comment:"));
  if (!trustedLine) {
    throw new Error("签名文件缺少 trusted comment");
  }
  const fields = trustedLine.slice("trusted comment:".length).trim().split(/\s+/);
  const expectedField = `version:${expectedVersion}`;
  if (!fields.includes(expectedField)) {
    throw new Error(`签名 trusted comment 未包含 ${expectedField}：${trustedLine}`);
  }
  return trimmed;
}

export function assembleLatestJson(params: {
  version: string;
  tag: string;
  repo: string;
  notes: string;
  pubDate: string;
  entries: PlatformManifest[];
}): LatestJson {
  if (!params.entries.length) {
    throw new Error("未找到任何平台构建产物清单");
  }
  const platforms: Record<string, { signature: string; url: string }> = {};
  for (const entry of params.entries) {
    const signature = verifyMinisignVersion(entry.signature, params.version);
    const url = `https://github.com/${params.repo}/releases/download/${params.tag}/${encodeURIComponent(entry.assetName)}`;
    for (const target of entry.targets) {
      if (platforms[target]) {
        throw new Error(`重复的更新平台键：${target}`);
      }
      platforms[target] = { signature, url };
    }
  }
  return {
    version: params.version,
    notes: params.notes,
    pub_date: params.pubDate,
    platforms,
  };
}

function writeGhFile(envVar: "GITHUB_OUTPUT" | "GITHUB_ENV", pairs: Record<string, string>) {
  const target = process.env[envVar];
  if (!target) return;
  const content = Object.entries(pairs)
    .map(([k, v]) => `${k}=${v}\n`)
    .join("");
  appendFileSync(target, content, "utf8");
}

function parseFlags(args: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function requireFlag(flags: Record<string, string | boolean>, key: string): string {
  const val = flags[key];
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`缺少参数 --${key}`);
  }
  return val.trim();
}

function runGit(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fetchSparseSubmodule(
  rootDir: string,
  submodulePath: string,
  destDir: string,
  sparseDirs: string[],
) {
  const treeLine = runGit(["ls-tree", "HEAD", submodulePath], rootDir);
  const shaMatch = GIT_TREE_COMMIT_RE.exec(treeLine);
  if (!shaMatch) {
    throw new Error(`无法读取子模块 ${submodulePath} 的锁定提交：${treeLine}`);
  }
  const sha = shaMatch[1];
  const url = runGit(
    ["config", "-f", ".gitmodules", "--get", `submodule.${submodulePath}.url`],
    rootDir,
  );
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  runGit(["init"], destDir);
  runGit(["remote", "add", "origin", url], destDir);
  runGit(["sparse-checkout", "init", "--cone"], destDir);
  runGit(["sparse-checkout", "set", ...sparseDirs], destDir);
  runGit(["fetch", "--depth", "1", "--filter=blob:none", "origin", sha], destDir);
  runGit(["checkout", "FETCH_HEAD"], destDir);
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

function cmdPrepare(rootDir: string, flags: Record<string, string | boolean>) {
  const tag = typeof flags.tag === "string" && flags.tag.trim() ? flags.tag.trim() : undefined;
  const info = readProjectVersion(rootDir, tag);
  const changelog = readFileSync(join(rootDir, "CHANGELOG.md"), "utf8");
  extractChangelogSection(changelog, info.version);
  writeGhFile("GITHUB_OUTPUT", {
    product_name: info.productName,
    version: info.version,
    tag: info.tag,
    prerelease: info.prerelease ? "true" : "false",
  });
  console.log(`prepare ok: ${info.tag} (prerelease=${info.prerelease})`);
}

function cmdCheckSigning(flags: Record<string, string | boolean>) {
  const event = requireFlag(flags, "event");
  const tempDir = resolve(requireFlag(flags, "temp"));
  const versionOverride =
    typeof flags.version === "string" && flags.version.trim() ? flags.version.trim() : "";
  const hasKey = Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY?.trim());
  if (!hasKey && event === "push") {
    throw new Error("缺少仓库 Secret：TAURI_SIGNING_PRIVATE_KEY");
  }
  const override: Record<string, unknown> = {};
  if (versionOverride) {
    override.version = versionOverride;
  }
  if (!hasKey) {
    override.bundle = { createUpdaterArtifacts: false };
  }
  let buildConfig = "";
  if (Object.keys(override).length > 0) {
    mkdirSync(tempDir, { recursive: true });
    buildConfig = join(tempDir, "build-override.conf.json");
    writeFileSync(buildConfig, JSON.stringify(override), "utf8");
  }
  writeGhFile("GITHUB_OUTPUT", {
    require_sig: hasKey ? "true" : "false",
    build_config: buildConfig,
  });
  console.log(
    hasKey
      ? `signing key detected${versionOverride ? ` (version=${versionOverride})` : ""}`
      : "signing key not set; dry-run will build unsigned installer",
  );
}

function cmdFetchRtcSdk(rootDir: string, flags: Record<string, string | boolean>) {
  const outDir = resolve(requireFlag(flags, "out"));
  const volcRepo = join(outDir, "VolcEngineRTC");
  const agoraRepo = join(outDir, "AgoraAPIExamples");
  fetchSparseSubmodule(rootDir, "third_party/VolcEngineRTC", volcRepo, [
    "Windows/3rd/Windows/VolcEngineRTC/include",
    "Windows/3rd/Windows/VolcEngineRTC/lib/x64",
  ]);
  fetchSparseSubmodule(rootDir, "third_party/AgoraAPIExamples", agoraRepo, [
    "Android/APIExample/agora-stream-encrypt/src/main/cpp/include/agora",
  ]);
  const volcSdk = join(volcRepo, "Windows", "3rd", "Windows", "VolcEngineRTC");
  const agoraInclude = join(
    agoraRepo,
    "Android",
    "APIExample",
    "agora-stream-encrypt",
    "src",
    "main",
    "cpp",
    "include",
    "agora",
  );
  for (const required of [
    join(volcSdk, "include", "bytertc_video.h"),
    join(volcSdk, "include", "rtc"),
    join(volcSdk, "lib", "x64", "VolcEngineRTC.lib"),
    join(agoraInclude, "IAgoraRtcEngine.h"),
  ]) {
    if (!existsSync(required)) {
      throw new Error(`RTC SDK 稀疏拉取缺少必需文件：${required}`);
    }
  }
  writeGhFile("GITHUB_ENV", {
    CDAPP_VOLC_SDK: volcSdk,
    CDAPP_AGORA_INCLUDE: agoraInclude,
  });
  console.log(`RTC SDK ready: ${volcSdk}`);
}

function cmdStagePlatform(rootDir: string, flags: Record<string, string | boolean>) {
  const platform = requireFlag(flags, "platform");
  const version = requireFlag(flags, "version");
  const outDir = resolve(requireFlag(flags, "out"));
  const requireSig = flags["require-sig"] === true || flags["require-sig"] === "true";

  if (platform !== "windows-x86_64") {
    throw new Error(`暂不支持的发布平台：${platform}`);
  }
  const nsisDir = join(rootDir, "src-tauri", "target", "release", "bundle", "nsis");
  if (!existsSync(nsisDir)) {
    throw new Error(`未找到 NSIS 产物目录：${nsisDir}`);
  }
  const { productName } = readProjectVersion(rootDir);
  const prefix = `${productName}_${version}_`;
  const installers = readdirSync(nsisDir).filter(
    (name) => name.startsWith(prefix) && name.endsWith("-setup.exe"),
  );
  if (installers.length !== 1) {
    throw new Error(
      `期望找到 1 个版本 ${version} 的 NSIS 安装包，实际找到 ${installers.length} 个：${installers.join(", ")}`,
    );
  }
  const assetName = installers[0];
  const assetSrc = join(nsisDir, assetName);
  const sigSrc = `${assetSrc}.sig`;
  let signature = "";

  if (existsSync(sigSrc)) {
    signature = verifyMinisignVersion(readFileSync(sigSrc, "utf8"), version);
  } else if (requireSig) {
    throw new Error(`未找到更新签名文件：${sigSrc}`);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  copyFileSync(assetSrc, join(outDir, assetName));
  if (signature) {
    copyFileSync(sigSrc, join(outDir, `${assetName}.sig`));
  }
  const manifest: PlatformManifest = {
    targets: ["windows-x86_64", "windows-x86_64-nsis"],
    assetName,
    signature,
  };
  writeFileSync(
    join(outDir, `platform-${platform}.json`),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  console.log(`staged ${assetName} (signed=${Boolean(signature)})`);
}

function cmdAssembleRelease(rootDir: string, flags: Record<string, string | boolean>) {
  const version = requireFlag(flags, "version");
  const tag = requireFlag(flags, "tag");
  const repo = requireFlag(flags, "repo");
  const artifactsDir = resolve(requireFlag(flags, "artifacts"));
  const outDir = resolve(requireFlag(flags, "out"));

  const allFiles = collectFiles(artifactsDir);
  const manifestPaths = allFiles.filter((p) => /platform-[^/\\]+\.json$/.test(p)).sort();
  const entries = manifestPaths.map(
    (p) => JSON.parse(readFileSync(p, "utf8")) as PlatformManifest,
  );
  const notesFile =
    typeof flags["notes-file"] === "string" && flags["notes-file"].trim()
      ? resolve(flags["notes-file"].trim())
      : "";
  const notes = notesFile
    ? readFileSync(notesFile, "utf8").trim()
    : extractChangelogSection(readFileSync(join(rootDir, "CHANGELOG.md"), "utf8"), version);
  if (!notes) {
    throw new Error("更新说明内容为空");
  }
  const pubDate = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const latest = assembleLatestJson({ version, tag, repo, notes, pubDate, entries });

  const assetsDir = join(outDir, "assets");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(assetsDir, { recursive: true });

  for (const manifestPath of manifestPaths) {
    const dir = resolve(manifestPath, "..");
    const entry = JSON.parse(readFileSync(manifestPath, "utf8")) as PlatformManifest;
    const binPath = join(dir, entry.assetName);
    const sigPath = join(dir, `${entry.assetName}.sig`);
    if (!existsSync(binPath) || !existsSync(sigPath)) {
      throw new Error(`产物目录缺少安装包或签名文件：${dir}`);
    }
    copyFileSync(binPath, join(assetsDir, entry.assetName));
    copyFileSync(sigPath, join(assetsDir, `${entry.assetName}.sig`));
  }

  writeFileSync(join(assetsDir, "latest.json"), `${JSON.stringify(latest, null, 2)}\n`, "utf8");
  writeFileSync(join(outDir, "release-notes.md"), `${notes}\n`, "utf8");
  console.log(`assembled release ${tag} with ${Object.keys(latest.platforms).length} targets`);
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const rootDir = resolve(typeof flags.root === "string" ? flags.root : process.cwd());
  switch (command) {
    case "prepare":
      cmdPrepare(rootDir, flags);
      break;
    case "prepare-nightly":
      cmdPrepareNightly(rootDir, flags);
      break;
    case "check-signing":
      cmdCheckSigning(flags);
      break;
    case "fetch-rtc-sdk":
      cmdFetchRtcSdk(rootDir, flags);
      break;
    case "stage-platform":
      cmdStagePlatform(rootDir, flags);
      break;
    case "assemble-release":
      cmdAssembleRelease(rootDir, flags);
      break;
    default:
      throw new Error(`未知子命令：${command ?? "(空)"}`);
  }
}
