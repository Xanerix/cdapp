import type { DmChatDto, Platform } from "../../lib/api";

export const dmRecalledAt = new Map<string, number>();

export function noteOopzDmRecall(code: string, recalledAt: number) {
  if (code && recalledAt > 0) {
    dmRecalledAt.set(code, Math.max(dmRecalledAt.get(code) ?? 0, recalledAt));
  }
}

export function clearOopzDmRecallIfNewer(code: string, at: number, inclusive = false) {
  const recalledAt = dmRecalledAt.get(code);
  if (recalledAt !== undefined && (inclusive ? at >= recalledAt : at > recalledAt)) {
    dmRecalledAt.delete(code);
  }
}

export function clearOopzDmRecalls(platform?: Platform) {
  if (!platform || platform === "oopz") dmRecalledAt.clear();
}

export function mergeUpsertDmItem(old: DmChatDto | undefined, item: DmChatDto, platform: Platform): DmChatDto {
  if (platform === "oopz") {
    const recalledAt = dmRecalledAt.get(item.code);
    if (recalledAt !== undefined) {
      if (item.latestAt > recalledAt) {
        dmRecalledAt.delete(item.code);
      } else if (old) {
        const unread =
          old.latestAt > item.latestAt
            ? old.unread
            : old.readAt > item.readAt && old.unread === 0
              ? 0
              : Math.min(old.unread, item.unread);
        return {
          ...item,
          preview: old.preview,
          latestAt: old.latestAt,
          unread,
          readAt: Math.max(old.readAt, item.readAt),
        };
      } else {
        return { ...item, preview: "" };
      }
    }
  }
  if (old && old.latestAt > item.latestAt) {
    return {
      ...item,
      preview: old.preview,
      latestAt: old.latestAt,
      unread: old.unread,
      readAt: Math.max(old.readAt, item.readAt),
    };
  }
  if (old && old.readAt > item.readAt && old.unread === 0 && item.latestAt <= old.readAt) {
    return { ...item, unread: 0, readAt: old.readAt };
  }
  return item;
}
