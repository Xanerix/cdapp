import { api, type Platform } from "../../src/lib/api";
import { safeImageUrl } from "../../src/lib/card";
import {
  channelById, dmOf, guildById, guildPlatform, loadDms, loadGuilds, loadOopzGuilds,
  networkBack, plainContent, platformMeId, platformMeUser, report, resync,
  scopedPlatform, selectGuild, session,
} from "../../src/stores/session";
import { startGateway } from "../../src/stores/session/gateway";
import { platformGen } from "../../src/stores/session/state";
import type { Message } from "../../src/stores/types";
import { currentKey, ui } from "../../src/stores/ui";

export const platforms = ["kook", "oopz"] as const;
export const statusText = {
  offline: "离线", connecting: "连接中", reconnecting: "重连中", online: "在线", syncing: "同步中",
};
export const connected = () => platforms.filter(p => !!platformMeId(p));
export const ready = () => session.phase === "ready";
export const channelGuild = () => guildById(ui.view);
export const activePlatform = (): Platform => {
  const t = ui.target;
  if (t.kind === "channel") return guildPlatform(t.guildId);
  if (t.kind === "dm") return dmOf(t.chatId)?.platform ?? "kook";
  return channelGuild()?.platform ?? "kook";
};

export function chatIdentity() {
  const t = ui.target;
  if (t.kind === "none" || !ready()) return "";
  if (t.kind === "channel" && channelById(t.channelId)?.guildId !== t.guildId) return "";
  if (t.kind === "dm" && !dmOf(t.chatId)) return "";
  const p = activePlatform();
  const id = platformMeId(p);
  return id ? JSON.stringify([p, id, currentKey()]) : "";
}

export function displayText(msg: Message) {
  if (msg.content.length > 2000 && (msg.type === 1 || msg.type === 9)) return msg.content;
  return plainContent(msg.type, msg.content, msg.attachment, msg.item, {
    sticker: msg.sticker, oopz: msg.platform === "oopz", embeds: msg.embeds,
  }) || msg.content || "[消息]";
}

export function photos(msg: Message) {
  const images = (msg.oopzAttachments ?? [])
    .filter(a => a.attachmentType.toLowerCase().includes("image"))
    .map(a => a.url ?? a.previewImage);
  if (msg.type === 2 || msg.sticker) images.push(msg.attachment?.url ?? msg.content);
  return [...new Set(images.map(safeImageUrl).filter((url): url is string => !!url))];
}

export function author(msg: Message, platform: Platform) {
  const user = msg.author === platformMeId(platform) ? platformMeUser(platform) : session.users[msg.author];
  return {
    name: msg.name || user?.name || (msg.system ? "系统消息" : msg.author || "未知用户"),
    avatar: msg.avatar || user?.avatar,
  };
}

export function clockTime(ts: number) {
  if (!ts || !Number.isFinite(ts)) return "";
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : (d.getMonth() + 1) + "/" + d.getDate();
}

export async function refreshList() {
  const selected = ui.view;
  const calls = [];
  if (session.me) calls.push(loadGuilds());
  if (session.oopz) calls.push(loadOopzGuilds());
  await Promise.all(calls);
  if (ready() && ui.view === selected && ui.target.kind === "none") {
    const first = guildById(selected) ?? session.guilds[0];
    if (first) await selectGuild(first.id);
  }
}

export async function recover(p: Platform) {
  if (!ready() || !platformMeId(p)) return;
  const phase = session.gateways[p].status;
  try {
    if (phase === "reconnecting") await api.gatewayReconnect(scopedPlatform(p));
    else if (phase === "offline" || phase === "connecting") await startGateway(platformGen(p), p);
    else await resync(true, p);
  } catch (e) {
    report(e);
  }
}

export function watchConnection() {
  let hiddenAt = 0;
  let lastSync = 0;
  const resume = () => {
    if (!ready() || document.hidden) return;
    networkBack();
    if (Date.now() - lastSync < 10_000) return;
    lastSync = Date.now();
    for (const p of connected()) {
      const state = session.gateways[p].status;
      if (state === "online" || state === "offline") void recover(p);
    }
    if (session.dmList.failed) void loadDms();
  };
  const visibility = () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > 10_000) resume();
  };
  window.addEventListener("online", resume);
  document.addEventListener("visibilitychange", visibility);
  return () => {
    window.removeEventListener("online", resume);
    document.removeEventListener("visibilitychange", visibility);
  };
}
