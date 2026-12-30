import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ASSET_UPLOAD_RETRIES,
  DEFAULT_CNB_REPO,
  DEFAULT_CNB_WEB_BASE,
  DEFAULT_RETRY_DELAY_MS,
  type FetchLike,
  type LocalAsset,
  readErrorSnippet,
  sanitizeSecret,
  sleep,
  syncReleaseToCnb,
} from "./cnbApi";

export {
  cnbAssetDownloadUrl,
  DEFAULT_CNB_API_BASE,
  DEFAULT_CNB_REPO,
  DEFAULT_CNB_WEB_BASE,
  type FetchLike,
  type LocalAsset,
  orderAssetsForUpload,
  rewriteLatestJsonForCnb,
  syncReleaseToCnb,
} from "./cnbApi";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";

export type SyncTarget =
  | { kind: "stable"; optional?: boolean }
  | { kind: "nightly"; optional?: boolean }
  | { kind: "tag"; tag: string };

type GithubReleaseAsset = {
  name: string;
  size: number;
  url: string;
  browser_download_url: string;
};

type GithubRelease = {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  target_commitish?: string;
  assets: GithubReleaseAsset[];
};

export function resolveSyncTargets(params: {
  eventName: string;
  inputChannel?: string;
  releaseTag?: string;
  isPrerelease?: boolean;
}): SyncTarget[] {
  const eventName = params.eventName.trim();
  if (eventName === "release") {
    const tag = params.releaseTag?.trim();
    if (tag) return [{ kind: "tag", tag }];
    return params.isPrerelease ? [{ kind: "nightly" }] : [{ kind: "stable" }];
  }
  const channel = (params.inputChannel ?? "all").trim() || "all";
  switch (channel) {
    case "all":
      return [
        { kind: "stable", optional: true },
        { kind: "nightly", optional: true },
      ];
    case "stable":
      return [{ kind: "stable" }];
    case "nightly":
      return [{ kind: "nightly" }];
    default:
      throw new Error(`未知同步渠道：${channel}`);
  }
}

function runGitWithCnbAuth(
  args: string[],
  rootDir: string,
  webBase: string,
  token: string,
): string {
  const origin = new URL(webBase).origin;
  const basic = Buffer.from(`cnb:${token}`, "utf8").toString("base64");
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    },
  }).trim();
}

function gitReadOrEmpty(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function pushGitTagToCnb(params: {
  rootDir: string;
  cnbRepo: string;
  webBase: string;
  token: string;
  tag: string;
  commit?: string;
}): string | undefined {
  const remoteUrl = `${params.webBase.replace(/\/+$/, "")}/${params.cnbRepo}.git`;
  let localTagCommit = gitReadOrEmpty(
    ["rev-parse", "-q", "--verify", `refs/tags/${params.tag}^{commit}`],
    params.rootDir,
  );
  if (!localTagCommit && params.commit) {
    execFileSync("git", ["tag", "-f", params.tag, params.commit], {
      cwd: params.rootDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    localTagCommit = gitReadOrEmpty(
      ["rev-parse", "-q", "--verify", `refs/tags/${params.tag}^{commit}`],
      params.rootDir,
    );
  }
  if (!localTagCommit) {
    try {
      execFileSync("git", ["fetch", "origin", "tag", params.tag, "--force"], {
        cwd: params.rootDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      localTagCommit = gitReadOrEmpty(
        ["rev-parse", "-q", "--verify", `refs/tags/${params.tag}^{commit}`],
        params.rootDir,
      );
    } catch {
      localTagCommit = "";
    }
  }
  if (!localTagCommit) {
    return params.commit;
  }

  try {
    const remoteHeads = runGitWithCnbAuth(
      ["ls-remote", "--heads", remoteUrl],
      params.rootDir,
      params.webBase,
      params.token,
    );
    const refspecs = [`+refs/tags/${params.tag}:refs/tags/${params.tag}`];
    if (!remoteHeads) {
      const headCommit = gitReadOrEmpty(["rev-parse", "-q", "--verify", "HEAD^{commit}"], params.rootDir);
      if (headCommit) {
        refspecs.unshift(`${headCommit}:refs/heads/main`);
      }
    }
    runGitWithCnbAuth(["push", remoteUrl, ...refspecs], params.rootDir, params.webBase, params.token);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `推送 Git 标签 ${params.tag} 到 CNB 失败，将继续尝试 Release API（请确认 CNB_TOKEN 具备 repo-code:rw 与 repo-release:rw 权限）：${sanitizeSecret(msg, params.token)}`,
    );
  }
  return localTagCommit;
}

async function fetchGithubRelease(params: {
  githubRepo: string;
  target: SyncTarget;
  ghToken?: string;
  githubApiBase: string;
  fetchFn: FetchLike;
}): Promise<GithubRelease | null> {
  const path =
    params.target.kind === "stable"
      ? `/repos/${params.githubRepo}/releases/latest`
      : params.target.kind === "nightly"
        ? `/repos/${params.githubRepo}/releases/tags/nightly`
        : `/repos/${params.githubRepo}/releases/tags/${encodeURIComponent(params.target.tag)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "cdapp-cnb-mirror-sync",
  };
  if (params.ghToken) {
    headers.Authorization = `Bearer ${params.ghToken}`;
  }
  const res = await params.fetchFn(`${params.githubApiBase}${path}`, { method: "GET", headers });
  if (res.status === 404) return null;
  if (!res.ok) {
    const snippet = await readErrorSnippet(res, params.ghToken ?? "");
    throw new Error(`查询 GitHub Release 失败（${path}，HTTP ${res.status}）：${snippet}`);
  }
  return (await res.json()) as GithubRelease;
}

async function downloadGithubAsset(params: {
  asset: GithubReleaseAsset;
  fetchFn: FetchLike;
  retryDelayMs: number;
}): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= ASSET_UPLOAD_RETRIES; attempt += 1) {
    try {
      const res = await params.fetchFn(params.asset.browser_download_url, {
        method: "GET",
        headers: { "User-Agent": "cdapp-cnb-mirror-sync" },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (params.asset.size > 0 && bytes.byteLength !== params.asset.size) {
        throw new Error(`大小不匹配（期望 ${params.asset.size}，实际 ${bytes.byteLength}）`);
      }
      return bytes;
    } catch (err) {
      lastError = err;
      if (attempt < ASSET_UPLOAD_RETRIES) {
        await sleep(params.retryDelayMs);
      }
    }
  }
  const msg = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`下载 GitHub 附件 ${params.asset.name} 失败：${msg}`);
}

export async function syncGithubTargetToCnb(params: {
  githubRepo: string;
  cnbRepo: string;
  cnbToken: string;
  ghToken?: string;
  target: SyncTarget;
  rootDir?: string;
  skipGit?: boolean;
  githubApiBase?: string;
  cnbApiBase?: string;
  cnbWebBase?: string;
  fetchFn?: FetchLike;
  retryDelayMs?: number;
}): Promise<{ synced: boolean; tag?: string; uploaded: string[]; deleted: string[] }> {
  const githubApiBase = (params.githubApiBase ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, "");
  const cnbWebBase = (params.cnbWebBase ?? DEFAULT_CNB_WEB_BASE).replace(/\/+$/, "");
  const fetchFn: FetchLike = params.fetchFn ?? ((input, init) => fetch(input, init));
  const retryDelayMs = params.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const ghRelease = await fetchGithubRelease({
    githubRepo: params.githubRepo,
    target: params.target,
    ghToken: params.ghToken,
    githubApiBase,
    fetchFn,
  });
  if (!ghRelease) {
    if ("optional" in params.target && params.target.optional) {
      console.log(`GitHub 尚无 ${params.target.kind} Release，跳过同步`);
      return { synced: false, uploaded: [], deleted: [] };
    }
    throw new Error(`GitHub 未找到目标 Release（${params.target.kind}）`);
  }
  if (ghRelease.draft) {
    console.log(`GitHub Release ${ghRelease.tag_name} 仍为草稿，跳过同步`);
    return { synced: false, uploaded: [], deleted: [] };
  }

  const assets: LocalAsset[] = [];
  for (const item of ghRelease.assets) {
    const bytes = await downloadGithubAsset({ asset: item, fetchFn, retryDelayMs });
    assets.push({ name: item.name, bytes });
  }

  let targetCommitish = ghRelease.target_commitish || undefined;
  if (!params.skipGit && params.rootDir) {
    targetCommitish =
      pushGitTagToCnb({
        rootDir: params.rootDir,
        cnbRepo: params.cnbRepo,
        webBase: cnbWebBase,
        token: params.cnbToken,
        tag: ghRelease.tag_name,
      }) ?? targetCommitish;
  }

  const prerelease = Boolean(ghRelease.prerelease);
  const result = await syncReleaseToCnb({
    cnbRepo: params.cnbRepo,
    token: params.cnbToken,
    tag: ghRelease.tag_name,
    targetCommitish,
    title: ghRelease.name?.trim() || ghRelease.tag_name,
    body: ghRelease.body ?? "",
    prerelease,
    makeLatest: !prerelease,
    assets,
    apiBase: params.cnbApiBase,
    webBase: cnbWebBase,
    fetchFn,
    retryDelayMs,
  });
  console.log(
    `CNB mirror synced: ${params.cnbRepo}@${ghRelease.tag_name} (uploaded=${result.uploaded.length}, deleted=${result.deleted.length})`,
  );
  return { synced: true, tag: ghRelease.tag_name, uploaded: result.uploaded, deleted: result.deleted };
}

function parseFlags(args: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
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

function requireCnbToken(): string {
  const token = process.env.CNB_TOKEN?.trim();
  if (!token) {
    throw new Error("缺少环境变量 CNB_TOKEN");
  }
  return token;
}

async function cmdSyncLocal(rootDir: string, flags: Record<string, string | boolean>) {
  const token = requireCnbToken();
  const cnbRepo =
    typeof flags["cnb-repo"] === "string" && flags["cnb-repo"].trim()
      ? flags["cnb-repo"].trim()
      : DEFAULT_CNB_REPO;
  const tag = requireFlag(flags, "tag");
  const title = requireFlag(flags, "title");
  const notesFile = resolve(requireFlag(flags, "notes-file"));
  const assetsDir = resolve(requireFlag(flags, "assets-dir"));
  const commit = typeof flags.commit === "string" && flags.commit.trim() ? flags.commit.trim() : undefined;
  const prerelease = flags.prerelease === true || flags.prerelease === "true";
  const makeLatest =
    flags["make-latest"] !== undefined
      ? flags["make-latest"] === true || flags["make-latest"] === "true"
      : !prerelease;
  const skipGit = flags["skip-git"] === true || flags["skip-git"] === "true";

  const body = readFileSync(notesFile, "utf8").trim();
  const assets: LocalAsset[] = readdirSync(assetsDir)
    .filter((name) => statSync(join(assetsDir, name)).isFile())
    .map((name) => ({
      name,
      bytes: new Uint8Array(readFileSync(join(assetsDir, name))),
    }));
  if (assets.length === 0) {
    throw new Error(`产物目录为空：${assetsDir}`);
  }

  let targetCommitish = commit;
  if (!skipGit) {
    targetCommitish =
      pushGitTagToCnb({
        rootDir,
        cnbRepo,
        webBase: DEFAULT_CNB_WEB_BASE,
        token,
        tag,
        commit,
      }) ?? targetCommitish;
  }

  const result = await syncReleaseToCnb({
    cnbRepo,
    token,
    tag,
    targetCommitish,
    title,
    body,
    prerelease,
    makeLatest,
    assets,
  });
  console.log(
    `CNB local sync ok: ${cnbRepo}@${tag} (uploaded=${result.uploaded.length}, deleted=${result.deleted.length})`,
  );
}

async function cmdSyncGithub(rootDir: string, flags: Record<string, string | boolean>) {
  const cnbToken = requireCnbToken();
  const githubRepo = requireFlag(flags, "github-repo");
  const cnbRepo =
    typeof flags["cnb-repo"] === "string" && flags["cnb-repo"].trim()
      ? flags["cnb-repo"].trim()
      : DEFAULT_CNB_REPO;
  const eventName =
    typeof flags.event === "string" && flags.event.trim() ? flags.event.trim() : "workflow_dispatch";
  const inputChannel = typeof flags.channel === "string" ? flags.channel : undefined;
  const releaseTag = typeof flags["release-tag"] === "string" ? flags["release-tag"] : undefined;
  const isPrerelease = flags["is-prerelease"] === true || flags["is-prerelease"] === "true";
  const skipGit = flags["skip-git"] === true || flags["skip-git"] === "true";
  const ghToken = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || undefined;

  const targets = resolveSyncTargets({ eventName, inputChannel, releaseTag, isPrerelease });
  let syncedCount = 0;
  for (const target of targets) {
    const res = await syncGithubTargetToCnb({
      githubRepo,
      cnbRepo,
      cnbToken,
      ghToken,
      target,
      rootDir,
      skipGit,
    });
    if (res.synced) syncedCount += 1;
  }
  if (syncedCount === 0) {
    throw new Error("未找到可同步到 CNB 的已发布 Release");
  }
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const rootDir = resolve(typeof flags.root === "string" ? flags.root : process.cwd());
  switch (command) {
    case "sync-local":
      await cmdSyncLocal(rootDir, flags);
      break;
    case "sync-github":
      await cmdSyncGithub(rootDir, flags);
      break;
    default:
      throw new Error(`未知子命令：${command ?? "(空)"}`);
  }
}
