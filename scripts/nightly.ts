import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readProjectVersion } from "./release";

const CORE_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)/;
const DATE_RE = /^\d{8}$/;

export function computeNightlyVersion(params: {
  baseVersion: string;
  baseTagExists: boolean;
  date: string;
  runNumber: number;
}): string {
  const match = CORE_SEMVER_RE.exec(params.baseVersion.trim());
  if (!match) {
    throw new Error(`基础版本号无效：${params.baseVersion}`);
  }
  if (!DATE_RE.test(params.date)) {
    throw new Error(`构建日期格式无效：${params.date}`);
  }
  if (!Number.isInteger(params.runNumber) || params.runNumber < 1) {
    throw new Error(`构建序号无效：${params.runNumber}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]) + (params.baseTagExists ? 1 : 0);
  return `${major}.${minor}.${patch}-nightly.${params.date}.${params.runNumber}`;
}

export function buildNightlyNotes(params: {
  version: string;
  sha: string;
  commits: string[];
}): string {
  const shortSha = params.sha.trim().slice(0, 7) || "unknown";
  const lines = [
    "### 预览构建",
    `- 版本：\`${params.version}\``,
    `- 提交：\`${shortSha}\``,
    "",
    "### 近期改动",
  ];
  const cleaned = params.commits.map((c) => c.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    lines.push("- 与当前稳定基线保持一致");
  } else {
    for (const subject of cleaned) {
      lines.push(`- ${subject}`);
    }
  }
  return lines.join("\n");
}

function gitOrEmpty(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function hasGitTag(rootDir: string, tag: string): boolean {
  return Boolean(gitOrEmpty(["rev-parse", "-q", "--verify", `refs/tags/${tag}`], rootDir));
}

function collectRecentCommits(rootDir: string, limit = 15): string[] {
  const latestStable = gitOrEmpty(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"], rootDir);
  const range = latestStable ? `${latestStable}..HEAD` : "HEAD";
  const raw = gitOrEmpty(["log", "--no-merges", `--max-count=${limit}`, "--pretty=format:%s", range], rootDir);
  if (raw) {
    return raw.split(/\r?\n/).filter(Boolean);
  }
  const fallback = gitOrEmpty(["log", "--no-merges", "--max-count=5", "--pretty=format:%s", "HEAD"], rootDir);
  return fallback ? fallback.split(/\r?\n/).filter(Boolean) : [];
}

function utcDateCompact(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

export function cmdPrepareNightly(rootDir: string, flags: Record<string, string | boolean>) {
  const runNumberRaw = typeof flags["run-number"] === "string" ? flags["run-number"].trim() : "";
  const runNumber = Number(runNumberRaw);
  const sha =
    typeof flags.sha === "string" && flags.sha.trim()
      ? flags.sha.trim()
      : gitOrEmpty(["rev-parse", "HEAD"], rootDir);
  const date =
    typeof flags.date === "string" && flags.date.trim() ? flags.date.trim() : utcDateCompact();
  const outDirRaw = typeof flags["out-dir"] === "string" ? flags["out-dir"].trim() : "";
  if (!outDirRaw) {
    throw new Error("缺少参数 --out-dir");
  }
  const outDir = resolve(outDirRaw);

  const project = readProjectVersion(rootDir);
  const coreMatch = CORE_SEMVER_RE.exec(project.version);
  if (!coreMatch) {
    throw new Error(`项目版本号无效：${project.version}`);
  }
  const baseTag = `v${coreMatch[1]}.${coreMatch[2]}.${coreMatch[3]}`;
  const baseTagExists = hasGitTag(rootDir, baseTag);
  const version = computeNightlyVersion({
    baseVersion: project.version,
    baseTagExists,
    date,
    runNumber,
  });

  const commits = collectRecentCommits(rootDir);
  const notes = buildNightlyNotes({ version, sha, commits });
  mkdirSync(outDir, { recursive: true });
  const notesFile = join(outDir, "nightly-notes.md");
  writeFileSync(notesFile, `${notes}\n`, "utf8");

  const ghOut = process.env.GITHUB_OUTPUT;
  if (ghOut) {
    appendFileSync(
      ghOut,
      [
        `product_name=${project.productName}`,
        `version=${version}`,
        "tag=nightly",
        `notes_file=${notesFile}`,
      ].join("\n") + "\n",
      "utf8",
    );
  }
  console.log(`prepare-nightly ok: ${version} (baseTagExists=${baseTagExists})`);
}
