import { createStore, reconcile } from "solid-js/store";
import {
  api,
  type KookInvitePreview,
  type OopzInvitePreview,
  type Platform,
} from "../lib/api";
import {
  isText,
  normalizeOopzChannelKind,
  safeImageUrl,
  type Embed,
  type InviteChannelKind,
} from "../lib/content";
import { extractInviteLinks, type ParsedInviteLink } from "../lib/inviteLink";
import {
  dmLatestMsg,
  isDmKey,
  platformGen,
  platformMeId,
  session,
  setSession,
} from "./session/state";
import type { Message } from "./types";

export const INVITE_CACHE_TTL_MS = 5 * 60 * 1000;
export const INVITE_CACHE_MAX = 200;
export const INVITE_MAX_CONCURRENCY = 3;

const INVITE_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type ResolvedInviteMeta = {
  platform: Platform;
  code: string;
  valid: boolean;
  expired: boolean;
  itemType?: string;
  guildId?: string;
  name: string;
  icon: string | null;
  channelId?: string;
  channelName?: string;
  channelType?: InviteChannelKind;
  onlineCount?: number;
  memberCount?: number;
  inviter?: string;
  fetchedAt: number;
};

const [inviteCache, setInviteCache] = createStore<Record<string, ResolvedInviteMeta | undefined>>({});
const keyOrder: string[] = [];
const inflight = new Map<string, Promise<ResolvedInviteMeta | null>>();
let activeCount = 0;
const waitQueue: Array<() => void> = [];
let nowFn: () => number = () => Date.now();

export { inviteCache };

export function setInviteCacheClock(fn: () => number) {
  nowFn = fn;
}

export function inviteCacheKey(platform: Platform, code: string): string {
  return `${platform}:${code}`;
}

export function getCachedInvite(
  platform: Platform,
  code: string,
): ResolvedInviteMeta | undefined {
  if (!code) return undefined;
  return inviteCache[inviteCacheKey(platform, code)];
}

export function kookPreviewChannelKind(
  d: Pick<KookInvitePreview, "channelType" | "targetType">,
): InviteChannelKind | undefined {
  if (d.channelType === 2 || d.targetType === "voice") return "voice";
  if (d.channelType === 4 || d.targetType === "article") return "article";
  if (d.channelType === 1 || d.targetType === "text") return "text";
  return undefined;
}

function storeInviteMeta(meta: ResolvedInviteMeta) {
  const key = inviteCacheKey(meta.platform, meta.code);
  const existingIdx = keyOrder.indexOf(key);
  if (existingIdx >= 0) keyOrder.splice(existingIdx, 1);
  keyOrder.push(key);
  while (keyOrder.length > INVITE_CACHE_MAX) {
    const oldest = keyOrder.shift();
    if (oldest) setInviteCache(oldest, undefined);
  }
  setInviteCache(key, meta);
}

export function markInviteExpired(platform: Platform, code: string) {
  const trimmed = code.trim();
  if (!INVITE_CODE_RE.test(trimmed)) return;
  const key = inviteCacheKey(platform, trimmed);
  const prev = inviteCache[key];
  storeInviteMeta({
    platform,
    code: trimmed,
    valid: false,
    expired: true,
    itemType: prev?.itemType,
    guildId: prev?.guildId,
    name: prev?.name ?? "",
    icon: prev?.icon ?? null,
    channelId: prev?.channelId,
    channelName: prev?.channelName,
    channelType: prev?.channelType,
    onlineCount: undefined,
    memberCount: undefined,
    inviter: prev?.inviter,
    fetchedAt: nowFn(),
  });
}

export function seedKookInviteCache(d: KookInvitePreview): ResolvedInviteMeta {
  const valid = d.valid && !d.expired;
  if (!valid) {
    markInviteExpired("kook", d.code);
    return getCachedInvite("kook", d.code)!;
  }
  const meta: ResolvedInviteMeta = {
    platform: "kook",
    code: d.code,
    valid: true,
    expired: false,
    guildId: d.guildId || undefined,
    name: d.guildName,
    icon: safeImageUrl(d.guildIcon),
    channelId: d.channelId || undefined,
    channelName: d.channelName || undefined,
    channelType: kookPreviewChannelKind(d),
    onlineCount: d.onlineCount ?? undefined,
    memberCount: d.memberCount ?? undefined,
    inviter: d.inviterName || undefined,
    fetchedAt: nowFn(),
  };
  storeInviteMeta(meta);
  return meta;
}

export function seedOopzInviteCache(d: OopzInvitePreview): ResolvedInviteMeta {
  const valid = d.valid && !d.expired;
  if (!valid) {
    markInviteExpired("oopz", d.code);
    return getCachedInvite("oopz", d.code)!;
  }
  const meta: ResolvedInviteMeta = {
    platform: "oopz",
    code: d.code,
    valid: true,
    expired: false,
    itemType: d.itemType || undefined,
    guildId: d.areaId || undefined,
    name: d.areaName,
    icon: safeImageUrl(d.areaAvatar),
    channelId: d.channelId || undefined,
    channelName: d.channelName || undefined,
    channelType: normalizeOopzChannelKind(d.channelType, d.itemType),
    onlineCount: d.onlineCount ?? undefined,
    memberCount: d.memberCount ?? undefined,
    fetchedAt: nowFn(),
  };
  storeInviteMeta(meta);
  return meta;
}

function acquireSlot(): Promise<void> {
  if (activeCount < INVITE_MAX_CONCURRENCY) {
    activeCount++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitQueue.push(() => {
      activeCount++;
      resolve();
    });
  });
}

function releaseSlot() {
  activeCount = Math.max(0, activeCount - 1);
  const next = waitQueue.shift();
  if (next) next();
}

export function resolveInviteMeta(
  platform: Platform,
  code: string,
  force = false,
): Promise<ResolvedInviteMeta | null> {
  const trimmed = code.trim();
  if (!INVITE_CODE_RE.test(trimmed) || !platformMeId(platform)) {
    return Promise.resolve(null);
  }
  const key = inviteCacheKey(platform, trimmed);
  if (!force) {
    const hit = inviteCache[key];
    if (hit && nowFn() - hit.fetchedAt < INVITE_CACHE_TTL_MS) {
      return Promise.resolve(hit);
    }
  }
  const pending = inflight.get(key);
  if (pending) return pending;

  const gen = platformGen(platform);
  const task: Promise<ResolvedInviteMeta | null> = (async (): Promise<ResolvedInviteMeta | null> => {
    await acquireSlot();
    try {
      if (gen !== platformGen(platform) || !platformMeId(platform)) return null;
      if (platform === "oopz") {
        const d = await api.oopzInviteDetail(trimmed);
        if (gen !== platformGen(platform)) return null;
        return seedOopzInviteCache(d);
      }
      const d = await api.kookInvitePreview(trimmed);
      if (gen !== platformGen(platform)) return null;
      return seedKookInviteCache(d);
    } catch {
      return inviteCache[key] ?? null;
    } finally {
      releaseSlot();
    }
  })().finally(() => {
    if (inflight.get(key) === task) inflight.delete(key);
  });

  inflight.set(key, task);
  return task;
}

function embedDedupeKey(e: Embed): string {
  if (e.t === "kook-invite" || e.t === "oopz-invite") {
    return `${e.t}:${e.code || e.url || ""}`;
  }
  return `${e.t}:${e.url}`;
}

export function mergeEmbedLists(
  existing: Embed[] | undefined,
  incoming: Embed[],
): Embed[] {
  if (!existing?.length) return incoming.slice(0, 6);
  const out = existing.slice();
  for (const item of incoming) {
    const k = embedDedupeKey(item);
    const idx = out.findIndex((x) => embedDedupeKey(x) === k);
    if (idx >= 0) out[idx] = item;
    else if (out.length < 6) out.push(item);
  }
  return out;
}

function metaToEmbed(link: ParsedInviteLink, meta: ResolvedInviteMeta): Embed {
  if (link.platform === "oopz") {
    const isTalkRoom = meta.itemType?.toUpperCase() === "TALKROOM";
    return {
      t: "oopz-invite",
      code: link.code,
      url: isTalkRoom ? `https://oopz.cn/t/${link.code}` : link.url,
      name: meta.name,
      ...(meta.guildId ? { areaId: meta.guildId } : {}),
      ...(!isTalkRoom && meta.channelId ? { channelId: meta.channelId } : {}),
      ...(!isTalkRoom && meta.channelName ? { channelName: meta.channelName } : {}),
      ...(!isTalkRoom && meta.channelType ? { channelType: meta.channelType } : {}),
      avatar: meta.icon,
      ...(meta.onlineCount !== undefined ? { onlineCount: meta.onlineCount } : {}),
      ...(meta.memberCount !== undefined ? { memberCount: meta.memberCount } : {}),
      expired: meta.expired,
    };
  }
  return {
    t: "kook-invite",
    code: link.code,
    url: link.url,
    name: meta.name,
    ...(meta.channelName ? { channelName: meta.channelName } : {}),
    ...(meta.channelType ? { channelType: meta.channelType } : {}),
    icon: meta.icon,
    ...(meta.onlineCount !== undefined ? { onlineCount: meta.onlineCount } : {}),
    ...(meta.memberCount !== undefined ? { memberCount: meta.memberCount } : {}),
    inviter: meta.inviter ?? "",
    expired: meta.expired,
  };
}

export async function hydrateMessageInviteEmbeds(
  channelId: string,
  msg: Message,
  platform: Platform,
): Promise<void> {
  if (!isText(msg.type) || !platformMeId(platform)) return;
  const links = extractInviteLinks(msg.content, platform);
  if (!links.length) return;
  const wantTag = platform === "oopz" ? "oopz-invite" : "kook-invite";
  const missing = links.filter(
    (l) => !msg.embeds?.some((e) => e.t === wantTag && e.code === l.code),
  );
  if (!missing.length) return;
  const gen = platformGen(platform);
  const resolved = await Promise.all(
    missing.map((l) => resolveInviteMeta(platform, l.code)),
  );
  if (gen !== platformGen(platform)) return;
  const built: Embed[] = [];
  for (let i = 0; i < missing.length; i++) {
    const meta = resolved[i];
    if (meta) built.push(metaToEmbed(missing[i]!, meta));
  }
  if (!built.length) return;
  const list = session.messages[channelId];
  if (!list) {
    if (!isDmKey(channelId)) return;
    const dmCode = channelId.slice(3);
    const tracked = dmLatestMsg.get(dmCode);
    if (tracked?.id !== msg.id) return;
    const currentCodes = new Set(
      extractInviteLinks(tracked.content, platform).map((l) => l.code),
    );
    const applicable = built.filter(
      (e) => (e.t === "kook-invite" || e.t === "oopz-invite") && currentCodes.has(e.code),
    );
    if (!applicable.length) return;
    const merged = mergeEmbedLists(tracked.embeds, applicable);
    dmLatestMsg.set(dmCode, { ...tracked, embeds: merged });
    const di = session.dms.findIndex((d) => d.code === dmCode);
    const firstInv = merged.find(
      (e): e is Extract<Embed, { t: "kook-invite" | "oopz-invite" }> =>
        e.t === "kook-invite" || e.t === "oopz-invite",
    );
    if (di >= 0 && session.dms[di]!.latestAt <= tracked.createAt && firstInv?.name) {
      const prefix = firstInv.t === "oopz-invite" ? "[域邀请]" : "[服务器邀请]";
      setSession("dms", di, "preview", `${prefix} ${firstInv.name}`.slice(0, 200));
    }
    return;
  }
  const idx = list.findIndex((x) => x.id === msg.id);
  if (idx < 0) return;
  const cur = list[idx]!;
  const currentCodes = new Set(
    extractInviteLinks(cur.content, platform).map((l) => l.code),
  );
  const applicable = built.filter(
    (e) => (e.t === "kook-invite" || e.t === "oopz-invite") && currentCodes.has(e.code),
  );
  if (!applicable.length) return;
  const merged = mergeEmbedLists(cur.embeds, applicable);
  setSession("messages", channelId, idx, "embeds", merged);
  if (isDmKey(channelId)) {
    const dmCode = channelId.slice(3);
    const isTail =
      (idx === list.length - 1 && !session.history[channelId]?.newer) ||
      dmLatestMsg.get(dmCode)?.id === cur.id;
    if (isTail) {
      if (!cur.id.startsWith("local-")) {
        dmLatestMsg.set(dmCode, { ...cur, embeds: merged });
      }
      const di = session.dms.findIndex((d) => d.code === dmCode);
      const firstInv = merged.find(
        (e): e is Extract<Embed, { t: "kook-invite" | "oopz-invite" }> =>
          e.t === "kook-invite" || e.t === "oopz-invite",
      );
      if (
        di >= 0 &&
        (session.dms[di]!.latestAt === cur.createAt ||
          (idx === list.length - 1 && !session.history[channelId]?.newer)) &&
        firstInv?.name
      ) {
        const prefix = firstInv.t === "oopz-invite" ? "[域邀请]" : "[服务器邀请]";
        setSession("dms", di, "preview", `${prefix} ${firstInv.name}`.slice(0, 200));
      }
    }
  }
}

export function hydrateChannelInviteEmbeds(
  channelId: string,
  msgs: readonly Message[],
  platform: Platform,
): void {
  if (!channelId || !msgs.length || !platformMeId(platform)) return;
  for (const m of msgs) {
    void hydrateMessageInviteEmbeds(channelId, m, platform);
  }
}

export function resetInviteCache(platform?: Platform) {
  if (!platform) {
    keyOrder.length = 0;
    inflight.clear();
    setInviteCache(reconcile({}));
    return;
  }
  const prefix = `${platform}:`;
  for (let i = keyOrder.length - 1; i >= 0; i--) {
    const k = keyOrder[i]!;
    if (k.startsWith(prefix)) {
      keyOrder.splice(i, 1);
      setInviteCache(k, undefined);
    }
  }
  for (const k of [...inflight.keys()]) {
    if (k.startsWith(prefix)) inflight.delete(k);
  }
}
