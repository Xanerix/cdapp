import { listen, type UnlistenFn } from "../../lib/api/events";
import { api, MsgType, type Platform, type Raw } from "../../lib/api";
import { emitClientLog, logUiAnomaly, type LogLevel } from "../../lib/diag";
import { parseStandaloneInviteText } from "../../lib/inviteLink";
import { hydrateMessageInviteEmbeds } from "../inviteCache";
import type { Message } from "../types";
import { voiceNetworkBack, voicePlatform } from "../voice";
import { ui, currentChannelId } from "../ui";
import { isUnjoinedKookVoice, loadAccess } from "./access";
import { expire, expireOopz } from "./auth";
import { applyMessageExtras, parse, parseMsgType, plainContent, remember, stamp, toQuote, toUser } from "./convert";
import { dmPlatform, loadDms, onPrivate, refreshDm } from "./dm";
import { dropSelfFromVoice, liveOf, onLiveStatus, onNotification, onSystem, onVoicePresence } from "./gatewayEvents";
import { append, refreshLatest } from "./history";
import { dropSubscription, ensureMembers } from "./members";
import { activate, activated, reloadChannels, visited } from "./nav";
import { channelPlatform, dualLoggedIn, guildOf, guildOfAny, guildPlatform, isDmKey, platformMeId, report, scopedPlatform, session, setSession, st, type GatewayInfo, type GatewayPhase } from "./state";
import { noteUnread, syncUnread } from "./unread";

export { dropSelfFromVoice, liveOf, onLiveStatus, onNotification, onSystem, onVoicePresence };

let unlisten: UnlistenFn[] = [];
let listenerGen = 0;
let listenersReady = false;
let listenerInit: Promise<void> | null = null;

export function stopListeners() {
  listenerGen++;
  listenerInit = null;
  listenersReady = false;
  unlisten.forEach((f) => f());
  unlisten = [];
  activated.clear();
  visited.clear();
}

const syncGen: Record<Platform, number> = { kook: 0, oopz: 0 };
const syncPending: Record<Platform, boolean> = { kook: false, oopz: false };

const GATEWAY_ORDER: Record<GatewayPhase, number> = {
  reconnecting: 4,
  syncing: 3,
  online: 2,
  connecting: 1,
  offline: 0,
};

export function syncAggregatedGateway(prefer?: Platform) {
  const active: Platform[] = [];
  for (const p of ["kook", "oopz"] as const) {
    if (platformMeId(p) || session.gateways[p].status !== "offline") active.push(p);
  }
  if (!active.length) {
    setSession({ gateway: "offline", gatewayInfo: null });
    return;
  }
  let best: Platform = active[0];
  for (const p of active) {
    const diff = GATEWAY_ORDER[session.gateways[p].status] - GATEWAY_ORDER[session.gateways[best].status];
    if (diff > 0 || (diff === 0 && p === prefer)) best = p;
  }
  const picked = session.gateways[best];
  setSession({ gateway: picked.status, gatewayInfo: picked.status === "reconnecting" ? picked.info : null });
}

function setGatewayState(platform: Platform, status: GatewayPhase, info: GatewayInfo) {
  setSession("gateways", platform, { status, info });
  syncAggregatedGateway(platform);
}

export function resetPlatformGateway(platform: Platform) {
  syncGen[platform]++;
  syncPending[platform] = false;
  if (platform === "kook") activated.clear();
  for (const id of visited) if (guildPlatform(id) === platform) visited.delete(id);
  setSession("gateways", platform, { status: "offline", info: null });
  syncAggregatedGateway();
}

export async function resync(quiet = false, platform?: Platform) {
  const targets: Platform[] = platform
    ? [platform]
    : dualLoggedIn()
      ? ["kook", "oopz"]
      : [session.oopz && !session.me ? "oopz" : "kook"];
  const matches = (p: Platform) => targets.includes(p);
  const my: Partial<Record<Platform, number>> = {};
  const gens = { kook: st.account, oopz: st.oopzAccount };
  for (const p of targets) {
    my[p] = ++syncGen[p];
    syncPending[p] = true;
    if (p === "kook") activated.clear();
    setGatewayState(p, "syncing", null);
  }
  const same = () =>
    targets.every((p) => my[p] === syncGen[p] && (p === "oopz" ? gens.oopz === st.oopzAccount : gens.kook === st.account));
  const started = performance.now();
  const activations = matches("kook")
    ? Promise.all([...visited].filter((id) => guildPlatform(id) === "kook").map((id) => activate(id)))
    : Promise.resolve([] as boolean[]);
  const accesses = Promise.all([...visited].filter((id) => matches(guildPlatform(id))).map((id) => loadAccess(id, true)));
  for (const g of session.guilds) if (g.loaded && matches(g.platform ?? "kook")) void reloadChannels(g.id);
  if (matches("kook")) dropSubscription();
  if (ui.showMembers && ui.target.kind === "channel" && matches(guildPlatform(ui.target.guildId))) void ensureMembers(true);
  const cur = currentChannelId();
  const dmCodes = Object.keys(session.messages).filter(isDmKey).map((k) => k.slice(3)).filter((code) => matches(dmPlatform(code)));
  const ids = Object.keys(session.messages)
    .filter((k) => !isDmKey(k) && matches(channelPlatform(k)) && !isUnjoinedKookVoice(k))
    .sort((a, b) => Number(b === cur) - Number(a === cur));
  const failures = { channels: 0, conversations: 0, messages: 0, activate: 0, access: 0, unread: 0 };
  for (const id of ids) {
    if (!same()) return;
    if (!(await refreshLatest(id))) failures.channels++;
  }
  if (session.dmList.loaded && !(await loadDms(false, targets.length === 1 ? targets[0] : undefined))) failures.conversations++;
  for (const code of dmCodes) {
    if (!same()) return;
    if (!(await refreshDm(code))) failures.messages++;
  }
  failures.activate = (await activations).filter((ok) => !ok).length;
  failures.access = (await accesses).filter((ok) => !ok).length;
  if (!same()) return;
  failures.unread = (await Promise.all(targets.map((p) => syncUnread(p)))).filter((ok) => !ok).length;
  if (!same()) return;
  for (const p of targets) syncPending[p] = false;
  const failed = Object.entries(failures).filter(([, count]) => count > 0).map(([step, count]) => `${step}=${count}`).join(" ");
  const elapsed = Math.round(performance.now() - started);
  if (failed || elapsed >= 5_000 || !quiet) {
    diag(`${targets.join("/")} 网关数据补偿耗时 ${elapsed}ms，${failed ? `失败项 ${failed}` : "已同步"}`, failed ? "warn" : "info");
  }
  for (const p of targets) setGatewayState(p, "online", null);
  setSession("recovery", quiet && !failed ? null : failed ? "partial" : "rebuilt");
}

export function reconnectNow() {
  const targets = (["kook", "oopz"] as const).filter((p) => session.gateways[p].status === "reconnecting");
  if (targets.length) {
    for (const p of targets) api.gatewayReconnect(scopedPlatform(p)).catch(report);
    return;
  }
  if (session.gateway === "reconnecting") api.gatewayReconnect().catch(report);
}

export function networkBack() {
  reconnectNow();
  voiceNetworkBack();
}

export type GatewayStatus =
  | { state: "ready"; platform?: Platform; kind: "new" | "resumed" | "rebuilt" }
  | { state: "disconnected"; platform?: Platform; reason: string; retry_in_ms: number };

export type SessionExpiredPayload = string | { platform?: Platform; message: string };

export const diag = (message: string, level: LogLevel = "info") => emitClientLog(level, message);

export function onGatewayStatus(st: GatewayStatus) {
  if (st.platform && (session.me || session.oopz) && !platformMeId(st.platform)) return;
  const platform: Platform = st.platform ?? (!session.me && session.oopz ? "oopz" : "kook");
  if (st.state === "disconnected") {
    syncGen[platform]++;
    setGatewayState(platform, "reconnecting", { reason: st.reason, retryAt: Date.now() + st.retry_in_ms });
    setSession("recovery", null);
    return;
  }
  if (st.kind !== "new" && (!st.platform || st.platform === voicePlatform())) voiceNetworkBack();
  if (st.kind === "resumed" && !syncPending[platform]) {
    setGatewayState(platform, "online", null);
    setSession("recovery", "resumed");
    return;
  }
  setGatewayState(platform, "syncing", null);
  void resync(st.kind === "new", platform);
}

function handleSessionExpired(payload: SessionExpiredPayload) {
  const kookGen = st.account;
  const oopzGen = st.oopzAccount;
  const hasKook = Boolean(session.me);
  const hasOopz = Boolean(session.oopz);
  if (!hasKook && !hasOopz) return;
  if (typeof payload === "object" && payload !== null) {
    const msg = payload.message ?? "";
    if (payload.platform === "oopz") {
      if (hasOopz) expireOopz(msg, oopzGen);
      return;
    }
    if (payload.platform === "kook") {
      if (hasKook) expire(msg, kookGen);
      return;
    }
    if (hasKook && !hasOopz) expire(msg, kookGen);
    else if (!hasKook && hasOopz) expireOopz(msg, oopzGen);
    else logUiAnomaly("expired-no-platform", "双平台在线时收到缺少平台标识的会话失效通知");
    return;
  }
  if (hasKook && !hasOopz) expire(payload, kookGen);
  else if (!hasKook && hasOopz) expireOopz(payload, oopzGen);
  else logUiAnomaly("expired-no-platform", "双平台在线时收到缺少平台标识的会话失效通知");
}

async function ensureListeners() {
  if (listenersReady && unlisten.length) return;
  if (listenerInit) return listenerInit;
  const my = ++listenerGen;
  const task = Promise.all([
    listen<GatewayStatus>("gateway://status", ({ payload }) => onGatewayStatus(payload)),
    listen<SessionExpiredPayload>("session://expired", ({ payload }) => handleSessionExpired(payload)),
    listen<Raw>("gateway://event", ({ payload }) => onEvent(payload)),
  ]).then((fns) => {
    if (my !== listenerGen) {
      fns.forEach((f) => f());
      return;
    }
    unlisten.forEach((f) => f());
    unlisten = fns;
    listenersReady = true;
  }).finally(() => {
    if (listenerInit === task) listenerInit = null;
  });
  listenerInit = task;
  return task;
}

export async function startGateway(gen: number, platform: Platform = "kook") {
  if (platform === "kook") {
    activated.clear();
    for (const id of visited) if (guildPlatform(id) === "kook") visited.delete(id);
  }
  setGatewayState(platform, "connecting", null);
  await ensureListeners();
  const stillMine = platform === "oopz" ? gen === st.oopzAccount : gen === st.account;
  if (!stillMine || !listenersReady || !unlisten.length) return;
  await api.gatewayStart(platform === "oopz" || dualLoggedIn() ? platform : undefined);
}

export const seenMsgs = new Set<string>();
export const SEEN_LIMIT = 2000;
export function firstSeen(id: string): boolean {
  if (!id || seenMsgs.has(id)) return false;
  seenMsgs.add(id);
  if (seenMsgs.size > SEEN_LIMIT) seenMsgs.delete(seenMsgs.values().next().value!);
  return true;
}

export function onEvent(d: Raw) {
  const hint: Platform | undefined = d.platform === "oopz" ? "oopz" : d.platform === "kook" ? "kook" : undefined;
  if (d.type === "SYS_MSG") return onSystem(parse(d.content), String(d.toUserId ?? d.target_id ?? ""), hint);
  if (d.channelType === "PERSON" || d.type === "PRIVATE_MSG") return onPrivate(d);
  if (d.channelType === "GROUP" || d.type === "CHANNEL_MSG" || d.channel_type === "GROUP") {
    const rawMsgId = String(d.msgId ?? "");
    if (!rawMsgId) {
      logUiAnomaly("gw-group-no-msgid", "网关群消息缺少 msgId");
      return;
    }
    if (!firstSeen(rawMsgId)) return;
    const rawChannel = d.toUserId ?? d.target_id;
    if (rawChannel === undefined || rawChannel === null || String(rawChannel) === "") {
      logUiAnomaly("gw-group-no-channel", "网关群消息缺少频道标识");
      return;
    }
    const content = parse(d.content);
    const extra: Raw = parse(d.extra ?? content?.extra) ?? {};
    const channelId = String(rawChannel);
    const platform = hint ?? channelPlatform(channelId);
    const author = toUser(extra.author ?? { id: d.fromUserId });
    remember(author);
    const createAt = Number(d.msgTimestamp ?? Date.now());
    const guildId = String(extra.guild_id ?? "") || guildOf(channelId)?.id || guildOfAny(channelId)?.id || "";
    const rawTimestamp = extra.raw_timestamp ? String(extra.raw_timestamp) : undefined;
    const msg: Message = {
      id: String(d.msgId), author: author.id, createAt, ...stamp(createAt),
      type: parseMsgType(extra.type, content?.type, MsgType.TEXT),
      content: String(content?.content ?? (typeof d.content === "string" ? d.content : "")),
      quote: toQuote(extra.quote, platform),
      name: author.name, avatar: author.avatar, system: Boolean(extra.author?.is_sys) || undefined,
      ...(platform === "oopz" ? { platform } : {}),
      ...(guildId && platform === "oopz" ? { guildId } : {}),
      ...(rawTimestamp ? { rawTimestamp } : {}),
    };
    applyMessageExtras(msg, extra);
    if (platform === "kook") {
      const hasInviteEmbed = Boolean(
        msg.embeds?.some((e) => e.t === "kook-invite" || e.t === "oopz-invite"),
      );
      if (hasInviteEmbed || parseStandaloneInviteText(msg.content)) {
        const pText = plainContent(msg.type, msg.content, msg.attachment, msg.item, {
          sticker: msg.sticker,
          oopz: false,
          embeds: msg.embeds,
        });
        setPreview(channelId, msg.name ? `${msg.name}：${pText}` : pText);
      } else if (typeof extra.last_msg_content === "string") {
        setPreview(channelId, extra.last_msg_content);
      }
    }
    append(channelId, msg);
    void hydrateMessageInviteEmbeds(channelId, msg, platform);
    if (author.id === platformMeId(platform)) return;
    noteUnread(channelId, guildId, createAt, 0);
    return;
  }
  const tag = `${String(d.type ?? "")}:${String(d.channelType ?? d.channel_type ?? "")}`;
  logUiAnomaly(`gw-unknown-event:${tag}`, `未识别的网关消息帧 type=${String(d.type ?? "")} channelType=${String(d.channelType ?? d.channel_type ?? "")}`);
}

export function setPreview(channelId: string, text: string) {
  for (const [gi, g] of session.guilds.entries()) {
    for (const [i, grp] of g.groups.entries()) {
      const j = grp.channels.findIndex((c) => c.id === channelId);
      if (j >= 0) return void setSession("guilds", gi, "groups", i, "channels", j, "preview", text || undefined);
    }
  }
}

export function resetGateway() {
  syncGen.kook++;
  syncGen.oopz++;
  syncPending.kook = false;
  syncPending.oopz = false;
  seenMsgs.clear();
}
