import { describe, expect, test } from "bun:test";
import {
  cnbAssetDownloadUrl,
  orderAssetsForUpload,
  resolveSyncTargets,
  rewriteLatestJsonForCnb,
  syncGithubTargetToCnb,
  syncReleaseToCnb,
  type FetchLike,
} from "../cnb";
import type { LatestJson } from "../release";

function makeSig(trustedComment: string): string {
  const raw = [
    "untrusted comment: signature from tauri secret key",
    "RURphn3fWW/ROv/6Xg8He5nw9Cqxv69Cjsb5nNowXZLFaKj+at/BcH5v5o9z61wpM4uNvkDDiaoLYwKp9cUHKwmCTgy30tkxggM=",
    `trusted comment: ${trustedComment}`,
    "vP7r/mAF1kdynqLMYUY8uoO4yeF1Vy0Wql/uvMfiafKr3O/aetcA6yVKklGsC3ijnZxVspfFPQnYQb86NveZCA==",
  ].join("\n");
  return Buffer.from(raw, "utf8").toString("base64");
}

function makeLatest(version: string, tag: string, assetName: string, sig: string): LatestJson {
  return {
    version,
    notes: "### 新增\n- 迁移至 CNB 镜像源",
    pub_date: "2026-12-30T10:00:00Z",
    platforms: {
      "windows-x86_64": {
        signature: sig,
        url: `https://github.com/peter2500zz/cdapp/releases/download/${tag}/${encodeURIComponent(assetName)}`,
      },
      "windows-x86_64-nsis": {
        signature: sig,
        url: `https://github.com/peter2500zz/cdapp/releases/download/${tag}/${encodeURIComponent(assetName)}`,
      },
    },
  };
}

describe("scripts/cnb", () => {
  test("rewriteLatestJsonForCnb 改写下载地址并严格校验签名与资产完整性", () => {
    const sig = makeSig("timestamp:1798606208\tfile:CD_0.2.0_x64-setup.exe\tversion:0.2.0");
    const latest = makeLatest("0.2.0", "v0.2.0", "CD_0.2.0_x64-setup.exe", sig);

    const rewritten = rewriteLatestJsonForCnb(latest, {
      cnbRepo: "peter2500zz/cdapp",
      tag: "v0.2.0",
      availableAssets: new Set(["CD_0.2.0_x64-setup.exe", "CD_0.2.0_x64-setup.exe.sig", "latest.json"]),
    });

    const expectedUrl = cnbAssetDownloadUrl("peter2500zz/cdapp", "v0.2.0", "CD_0.2.0_x64-setup.exe");
    expect(expectedUrl).toBe(
      "https://cnb.cool/peter2500zz/cdapp/-/releases/download/v0.2.0/CD_0.2.0_x64-setup.exe",
    );
    expect(rewritten.platforms["windows-x86_64"]).toEqual({ signature: sig, url: expectedUrl });
    expect(rewritten.platforms["windows-x86_64-nsis"]).toEqual({ signature: sig, url: expectedUrl });

    expect(() =>
      rewriteLatestJsonForCnb(latest, {
        cnbRepo: "peter2500zz/cdapp",
        tag: "v0.2.0",
        availableAssets: new Set(["latest.json"]),
      }),
    ).toThrow("不存在于本次同步资产中");

    const badSigLatest = makeLatest(
      "0.2.0",
      "v0.2.0",
      "CD_0.2.0_x64-setup.exe",
      makeSig("timestamp:1798606208\tfile:CD_0.2.0_x64-setup.exe\tversion:0.1.0"),
    );
    expect(() =>
      rewriteLatestJsonForCnb(badSigLatest, { cnbRepo: "peter2500zz/cdapp", tag: "v0.2.0" }),
    ).toThrow("version:0.2.0");
  });

  test("orderAssetsForUpload 始终保证 latest.json 最后上传", () => {
    expect(
      orderAssetsForUpload(["latest.json", "CD_0.2.0_x64-setup.exe.sig", "CD_0.2.0_x64-setup.exe"]),
    ).toEqual(["CD_0.2.0_x64-setup.exe", "CD_0.2.0_x64-setup.exe.sig", "latest.json"]);
  });

  test("resolveSyncTargets 正确解析事件与渠道", () => {
    expect(resolveSyncTargets({ eventName: "workflow_dispatch", inputChannel: "all" })).toEqual([
      { kind: "stable", optional: true },
      { kind: "nightly", optional: true },
    ]);
    expect(resolveSyncTargets({ eventName: "workflow_dispatch", inputChannel: "stable" })).toEqual([
      { kind: "stable" },
    ]);
    expect(resolveSyncTargets({ eventName: "workflow_dispatch", inputChannel: "nightly" })).toEqual([
      { kind: "nightly" },
    ]);
    expect(
      resolveSyncTargets({ eventName: "release", releaseTag: "v0.2.0", isPrerelease: false }),
    ).toEqual([{ kind: "tag", tag: "v0.2.0" }]);
    expect(() =>
      resolveSyncTargets({ eventName: "workflow_dispatch", inputChannel: "canary" }),
    ).toThrow("未知同步渠道");
  });

  test("syncReleaseToCnb 新建正式版时先传资产再切换 latest，且 PUT 不携带鉴权头", async () => {
    const sig = makeSig("timestamp:1798606208\tfile:CD_0.2.0_x64-setup.exe\tversion:0.2.0");
    const latest = makeLatest("0.2.0", "v0.2.0", "CD_0.2.0_x64-setup.exe", sig);
    const events: string[] = [];
    let uploadedLatestBody = "";
    let createPayload: Record<string, unknown> | null = null;
    let patchPayload: Record<string, unknown> | null = null;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (method === "GET" && url.endsWith("/-/releases/tags/v0.2.0")) {
        events.push("get-tag");
        expect(headers.Authorization).toBe("Bearer secret-cnb-token");
        return new Response("not found", { status: 404 });
      }
      if (method === "POST" && url.endsWith("/-/releases")) {
        events.push("create-release");
        createPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ id: "rel-1", tag_name: "v0.2.0" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/-/releases/rel-1/asset-upload-url")) {
        const body = JSON.parse(String(init?.body)) as { asset_name: string; overwrite: boolean; ttl: number };
        expect(body.overwrite).toBe(true);
        expect(body.ttl).toBe(0);
        events.push(`upload-url:${body.asset_name}`);
        return Response.json(
          {
            upload_url: `https://cos.example.test/upload/${encodeURIComponent(body.asset_name)}`,
            verify_url: `/peter2500zz/cdapp/-/releases/rel-1/asset-upload-confirmation/tok/${encodeURIComponent(body.asset_name)}`,
          },
          { status: 201 },
        );
      }
      if (method === "PUT" && url.startsWith("https://cos.example.test/upload/")) {
        const parts = url.split("/");
        const name = decodeURIComponent(parts[parts.length - 1]);
        expect(headers.Authorization).toBeUndefined();
        events.push(`put:${name}`);
        if (name === "latest.json") {
          uploadedLatestBody = Buffer.from(init?.body as Uint8Array).toString("utf8");
        }
        return new Response("", { status: 200 });
      }
      if (method === "POST" && url.includes("/asset-upload-confirmation/tok/")) {
        const parts = url.split("/");
        const name = decodeURIComponent(parts[parts.length - 1]);
        expect(headers.Authorization).toBe("Bearer secret-cnb-token");
        events.push(`confirm:${name}`);
        return new Response("", { status: 200 });
      }
      if (method === "PATCH" && url.endsWith("/-/releases/rel-1")) {
        events.push("patch-release");
        patchPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ id: "rel-1" }, { status: 200 });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    };

    const res = await syncReleaseToCnb({
      cnbRepo: "peter2500zz/cdapp",
      token: "secret-cnb-token",
      tag: "v0.2.0",
      targetCommitish: "abc1234",
      title: "CD v0.2.0",
      body: "### 新增\n- 自动更新",
      prerelease: false,
      makeLatest: true,
      assets: [
        { name: "latest.json", bytes: Buffer.from(JSON.stringify(latest), "utf8") },
        { name: "CD_0.2.0_x64-setup.exe", bytes: new Uint8Array([1, 2, 3, 4]) },
        { name: "CD_0.2.0_x64-setup.exe.sig", bytes: Buffer.from(sig, "utf8") },
      ],
      fetchFn: mockFetch,
      retryDelayMs: 0,
    });

    expect(res.releaseId).toBe("rel-1");
    expect(res.uploaded).toEqual([
      "CD_0.2.0_x64-setup.exe",
      "CD_0.2.0_x64-setup.exe.sig",
      "latest.json",
    ]);
    expect(createPayload).toMatchObject({
      tag_name: "v0.2.0",
      target_commitish: "abc1234",
      draft: false,
      prerelease: false,
      make_latest: "false",
    });
    expect(patchPayload).toMatchObject({
      draft: false,
      prerelease: false,
      make_latest: "true",
    });
    expect(events.indexOf("confirm:CD_0.2.0_x64-setup.exe")).toBeLessThan(
      events.indexOf("upload-url:latest.json"),
    );
    expect(events.indexOf("confirm:latest.json")).toBeLessThan(events.indexOf("patch-release"));

    const parsedUploaded = JSON.parse(uploadedLatestBody) as LatestJson;
    expect(parsedUploaded.platforms["windows-x86_64"].url).toBe(
      "https://cnb.cool/peter2500zz/cdapp/-/releases/download/v0.2.0/CD_0.2.0_x64-setup.exe",
    );
  });

  test("syncReleaseToCnb 更新滚动 nightly 时保持非 latest、支持重试并清理旧产物", async () => {
    const sig = makeSig(
      "timestamp:1798606208\tfile:CD_0.1.1-nightly.20261230.5_x64-setup.exe\tversion:0.1.1-nightly.20261230.5",
    );
    const latest = makeLatest(
      "0.1.1-nightly.20261230.5",
      "nightly",
      "CD_0.1.1-nightly.20261230.5_x64-setup.exe",
      sig,
    );
    const deletedIds: string[] = [];
    let putAttempts = 0;
    let patchPayload: Record<string, unknown> | null = null;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (method === "GET" && url.endsWith("/-/releases/tags/nightly")) {
        return Response.json({
          id: "rel-nightly",
          tag_name: "nightly",
          assets: [
            { id: "old-1", name: "CD_0.1.1-nightly.20261230.4_x64-setup.exe" },
            { id: "old-2", name: "CD_0.1.1-nightly.20261230.4_x64-setup.exe.sig" },
            { id: "keep-1", name: "latest.json" },
          ],
        });
      }
      if (method === "POST" && url.endsWith("/-/releases/rel-nightly/asset-upload-url")) {
        const body = JSON.parse(String(init?.body)) as { asset_name: string };
        return Response.json(
          {
            upload_url: `https://cos.example.test/upload/${encodeURIComponent(body.asset_name)}`,
            verify_url: `https://api.cnb.cool/peter2500zz/cdapp/-/releases/rel-nightly/asset-upload-confirmation/tok/${encodeURIComponent(body.asset_name)}`,
          },
          { status: 201 },
        );
      }
      if (method === "PUT") {
        if (url.endsWith("CD_0.1.1-nightly.20261230.5_x64-setup.exe")) {
          putAttempts += 1;
          if (putAttempts === 1) {
            return new Response("temporary error", { status: 503 });
          }
        }
        return new Response("", { status: 200 });
      }
      if (method === "POST" && url.includes("/asset-upload-confirmation/")) {
        return new Response("", { status: 200 });
      }
      if (method === "PATCH" && url.endsWith("/-/releases/rel-nightly")) {
        patchPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("", { status: 200 });
      }
      if (method === "DELETE" && url.includes("/-/releases/rel-nightly/assets/")) {
        const parts = url.split("/");
        deletedIds.push(parts[parts.length - 1]);
        return new Response("", { status: 204 });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    };

    const res = await syncReleaseToCnb({
      cnbRepo: "peter2500zz/cdapp",
      token: "secret-cnb-token",
      tag: "nightly",
      title: "CD Nightly (0.1.1-nightly.20261230.5)",
      body: "### 预览构建",
      prerelease: true,
      makeLatest: false,
      assets: [
        { name: "CD_0.1.1-nightly.20261230.5_x64-setup.exe", bytes: new Uint8Array([9, 8, 7]) },
        { name: "CD_0.1.1-nightly.20261230.5_x64-setup.exe.sig", bytes: Buffer.from(sig, "utf8") },
        { name: "latest.json", bytes: Buffer.from(JSON.stringify(latest), "utf8") },
      ],
      fetchFn: mockFetch,
      retryDelayMs: 0,
    });

    expect(putAttempts).toBe(2);
    expect(patchPayload).toMatchObject({ prerelease: true, make_latest: "false" });
    expect(deletedIds).toEqual(["old-1", "old-2"]);
    expect(res.deleted).toEqual([
      "CD_0.1.1-nightly.20261230.4_x64-setup.exe",
      "CD_0.1.1-nightly.20261230.4_x64-setup.exe.sig",
    ]);
  });

  test("syncGithubTargetToCnb 拉取 GitHub Release 资产并改写后同步至 CNB", async () => {
    const sig = makeSig("timestamp:1798606208\tfile:CD_0.1.0_x64-setup.exe\tversion:0.1.0");
    const latest = makeLatest("0.1.0", "v0.1.0", "CD_0.1.0_x64-setup.exe", sig);
    const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00]);
    const latestBytes = Buffer.from(JSON.stringify(latest), "utf8");
    const sigBytes = Buffer.from(sig, "utf8");
    let uploadedManifest = "";

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "https://api.github.com/repos/peter2500zz/cdapp/releases/latest") {
        return Response.json({
          tag_name: "v0.1.0",
          name: "CD v0.1.0",
          body: "### 新增\n- 初版",
          draft: false,
          prerelease: false,
          target_commitish: "main",
          assets: [
            {
              name: "CD_0.1.0_x64-setup.exe",
              size: exeBytes.byteLength,
              url: "https://api.github.com/assets/1",
              browser_download_url: "https://github.com/dl/CD_0.1.0_x64-setup.exe",
            },
            {
              name: "CD_0.1.0_x64-setup.exe.sig",
              size: sigBytes.byteLength,
              url: "https://api.github.com/assets/2",
              browser_download_url: "https://github.com/dl/CD_0.1.0_x64-setup.exe.sig",
            },
            {
              name: "latest.json",
              size: latestBytes.byteLength,
              url: "https://api.github.com/assets/3",
              browser_download_url: "https://github.com/dl/latest.json",
            },
          ],
        });
      }
      if (url === "https://github.com/dl/CD_0.1.0_x64-setup.exe") return new Response(exeBytes);
      if (url === "https://github.com/dl/CD_0.1.0_x64-setup.exe.sig") return new Response(sigBytes);
      if (url === "https://github.com/dl/latest.json") return new Response(latestBytes);
      if (method === "GET" && url.endsWith("/-/releases/tags/v0.1.0")) {
        return new Response("", { status: 404 });
      }
      if (method === "POST" && url.endsWith("/-/releases")) {
        return Response.json({ id: "cnb-1", tag_name: "v0.1.0" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/asset-upload-url")) {
        const body = JSON.parse(String(init?.body)) as { asset_name: string };
        return Response.json(
          {
            upload_url: `https://cos.example.test/${body.asset_name}`,
            verify_url: `https://api.cnb.cool/verify/${body.asset_name}`,
          },
          { status: 201 },
        );
      }
      if (method === "PUT" && url.startsWith("https://cos.example.test/")) {
        if (url.endsWith("/latest.json")) {
          uploadedManifest = Buffer.from(init?.body as Uint8Array).toString("utf8");
        }
        return new Response("", { status: 200 });
      }
      if (method === "POST" && url.startsWith("https://api.cnb.cool/verify/")) {
        return new Response("", { status: 200 });
      }
      if (method === "PATCH" && url.endsWith("/-/releases/cnb-1")) {
        return new Response("", { status: 200 });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    };

    const res = await syncGithubTargetToCnb({
      githubRepo: "peter2500zz/cdapp",
      cnbRepo: "peter2500zz/cdapp",
      cnbToken: "secret-token",
      target: { kind: "stable" },
      skipGit: true,
      fetchFn: mockFetch,
      retryDelayMs: 0,
    });

    expect(res.synced).toBe(true);
    expect(res.tag).toBe("v0.1.0");
    const parsed = JSON.parse(uploadedManifest) as LatestJson;
    expect(parsed.platforms["windows-x86_64"].url).toBe(
      "https://cnb.cool/peter2500zz/cdapp/-/releases/download/v0.1.0/CD_0.1.0_x64-setup.exe",
    );
  });
});
