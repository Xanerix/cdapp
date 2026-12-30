import { type LatestJson, verifyMinisignVersion } from "./release";

export const DEFAULT_CNB_REPO = "peter2500zz/cdapp";
export const DEFAULT_CNB_API_BASE = "https://api.cnb.cool";
export const DEFAULT_CNB_WEB_BASE = "https://cnb.cool";
export const ASSET_UPLOAD_RETRIES = 3;
export const DEFAULT_RETRY_DELAY_MS = 1500;

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type LocalAsset = {
  name: string;
  bytes: Uint8Array;
};

export type CnbReleaseAsset = {
  id: string;
  name: string;
  size?: number;
};

export type CnbRelease = {
  id: string;
  tag_name: string;
  name?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  is_latest?: boolean;
  assets?: CnbReleaseAsset[];
};

type CnbUploadUrlResponse = {
  upload_url?: string;
  verify_url?: string;
  expires_in_sec?: number;
};

export function sanitizeSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("***");
}

export async function readErrorSnippet(res: Response, secret: string): Promise<string> {
  const raw = await res.text().catch(() => "");
  const trimmed = raw.trim().slice(0, 300);
  return sanitizeSecret(trimmed || res.statusText || "unknown error", secret);
}

export async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

export function cnbAssetDownloadUrl(
  cnbRepo: string,
  tag: string,
  assetName: string,
  webBase = DEFAULT_CNB_WEB_BASE,
): string {
  const base = webBase.replace(/\/+$/, "");
  return `${base}/${cnbRepo}/-/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

function extractAssetNameFromUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`latest.json 平台下载地址无效：${rawUrl}`);
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  if (!last) {
    throw new Error(`latest.json 平台下载地址缺少文件名：${rawUrl}`);
  }
  const decoded = decodeURIComponent(last);
  if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
    throw new Error(`latest.json 平台文件名非法：${decoded}`);
  }
  return decoded;
}

export function rewriteLatestJsonForCnb(
  latest: LatestJson,
  params: {
    cnbRepo: string;
    tag: string;
    webBase?: string;
    availableAssets?: ReadonlySet<string>;
  },
): LatestJson {
  const version = typeof latest.version === "string" ? latest.version.trim() : "";
  if (!version) {
    throw new Error("latest.json 缺少有效的 version 字段");
  }
  const entries = Object.entries(latest.platforms ?? {});
  if (entries.length === 0) {
    throw new Error("latest.json 缺少任何平台更新条目");
  }
  const webBase = params.webBase ?? DEFAULT_CNB_WEB_BASE;
  const platforms: Record<string, { signature: string; url: string }> = {};
  for (const [target, info] of entries) {
    const signature = verifyMinisignVersion(info.signature, version);
    const assetName = extractAssetNameFromUrl(info.url);
    if (params.availableAssets && !params.availableAssets.has(assetName)) {
      throw new Error(`latest.json 引用的产物不存在于本次同步资产中：${assetName}`);
    }
    platforms[target] = {
      signature,
      url: cnbAssetDownloadUrl(params.cnbRepo, params.tag, assetName, webBase),
    };
  }
  return {
    version,
    notes: latest.notes ?? "",
    pub_date: latest.pub_date ?? "",
    platforms,
  };
}

export function orderAssetsForUpload(fileNames: string[]): string[] {
  const nonManifest = fileNames.filter((n) => n !== "latest.json").sort();
  return fileNames.includes("latest.json") ? [...nonManifest, "latest.json"] : nonManifest;
}

function cnbJsonHeaders(token: string, withBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.cnb.api+json",
  };
  if (withBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function fetchCnbReleaseByTag(params: {
  apiBase: string;
  cnbRepo: string;
  tag: string;
  token: string;
  fetchFn: FetchLike;
}): Promise<CnbRelease | null> {
  const url = `${params.apiBase}/${params.cnbRepo}/-/releases/tags/${encodeURIComponent(params.tag)}`;
  const res = await params.fetchFn(url, {
    method: "GET",
    headers: cnbJsonHeaders(params.token, false),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await readErrorSnippet(res, params.token);
    throw new Error(`查询 CNB Release（${params.tag}）失败（HTTP ${res.status}）：${detail}`);
  }
  return (await res.json()) as CnbRelease;
}

async function createCnbRelease(params: {
  apiBase: string;
  cnbRepo: string;
  token: string;
  tag: string;
  targetCommitish?: string;
  title: string;
  body: string;
  prerelease: boolean;
  makeLatest: boolean;
  fetchFn: FetchLike;
}): Promise<CnbRelease> {
  const url = `${params.apiBase}/${params.cnbRepo}/-/releases`;
  const payload: Record<string, unknown> = {
    tag_name: params.tag,
    name: params.title,
    body: params.body,
    draft: false,
    prerelease: params.prerelease,
    make_latest: params.makeLatest ? "true" : "false",
  };
  if (params.targetCommitish) {
    payload.target_commitish = params.targetCommitish;
  }
  const res = await params.fetchFn(url, {
    method: "POST",
    headers: cnbJsonHeaders(params.token, true),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const detail = await readErrorSnippet(res, params.token);
    throw new Error(`创建 CNB Release（${params.tag}）失败（HTTP ${res.status}）：${detail}`);
  }
  const created = (await res.json()) as CnbRelease;
  if (!created?.id) {
    throw new Error(`创建 CNB Release（${params.tag}）响应缺少 id`);
  }
  return created;
}

async function patchCnbRelease(params: {
  apiBase: string;
  cnbRepo: string;
  token: string;
  releaseId: string;
  title: string;
  body: string;
  prerelease: boolean;
  makeLatest: boolean;
  fetchFn: FetchLike;
}): Promise<void> {
  const url = `${params.apiBase}/${params.cnbRepo}/-/releases/${encodeURIComponent(params.releaseId)}`;
  const res = await params.fetchFn(url, {
    method: "PATCH",
    headers: cnbJsonHeaders(params.token, true),
    body: JSON.stringify({
      name: params.title,
      body: params.body,
      draft: false,
      prerelease: params.prerelease,
      make_latest: params.makeLatest ? "true" : "false",
    }),
  });
  if (!res.ok) {
    const detail = await readErrorSnippet(res, params.token);
    throw new Error(`更新 CNB Release（${params.releaseId}）失败（HTTP ${res.status}）：${detail}`);
  }
}

async function uploadSingleCnbAsset(params: {
  apiBase: string;
  cnbRepo: string;
  token: string;
  releaseId: string;
  asset: LocalAsset;
  fetchFn: FetchLike;
  retryDelayMs: number;
}): Promise<void> {
  const uploadUrlEndpoint = `${params.apiBase}/${params.cnbRepo}/-/releases/${encodeURIComponent(params.releaseId)}/asset-upload-url`;
  let lastError: unknown;

  for (let attempt = 1; attempt <= ASSET_UPLOAD_RETRIES; attempt += 1) {
    try {
      const reqRes = await params.fetchFn(uploadUrlEndpoint, {
        method: "POST",
        headers: cnbJsonHeaders(params.token, true),
        body: JSON.stringify({
          asset_name: params.asset.name,
          size: params.asset.bytes.byteLength,
          overwrite: true,
          ttl: 0,
        }),
      });
      if (!reqRes.ok) {
        const detail = await readErrorSnippet(reqRes, params.token);
        throw new Error(`申请上传地址失败（HTTP ${reqRes.status}）：${detail}`);
      }
      const uploadInfo = (await reqRes.json()) as CnbUploadUrlResponse;
      if (!uploadInfo.upload_url || !uploadInfo.verify_url) {
        throw new Error("申请上传地址响应缺少 upload_url 或 verify_url");
      }

      const bodyBytes = new Uint8Array(params.asset.bytes);
      const putRes = await params.fetchFn(uploadInfo.upload_url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bodyBytes.byteLength),
        },
        body: bodyBytes,
      });
      if (!putRes.ok) {
        const detail = await readErrorSnippet(putRes, params.token);
        throw new Error(`上传文件内容失败（HTTP ${putRes.status}）：${detail}`);
      }

      const verifyUrl = new URL(uploadInfo.verify_url, `${params.apiBase}/`).toString();
      const confirmRes = await params.fetchFn(verifyUrl, {
        method: "POST",
        headers: cnbJsonHeaders(params.token, false),
      });
      if (!confirmRes.ok) {
        const detail = await readErrorSnippet(confirmRes, params.token);
        throw new Error(`确认附件上传失败（HTTP ${confirmRes.status}）：${detail}`);
      }
      return;
    } catch (err) {
      lastError = err;
      if (attempt < ASSET_UPLOAD_RETRIES) {
        await sleep(params.retryDelayMs);
      }
    }
  }
  const msg = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`上传附件 ${params.asset.name} 失败：${sanitizeSecret(msg, params.token)}`);
}

async function deleteCnbAsset(params: {
  apiBase: string;
  cnbRepo: string;
  token: string;
  releaseId: string;
  assetId: string;
  fetchFn: FetchLike;
}): Promise<void> {
  const url = `${params.apiBase}/${params.cnbRepo}/-/releases/${encodeURIComponent(params.releaseId)}/assets/${encodeURIComponent(params.assetId)}`;
  const res = await params.fetchFn(url, {
    method: "DELETE",
    headers: cnbJsonHeaders(params.token, false),
  });
  if (!res.ok && res.status !== 404) {
    const detail = await readErrorSnippet(res, params.token);
    throw new Error(`删除旧附件 ${params.assetId} 失败（HTTP ${res.status}）：${detail}`);
  }
}

export async function syncReleaseToCnb(params: {
  cnbRepo: string;
  token: string;
  tag: string;
  targetCommitish?: string;
  title: string;
  body: string;
  prerelease: boolean;
  makeLatest: boolean;
  assets: LocalAsset[];
  apiBase?: string;
  webBase?: string;
  fetchFn?: FetchLike;
  retryDelayMs?: number;
}): Promise<{ releaseId: string; uploaded: string[]; deleted: string[] }> {
  const apiBase = (params.apiBase ?? DEFAULT_CNB_API_BASE).replace(/\/+$/, "");
  const webBase = (params.webBase ?? DEFAULT_CNB_WEB_BASE).replace(/\/+$/, "");
  const fetchFn: FetchLike = params.fetchFn ?? ((input, init) => fetch(input, init));
  const retryDelayMs = params.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const assetMap = new Map<string, Uint8Array>();
  for (const asset of params.assets) {
    assetMap.set(asset.name, asset.bytes);
  }
  const rawLatest = assetMap.get("latest.json");
  if (!rawLatest) {
    throw new Error(`Release ${params.tag} 缺少 latest.json`);
  }
  const parsedLatest = JSON.parse(Buffer.from(rawLatest).toString("utf8")) as LatestJson;
  const rewritten = rewriteLatestJsonForCnb(parsedLatest, {
    cnbRepo: params.cnbRepo,
    tag: params.tag,
    webBase,
    availableAssets: new Set(assetMap.keys()),
  });
  assetMap.set("latest.json", Buffer.from(`${JSON.stringify(rewritten, null, 2)}\n`, "utf8"));

  const existing = await fetchCnbReleaseByTag({
    apiBase,
    cnbRepo: params.cnbRepo,
    tag: params.tag,
    token: params.token,
    fetchFn,
  });

  const existingAssets = existing?.assets ?? [];
  const releaseId = existing
    ? existing.id
    : (
        await createCnbRelease({
          apiBase,
          cnbRepo: params.cnbRepo,
          token: params.token,
          tag: params.tag,
          targetCommitish: params.targetCommitish,
          title: params.title,
          body: params.body,
          prerelease: params.prerelease,
          makeLatest: false,
          fetchFn,
        })
      ).id;

  const orderedNames = orderAssetsForUpload([...assetMap.keys()]);
  for (const name of orderedNames) {
    const bytes = assetMap.get(name)!;
    await uploadSingleCnbAsset({
      apiBase,
      cnbRepo: params.cnbRepo,
      token: params.token,
      releaseId,
      asset: { name, bytes },
      fetchFn,
      retryDelayMs,
    });
  }

  if (existing || params.makeLatest) {
    await patchCnbRelease({
      apiBase,
      cnbRepo: params.cnbRepo,
      token: params.token,
      releaseId,
      title: params.title,
      body: params.body,
      prerelease: params.prerelease,
      makeLatest: params.makeLatest,
      fetchFn,
    });
  }

  const newNames = new Set(orderedNames);
  const deleted: string[] = [];
  for (const oldAsset of existingAssets) {
    if (!oldAsset.id || newNames.has(oldAsset.name)) continue;
    try {
      await deleteCnbAsset({
        apiBase,
        cnbRepo: params.cnbRepo,
        token: params.token,
        releaseId,
        assetId: oldAsset.id,
        fetchFn,
      });
      deleted.push(oldAsset.name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`清理旧附件 ${oldAsset.name} 失败，已忽略：${sanitizeSecret(msg, params.token)}`);
    }
  }

  return { releaseId, uploaded: orderedNames, deleted };
}
