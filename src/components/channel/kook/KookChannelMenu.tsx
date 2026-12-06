import { Show, createMemo } from "solid-js";
import Folder from "lucide-solid/icons/folder";
import Link2 from "lucide-solid/icons/link-2";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import Shield from "lucide-solid/icons/shield";
import Trash from "lucide-solid/icons/trash";
import UserPlus from "lucide-solid/icons/user-plus";
import type { Channel, Group } from "../../../stores/types";
import { hasKookMenuActions, type KookMenuTarget } from "../../../lib/channelMenuGates";
import { categoryCapsIn, channelCapsIn, guildCapsOf } from "../../../stores/session";
import ContextMenu, { focusRestoreTarget } from "../../common/ContextMenu";

export { hasKookMenuActions, type KookMenuTarget };

export type KookMenuAction =
  | { kind: "invite_guild"; guildId: string; name: string }
  | { kind: "manage_invites"; guildId: string; name: string }
  | { kind: "invite_channel"; guildId: string; channel: Channel }
  | { kind: "create_channel"; guildId: string; parentId: string | null }
  | { kind: "create_category"; guildId: string }
  | { kind: "edit_category"; guildId: string; group: Group }
  | { kind: "perm_category"; guildId: string; group: Group }
  | { kind: "delete_category"; guildId: string; group: Group }
  | { kind: "edit_channel"; guildId: string; channel: Channel }
  | { kind: "perm_channel"; guildId: string; channel: Channel }
  | { kind: "delete_channel"; guildId: string; channel: Channel };

export default function KookChannelMenu(p: {
  x: number;
  y: number;
  target: KookMenuTarget;
  restoreEl?: HTMLElement | null;
  onAction: (action: KookMenuAction) => void;
  onClose: () => void;
}) {
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const gc = createMemo(() => guildCapsOf(p.target.guildId));
  const catCaps = createMemo(() =>
    p.target.kind === "category"
      ? categoryCapsIn(p.target.guildId, "kook", p.target.group)
      : null,
  );
  const chCaps = createMemo(() =>
    p.target.kind === "channel"
      ? channelCapsIn(p.target.guildId, "kook", p.target.channel)
      : null,
  );

  const label = () =>
    p.target.kind === "guild"
      ? p.target.name || "服务器操作"
      : p.target.kind === "category"
        ? p.target.group.name || "分组操作"
        : p.target.channel.name || "频道操作";

  const fire = (action: KookMenuAction) => {
    const restoreEl = p.restoreEl;
    const onAction = p.onAction;
    p.onClose();
    focusRestoreTarget(restoreEl, back);
    onAction(action);
  };

  return (
    <ContextMenu
      x={p.x}
      y={p.y}
      label={label()}
      class="channel-context-menu"
      menuKind={`kook-${p.target.kind}`}
      repositionKey={`${p.target.kind}:${p.target.guildId}`}
      restoreEl={p.restoreEl}
      onClose={p.onClose}
    >
      <Show when={p.target.kind === "guild" ? p.target : undefined} keyed>
        {(t) => (
          <>
            <Show when={gc()?.canCreateInvite}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="invite-guild"
                onClick={() => fire({ kind: "invite_guild", guildId: t.guildId, name: t.name })}
              >
                <UserPlus size={15} stroke-width={2} />
                <span class="audio-name">邀请其他人</span>
              </button>
            </Show>
            <Show when={gc()?.manageInvites}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="manage-invites"
                onClick={() =>
                  fire({ kind: "manage_invites", guildId: t.guildId, name: t.name })
                }
              >
                <Link2 size={15} stroke-width={2} />
                <span class="audio-name">邀请管理</span>
              </button>
            </Show>
            <Show when={(gc()?.canCreateInvite || gc()?.manageInvites) && gc()?.manageChannels}>
              <div class="menu-sep" role="separator" />
            </Show>
            <Show when={gc()?.manageChannels}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="create-channel"
                onClick={() =>
                  fire({ kind: "create_channel", guildId: t.guildId, parentId: null })
                }
              >
                <Plus size={15} stroke-width={2} />
                <span class="audio-name">创建频道</span>
              </button>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="create-category"
                onClick={() => fire({ kind: "create_category", guildId: t.guildId })}
              >
                <Folder size={15} stroke-width={2} />
                <span class="audio-name">创建分组</span>
              </button>
            </Show>
          </>
        )}
      </Show>

      <Show when={p.target.kind === "category" ? p.target : undefined} keyed>
        {(t) => (
          <>
            <Show when={gc()?.manageChannels}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="create-channel"
                onClick={() =>
                  fire({ kind: "create_channel", guildId: t.guildId, parentId: t.group.id })
                }
              >
                <Plus size={15} stroke-width={2} />
                <span class="audio-name">创建频道</span>
              </button>
            </Show>
            <Show when={catCaps()?.canEdit}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="edit-category"
                onClick={() => fire({ kind: "edit_category", guildId: t.guildId, group: t.group })}
              >
                <Pencil size={15} stroke-width={2} />
                <span class="audio-name">编辑分组</span>
              </button>
            </Show>
            <Show when={catCaps()?.canManagePermissions}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="perm-category"
                onClick={() => fire({ kind: "perm_category", guildId: t.guildId, group: t.group })}
              >
                <Shield size={15} stroke-width={2} />
                <span class="audio-name">分组权限</span>
              </button>
            </Show>
            <Show when={catCaps()?.canDelete}>
              <Show when={gc()?.manageChannels || catCaps()?.canEdit || catCaps()?.canManagePermissions}>
                <div class="menu-sep" role="separator" />
              </Show>
              <button
                type="button"
                class="audio-item danger"
                role="menuitem"
                data-menu-action="delete-category"
                onClick={() =>
                  fire({ kind: "delete_category", guildId: t.guildId, group: t.group })
                }
              >
                <Trash size={15} stroke-width={2} />
                <span class="audio-name">删除分组</span>
              </button>
            </Show>
          </>
        )}
      </Show>

      <Show when={p.target.kind === "channel" ? p.target : undefined} keyed>
        {(t) => (
          <>
            <Show when={chCaps()?.canCreateInvite}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="invite-channel"
                onClick={() =>
                  fire({ kind: "invite_channel", guildId: t.guildId, channel: t.channel })
                }
              >
                <UserPlus size={15} stroke-width={2} />
                <span class="audio-name">邀请其他人</span>
              </button>
            </Show>
            <Show when={chCaps()?.canEdit}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="edit-channel"
                onClick={() =>
                  fire({ kind: "edit_channel", guildId: t.guildId, channel: t.channel })
                }
              >
                <Pencil size={15} stroke-width={2} />
                <span class="audio-name">编辑频道</span>
              </button>
            </Show>
            <Show when={chCaps()?.canManagePermissions}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="perm-channel"
                onClick={() =>
                  fire({ kind: "perm_channel", guildId: t.guildId, channel: t.channel })
                }
              >
                <Shield size={15} stroke-width={2} />
                <span class="audio-name">频道权限</span>
              </button>
            </Show>
            <Show when={chCaps()?.canDelete}>
              <Show when={chCaps()?.canEdit || chCaps()?.canManagePermissions}>
                <div class="menu-sep" role="separator" />
              </Show>
              <button
                type="button"
                class="audio-item danger"
                role="menuitem"
                data-menu-action="delete-channel"
                onClick={() =>
                  fire({ kind: "delete_channel", guildId: t.guildId, channel: t.channel })
                }
              >
                <Trash size={15} stroke-width={2} />
                <span class="audio-name">删除频道</span>
              </button>
            </Show>
          </>
        )}
      </Show>
    </ContextMenu>
  );
}
