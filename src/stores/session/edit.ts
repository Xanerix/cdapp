import { createStore, produce, reconcile } from "solid-js/store";
import { api, type Platform, type Raw } from "../../lib/api";
import type { Message } from "../types";
import { isText, parseEmbeds, parseOopzStickers } from "../../lib/content";
import { wrapKookBareUrls } from "../../lib/inviteLink";
import { hydrateMessageInviteEmbeds } from "../inviteCache";
import { channelCapsOf, isUnjoinedKookVoice } from "./access";
import { plainContent, rememberRefs } from "./convert";
import { noteOopzDmRecall } from "./dmRecall";
import { deleted, fetchLogs, held, loading, markQuoteGone } from "./history";
import { dmLatestMsg, dmUnreadIds, guildOf, guildOfAny, isDmKey, platformGen, platformMeId, report, scopedPlatform, session, setSession } from "./state";

function keyContext(channelId: string): { platform: Platform; dmCode?: string; targetId?: string; guildId?: string } {
  if (isDmKey(channelId)) {
    const code = channelId.slice(3);
    const chat = session.dms.find((c) => c.code === code);
    return { platform: chat?.platform ?? "kook", dmCode: code, targetId: chat?.target.id };
  }
  const g = guildOfAny(channelId);
  return { platform: g?.platform ?? "kook", guildId: g?.id };
}

export function locateMsg(channelId: string, id: string): number {
  return session.messages[channelId]?.findIndex((m) => m.id === id) ?? -1;
}

export function patchMsg(channelId: string, id: string, f: (m: Message) => void) {
  const i = locateMsg(channelId, id);
  if (i >= 0) setSession("messages", channelId, i, produce(f));
  for (const m of held.get(channelId) ?? []) if (m.id === id) f(m);
  for (const log of fetchLogs.get(channelId) ?? []) log.push([id, f]);
}

function syncDmPreviewAfterDelete(channelId: string, dmCode: string) {
  const di = session.dms.findIndex((c) => c.code === dmCode);
  const plat = di >= 0 ? (session.dms[di]!.platform ?? "kook") : keyContext(channelId).platform;
  if (plat === "kook") {
    dmLatestMsg.delete(dmCode);
    if (di >= 0) {
      setSession("dms", di, {
        preview: "已删除",
        latestAt: Math.floor(session.dms[di]!.latestAt / 1000) * 1000,
      });
    }
    return;
  }
  const list = session.messages[channelId];
  if (list && !session.history[channelId]?.newer) {
    let nextTail: Message | undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      if (!list[i]!.id.startsWith("local-")) {
        nextTail = list[i];
        break;
      }
    }
    if (nextTail) {
      dmLatestMsg.set(dmCode, { ...nextTail });
      if (di >= 0) {
        setSession("dms", di, {
          preview: plainContent(nextTail.type, nextTail.content, nextTail.attachment, nextTail.item, {
            sticker: nextTail.sticker,
            oopz: true,
            embeds: nextTail.embeds,
          }),
          latestAt: nextTail.createAt,
        });
        setSession("dms", (l) => [...l].sort((a, b) => b.latestAt - a.latestAt));
      }
      if (!nextTail.embeds?.length) {
        void hydrateMessageInviteEmbeds(channelId, nextTail, plat);
      }
      return;
    }
    dmLatestMsg.delete(dmCode);
  }
  if (di >= 0) {
    setSession("dms", di, "preview", "");
  }
}

export function removeMessage(channelId: string, id: string) {
  if (!channelId || !id) return;
  const dmCode = isDmKey(channelId) ? channelId.slice(3) : "";
  const prevList = session.messages[channelId];
  const alreadyGone = Boolean(deleted.get(channelId)?.has(id));
  let prevLastNonLocal: Message | undefined;
  if (dmCode && prevList && !session.history[channelId]?.newer) {
    for (let i = prevList.length - 1; i >= 0; i--) {
      if (!prevList[i]!.id.startsWith("local-")) {
        prevLastNonLocal = prevList[i];
        break;
      }
    }
  }
  const prevTracked = dmCode ? dmLatestMsg.get(dmCode) : undefined;
  const wasListTail = Boolean(prevLastNonLocal && prevLastNonLocal.id === id);
  const wasTracked = Boolean(prevTracked && prevTracked.id === id);
  if (wasTracked) {
    dmLatestMsg.delete(dmCode);
  }
  if (dmCode && !alreadyGone) {
    const trackedUnread = Boolean(dmUnreadIds.get(dmCode)?.delete(id));
    const di = session.dms.findIndex((c) => c.code === dmCode);
    if (di >= 0 && session.dms[di]!.platform === "oopz" && session.dms[di]!.unread > 0) {
      const cur = session.dms[di]!;
      let wasUnread = trackedUnread;
      if (!wasUnread && prevList && !session.history[channelId]?.newer) {
        const me = platformMeId("oopz");
        const hit = prevList.find((m) => m.id === id);
        if (hit && hit.author && hit.author !== me) {
          if (cur.readAt > 0) {
            wasUnread = hit.createAt > cur.readAt;
          } else {
            let peerRank = 0;
            for (let k = prevList.length - 1; k >= 0; k--) {
              const pm = prevList[k]!;
              if (!pm.author || pm.author === me || pm.id.startsWith("local-")) continue;
              peerRank++;
              if (pm.id === id) {
                wasUnread = peerRank <= cur.unread;
                break;
              }
            }
          }
        }
      }
      if (wasUnread) {
        const nextUnread = Math.max(0, cur.unread - 1);
        if (nextUnread === 0) dmUnreadIds.delete(dmCode);
        setSession("dms", di, "unread", nextUnread);
      }
    }
  }
  const gone = deleted.get(channelId) ?? new Set<string>();
  gone.add(id);
  deleted.set(channelId, gone);
  if (session.messages[channelId]) {
    if (locateMsg(channelId, id) >= 0) setSession("messages", channelId, (l) => l.filter((m) => m.id !== id));
    markQuoteGone(channelId, id);
  }
  const h = held.get(channelId);
  if (h) held.set(channelId, h.filter((m) => m.id !== id));
  const buf = loading.get(channelId);
  if (buf) loading.set(channelId, buf.filter((m) => m.id !== id));
  if (dmCode && (wasListTail || wasTracked)) {
    const di = session.dms.findIndex((c) => c.code === dmCode);
    const plat = di >= 0 ? (session.dms[di]!.platform ?? "kook") : keyContext(channelId).platform;
    if (plat === "oopz") {
      const recalledAt = Math.max(
        wasListTail ? (prevLastNonLocal?.createAt ?? 0) : 0,
        wasTracked ? (prevTracked?.createAt ?? 0) : 0,
        di >= 0 && session.dms[di]!.platform === "oopz" ? session.dms[di]!.latestAt : 0,
      );
      noteOopzDmRecall(dmCode, recalledAt);
    }
    syncDmPreviewAfterDelete(channelId, dmCode);
  }
}

export function onUpdated(channelId: string, id: string, body: Raw) {
  if (!channelId || !id) return;
  const at = Number(body.updated_at ?? 0) || Date.now();
  rememberRefs(body.kmarkdown);
  const hasEmbeds = body.embeds !== undefined;
  const nextEmbeds = hasEmbeds ? parseEmbeds(body.embeds) : undefined;
  const hasStickers = body.oopzStickers !== undefined;
  const nextStickers = hasStickers ? parseOopzStickers(body.oopzStickers) : undefined;
  patchMsg(channelId, id, (m) => {
    const nextContent = String(body.content ?? "");
    const changed = nextContent !== m.content;
    m.content = nextContent;
    m.updatedAt = at;
    if (hasEmbeds) m.embeds = nextEmbeds;
    else if (changed && isText(m.type)) m.embeds = undefined;
    if (hasStickers) m.oopzStickers = nextStickers;
  });
  const updated = findMsg(channelId, id);
  if (updated && !nextEmbeds?.length) {
    void hydrateMessageInviteEmbeds(
      channelId,
      updated,
      updated.platform ?? keyContext(channelId).platform,
    );
  }
}

export function applyReaction(channelId: string, msgId: string, emoji: { id: string; name: string }, user: string, add: boolean) {
  if (!channelId || !msgId) return;
  const mine = Boolean(user) && user === platformMeId(keyContext(channelId).platform);
  patchMsg(channelId, msgId, (m) => {
    const list = m.reactions ?? [];
    let r = list.find((x) => x.id === emoji.id);
    if (!r) {
      if (!add) return;
      r = { id: emoji.id, name: emoji.name, count: 0, me: false, users: {} };
      list.push(r);
    }
    if (!user) {
      r.count += add ? 1 : -1;
    } else {
      const known = r.users[user];
      const settled = known !== undefined ? known === add : mine ? r.me === add : false;
      r.users[user] = add;
      if (mine) r.me = add;
      if (!settled) r.count += add ? 1 : -1;
    }
    m.reactions = list.filter((x) => x.count > 0);
  });
}

export function canEdit(channelId: string, m: Message): boolean {
  const ctx = keyContext(channelId);
  const me = platformMeId(ctx.platform);
  if (!me || m.author !== me || !isText(m.type)) return false;
  if (m.oopzAttachments?.length || m.interactImgs?.length) return false;
  if (m.oopzStickers && Object.keys(m.oopzStickers).length) return false;
  const isOopz = m.platform === "oopz" || ctx.platform === "oopz";
  if (isOopz && (m.content.includes("![IMAGE") || m.content.includes("![STICKER]"))) {
    return false;
  }
  return isDmKey(channelId) || (Boolean(guildOf(channelId)) && !isUnjoinedKookVoice(channelId));
}

export function canDelete(channelId: string, m: Message): boolean {
  const me = platformMeId(keyContext(channelId).platform);
  if (!me) return false;
  if (isDmKey(channelId)) return m.author === me;
  if (!guildOf(channelId) || isUnjoinedKookVoice(channelId)) return false;
  if (m.author === me) return true;
  return Boolean(channelCapsOf(channelId)?.canManageMessages);
}

export function canReact(channelId: string): boolean {
  const me = platformMeId(keyContext(channelId).platform);
  if (!me) return false;
  if (isDmKey(channelId)) return true;
  if (isUnjoinedKookVoice(channelId)) return false;
  return Boolean(channelCapsOf(channelId)?.canReact);
}

export const findMsg = (channelId: string, id: string) => session.messages[channelId]?.find((m) => m.id === id);

export async function editMessage(channelId: string, id: string, content: string): Promise<boolean> {
  const ctx = keyContext(channelId);
  const me = platformMeId(ctx.platform);
  const m = findMsg(channelId, id);
  if (m && isDmKey(channelId) && m.author !== me) {
    setSession("error", "私信中不能编辑对方的消息");
    return false;
  }
  if (!m || m.pending || !canEdit(channelId, m) || !content.trim()) return false;
  const effPlatform = m.platform ?? ctx.platform;
  const wireContent = effPlatform === "kook" && isText(m.type) ? wrapKookBareUrls(content) : content;
  if (wireContent === m.content) return true;
  const gen = platformGen(ctx.platform);
  const p = scopedPlatform(effPlatform);
  const old = {
    content: m.content,
    updatedAt: m.updatedAt,
    embeds: m.embeds ? m.embeds.map((e) => ({ ...e })) : undefined,
  };
  patchMsg(channelId, id, (x) => {
    x.content = wireContent;
    x.pending = "editing";
    if (isText(x.type)) x.embeds = undefined;
  });
  try {
    if (isDmKey(channelId)) {
      const dmCtx = p || m.rawTimestamp ? { channelId: ctx.dmCode, targetId: ctx.targetId, rawTimestamp: m.rawTimestamp, platform: p } : undefined;
      await api.updateDmMessage(id, wireContent, dmCtx);
    } else {
      const chCtx = p || m.rawTimestamp ? { guildId: m.guildId ?? ctx.guildId, channelId, rawTimestamp: m.rawTimestamp, platform: p } : undefined;
      await api.updateMessage(id, wireContent, chCtx);
    }
    if (gen !== platformGen(ctx.platform)) return false;
    patchMsg(channelId, id, (x) => {
      x.pending = undefined;
      if (x.updatedAt === old.updatedAt) x.updatedAt = Date.now();
    });
    const updated = findMsg(channelId, id);
    if (updated) {
      if (isDmKey(channelId) && ctx.dmCode && !session.history[channelId]?.newer) {
        const list = session.messages[channelId];
        if (list?.[list.length - 1]?.id === id) {
          dmLatestMsg.set(ctx.dmCode, { ...updated });
          const di = session.dms.findIndex((c) => c.code === ctx.dmCode);
          if (di >= 0) {
            setSession(
              "dms",
              di,
              "preview",
              plainContent(updated.type, updated.content, updated.attachment, updated.item, {
                sticker: updated.sticker,
                oopz: effPlatform === "oopz",
                embeds: updated.embeds,
              }),
            );
          }
        }
      }
      void hydrateMessageInviteEmbeds(channelId, updated, effPlatform);
    }
    return true;
  } catch (e) {
    if (gen !== platformGen(ctx.platform)) return false;
    patchMsg(channelId, id, (x) => {
      x.pending = undefined;
      if (x.updatedAt === old.updatedAt && x.content === wireContent) {
        x.content = old.content;
        x.embeds = old.embeds;
      }
    });
    report(e);
    return false;
  }
}

export async function deleteMessage(channelId: string, id: string): Promise<boolean> {
  const ctx = keyContext(channelId);
  const me = platformMeId(ctx.platform);
  const m = findMsg(channelId, id);
  if (m && isDmKey(channelId) && m.author !== me) {
    setSession("error", "私信中不能删除对方的消息");
    return false;
  }
  if (!m || m.pending || !canDelete(channelId, m)) return false;
  const gen = platformGen(ctx.platform);
  const p = scopedPlatform(m.platform ?? ctx.platform);
  patchMsg(channelId, id, (x) => void (x.pending = "deleting"));
  try {
    if (isDmKey(channelId)) {
      const dmCtx = p || m.rawTimestamp ? { channelId: ctx.dmCode, targetId: ctx.targetId, rawTimestamp: m.rawTimestamp, platform: p } : undefined;
      await api.deleteDmMessage(id, dmCtx);
    } else {
      const chCtx = p || m.rawTimestamp ? { guildId: m.guildId ?? ctx.guildId, channelId, rawTimestamp: m.rawTimestamp, platform: p } : undefined;
      await api.deleteMessage(id, chCtx);
    }
    if (gen !== platformGen(ctx.platform)) return false;
    removeMessage(channelId, id);
    return true;
  } catch (e) {
    if (gen !== platformGen(ctx.platform)) return false;
    patchMsg(channelId, id, (x) => void (x.pending = undefined));
    report(e);
    return false;
  }
}

const [reactState, setReactState] = createStore<Record<string, "pending" | "failed" | undefined>>({});
const failTimers = new Map<string, ReturnType<typeof setTimeout>>();
const rkey = (channelId: string, msgId: string, emoji: string) => `${channelId}/${msgId}/${emoji}`;
export const isReacting = (channelId: string, msgId: string, emoji: string) => reactState[rkey(channelId, msgId, emoji)] === "pending";
export const reactFailed = (channelId: string, msgId: string, emoji: string) => reactState[rkey(channelId, msgId, emoji)] === "failed";

export async function toggleReaction(channelId: string, msgId: string, emoji: { id: string; name: string }, add?: boolean): Promise<boolean> {
  const ctx = keyContext(channelId);
  const me = platformMeId(ctx.platform);
  const m = findMsg(channelId, msgId);
  const key = rkey(channelId, msgId, emoji.id);
  if (!me || !m || m.pending === "deleting" || reactState[key] === "pending" || !canReact(channelId)) return false;
  const want = add ?? !m.reactions?.find((r) => r.id === emoji.id)?.me;
  const gen = platformGen(ctx.platform);
  const p = scopedPlatform(m.platform ?? ctx.platform);
  clearTimeout(failTimers.get(key));
  failTimers.delete(key);
  setReactState(key, "pending");
  applyReaction(channelId, msgId, emoji, me, want);
  try {
    if (isDmKey(channelId)) {
      const dmCtx = p ? { channelId: ctx.dmCode, targetId: ctx.targetId, anchorId: m.author || me, platform: p } : undefined;
      await api.dmReaction(msgId, emoji.id, want, dmCtx);
    } else {
      const chCtx = p ? { guildId: m.guildId ?? ctx.guildId, channelId, anchorId: m.author || me, platform: p } : undefined;
      await api.reaction(msgId, emoji.id, want, chCtx);
    }
    if (gen !== platformGen(ctx.platform)) return false;
    setReactState(key, undefined);
    return true;
  } catch (e) {
    if (gen !== platformGen(ctx.platform)) return false;
    applyReaction(channelId, msgId, emoji, me, !want);
    setReactState(key, "failed");
    failTimers.set(key, setTimeout(() => {
      failTimers.delete(key);
      if (reactState[key] === "failed") setReactState(key, undefined);
    }, 4000));
    report(e);
    return false;
  }
}

export function resetEdit() {
  for (const t of failTimers.values()) clearTimeout(t);
  failTimers.clear();
  setReactState(reconcile({}));
}
