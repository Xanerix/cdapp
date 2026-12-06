import type { ChannelCaps } from "./perms";
import { categoryCapsIn, channelCapsIn, guildCapsOf } from "../stores/session";
import type { Channel, Group } from "../stores/types";

export type KookMenuTarget =
  | { kind: "guild"; guildId: string; name: string }
  | { kind: "category"; guildId: string; group: Group }
  | { kind: "channel"; guildId: string; channel: Channel };

export type OopzMenuTarget =
  | { kind: "guild"; guildId: string; name: string }
  | { kind: "category"; guildId: string; group: Group }
  | { kind: "channel"; guildId: string; channel: Channel };

export function hasKookMenuActions(target: KookMenuTarget): boolean {
  const gc = guildCapsOf(target.guildId, "kook");
  if (target.kind === "guild") {
    return Boolean(gc?.canCreateInvite || gc?.manageInvites || gc?.manageChannels);
  }
  if (target.kind === "category") {
    if (target.group.loose) return false;
    const cc = categoryCapsIn(target.guildId, "kook", target.group);
    return Boolean(
      gc?.manageChannels || cc?.canEdit || cc?.canManagePermissions || cc?.canDelete,
    );
  }
  const cc = channelCapsIn(target.guildId, "kook", target.channel);
  return Boolean(
    cc?.canCreateInvite || cc?.canEdit || cc?.canManagePermissions || cc?.canDelete,
  );
}

export function hasOopzMenuActions(target: OopzMenuTarget): boolean {
  const gc = guildCapsOf(target.guildId, "oopz");
  if (target.kind === "guild") {
    return Boolean(gc?.canCreateInvite || gc?.manageChannels || gc?.manageCategories);
  }
  if (target.kind === "category") {
    if (target.group.loose) return false;
    const cc = categoryCapsIn(target.guildId, "oopz", target.group);
    return Boolean(gc?.manageChannels || cc?.canEdit || cc?.canDelete);
  }
  const cc = channelCapsIn(target.guildId, "oopz", target.channel);
  const canInvite = Boolean(cc?.canCreateInvite);
  const canEdit = Boolean(cc?.canEdit);
  const canCopy = Boolean(cc?.canEdit && !target.channel.home && !target.channel.temp);
  const canDelete = Boolean(cc?.canDelete && !target.channel.home);
  return canInvite || canEdit || canCopy || canDelete;
}

export function canChannelHoverInvite(
  c: Pick<Channel, "type" | "article">,
  noView: boolean,
  caps: Pick<ChannelCaps, "canCreateInvite"> | null | undefined,
): boolean {
  return (
    (c.type === "text" || c.type === "voice" || Boolean(c.article)) &&
    !noView &&
    Boolean(caps?.canCreateInvite)
  );
}
