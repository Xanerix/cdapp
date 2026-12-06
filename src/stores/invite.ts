import { api, MsgType, type Platform } from "../lib/api";
import { parseInviteLink } from "../lib/inviteLink";
import { hydrateMessageInviteEmbeds } from "./inviteCache";
import {
  closeInviteManageModal,
  closeInviteModal,
  closeInviteModals,
  closeInvitePreviewModal,
  hasInviteOverlayOpen,
  inviteStore,
  openInviteManageModal,
  openInviteModal,
  openInvitePreviewModal,
  resetInviteModals,
  type InviteCreateSpec,
  type InviteManageSpec,
  type InvitePreviewSpec,
} from "./inviteState";
import { enterVoice } from "./session/access";
import { stamp } from "./session/convert";
import { noteDmMessage, upsertDms } from "./session/dm";
import { append, loading } from "./session/history";
import { loadGuilds, loadOopzGuilds, selectChannel, selectGuild } from "./session/nav";
import {
  channelById,
  dmKey,
  dmUserKey,
  guildById,
  isChatChannel,
  platformGen,
  platformMeId,
  platformMeUser,
  session,
} from "./session/state";
import type { Message } from "./types";

export {
  closeInviteManageModal,
  closeInviteModal,
  closeInviteModals,
  closeInvitePreviewModal,
  hasInviteOverlayOpen,
  inviteStore,
  openInviteManageModal,
  openInviteModal,
  openInvitePreviewModal,
  resetInviteModals,
  type InviteCreateSpec,
  type InviteManageSpec,
  type InvitePreviewSpec,
};

export function tryOpenInviteLink(rawUrl: string): boolean {
  const parsed = parseInviteLink(rawUrl);
  if (!parsed) return false;
  if (!platformMeId(parsed.platform)) return false;
  openInvitePreviewModal(parsed);
  return true;
}

export async function sendOopzDirectInvite(
  areaId: string,
  userId: string,
  channelId?: string,
  cachedUrl?: string,
): Promise<string> {
  const gen = platformGen("oopz");
  const url = cachedUrl || (await api.oopzInviteGenerate(areaId, channelId)).url;
  const ukey = dmUserKey(userId, "oopz");
  let chatCode = session.dmByUser[ukey] ?? "";
  if (!chatCode) {
    const dm = await api.openDm(userId, "oopz");
    if (gen === platformGen("oopz")) {
      upsertDms([{ ...dm, platform: "oopz" }]);
    }
    chatCode = dm.code;
  }
  const sent = await api.sendDirect(userId, MsgType.TEXT, url, undefined, {
    chatCode: chatCode || undefined,
    platform: "oopz",
  });
  if (gen === platformGen("oopz")) {
    const finalCode = sent?.code || chatCode;
    const me = platformMeUser("oopz");
    if (finalCode && me) {
      const ts = sent?.createAt || Date.now();
      const msg: Message = {
        id: sent?.id || `local-inv-${ts}`,
        author: me.id,
        name: me.name,
        avatar: me.avatar,
        createAt: ts,
        ...stamp(ts),
        type: MsgType.TEXT,
        content: url,
        platform: "oopz",
        ...(sent?.rawTimestamp ? { rawTimestamp: sent.rawTimestamp } : {}),
      };
      const key = dmKey(finalCode);
      if (session.messages[key] || loading.has(key)) {
        append(key, msg);
      }
      noteDmMessage(finalCode, msg);
      void hydrateMessageInviteEmbeds(key, msg, "oopz");
    }
  }
  return url;
}

export async function navigateToInvitedTarget(opts: {
  platform: Platform;
  guildId: string;
  channelId?: string;
  isVoice?: boolean;
  joinVoiceAfterSelect?: boolean;
  refreshGuildsFirst?: boolean;
}): Promise<void> {
  const { platform, guildId, channelId, isVoice, joinVoiceAfterSelect, refreshGuildsFirst } = opts;
  if (!guildId) return;
  if (refreshGuildsFirst || !guildById(guildId)) {
    if (platform === "oopz") await loadOopzGuilds();
    else await loadGuilds();
  }
  if (!guildById(guildId)) return;
  await selectGuild(guildId);
  if (!channelId) return;
  if (isVoice) {
    if (joinVoiceAfterSelect) {
      await enterVoice(channelId, null, platform);
    }
    return;
  }
  const hit = channelById(channelId);
  const guild = hit ? guildById(hit.guildId) : undefined;
  if (hit && hit.guildId === guildId && guild && isChatChannel(guild, hit.channel)) {
    await selectChannel(channelId);
  }
}
