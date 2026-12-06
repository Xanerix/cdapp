import { Show, createMemo } from "solid-js";
import Copy from "lucide-solid/icons/copy";
import Folder from "lucide-solid/icons/folder";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import Settings from "lucide-solid/icons/settings";
import Trash from "lucide-solid/icons/trash";
import UserPlus from "lucide-solid/icons/user-plus";
import type { Channel, Group } from "../../../stores/types";
import { hasOopzMenuActions, type OopzMenuTarget } from "../../../lib/channelMenuGates";
import { categoryCapsIn, channelCapsIn, guildCapsOf } from "../../../stores/session";
import ContextMenu, { focusRestoreTarget } from "../../common/ContextMenu";

export { hasOopzMenuActions, type OopzMenuTarget };

export type OopzMenuAction =
  | { kind: "invite_guild"; guildId: string; name: string }
  | { kind: "invite_channel"; guildId: string; channel: Channel }
  | { kind: "create_channel"; guildId: string; groupId: string | null }
  | { kind: "create_category"; guildId: string }
  | { kind: "rename_category"; guildId: string; group: Group }
  | { kind: "delete_category"; guildId: string; group: Group }
  | { kind: "edit_channel"; guildId: string; channel: Channel }
  | { kind: "copy_channel"; guildId: string; channel: Channel }
  | { kind: "delete_channel"; guildId: string; channel: Channel };

export default function OopzChannelMenu(p: {
  x: number;
  y: number;
  target: OopzMenuTarget;
  restoreEl?: HTMLElement | null;
  onAction: (action: OopzMenuAction) => void;
  onClose: () => void;
}) {
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const gc = createMemo(() => guildCapsOf(p.target.guildId));
  const catCaps = createMemo(() =>
    p.target.kind === "category"
      ? categoryCapsIn(p.target.guildId, "oopz", p.target.group)
      : null,
  );
  const chCaps = createMemo(() =>
    p.target.kind === "channel"
      ? channelCapsIn(p.target.guildId, "oopz", p.target.channel)
      : null,
  );

  const label = () =>
    p.target.kind === "guild"
      ? p.target.name || "域操作"
      : p.target.kind === "category"
        ? p.target.group.name || "分类操作"
        : p.target.channel.name || "频道操作";

  const fire = (action: OopzMenuAction) => {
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
      menuKind={`oopz-${p.target.kind}`}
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
            <Show
              when={gc()?.canCreateInvite && (gc()?.manageChannels || gc()?.manageCategories)}
            >
              <div class="menu-sep" role="separator" />
            </Show>
            <Show when={gc()?.manageChannels}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="create-channel"
                onClick={() =>
                  fire({ kind: "create_channel", guildId: t.guildId, groupId: null })
                }
              >
                <Plus size={15} stroke-width={2} />
                <span class="audio-name">创建频道</span>
              </button>
            </Show>
            <Show when={gc()?.manageCategories}>
              <button
                type="button"
                class="audio-item"
                role="menuitem"
                data-menu-action="create-category"
                onClick={() => fire({ kind: "create_category", guildId: t.guildId })}
              >
                <Folder size={15} stroke-width={2} />
                <span class="audio-name">创建分类</span>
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
                  fire({ kind: "create_channel", guildId: t.guildId, groupId: t.group.id })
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
                data-menu-action="rename-category"
                onClick={() =>
                  fire({ kind: "rename_category", guildId: t.guildId, group: t.group })
                }
              >
                <Pencil size={15} stroke-width={2} />
                <span class="audio-name">重命名分类</span>
              </button>
            </Show>
            <Show when={catCaps()?.canDelete}>
              <Show when={gc()?.manageChannels || catCaps()?.canEdit}>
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
                <span class="audio-name">删除分类</span>
              </button>
            </Show>
          </>
        )}
      </Show>

      <Show when={p.target.kind === "channel" ? p.target : undefined} keyed>
        {(t) => {
          const canInvite = () => Boolean(chCaps()?.canCreateInvite);
          const canEdit = () => Boolean(chCaps()?.canEdit);
          const canCopy = () =>
            Boolean(chCaps()?.canEdit && !t.channel.home && !t.channel.temp);
          const canDelete = () => Boolean(chCaps()?.canDelete && !t.channel.home);
          return (
            <>
              <Show when={canInvite()}>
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
              <Show when={canEdit()}>
                <button
                  type="button"
                  class="audio-item"
                  role="menuitem"
                  data-menu-action="edit-channel"
                  onClick={() =>
                    fire({ kind: "edit_channel", guildId: t.guildId, channel: t.channel })
                  }
                >
                  <Settings size={15} stroke-width={2} />
                  <span class="audio-name">频道设置</span>
                </button>
              </Show>
              <Show when={canCopy()}>
                <button
                  type="button"
                  class="audio-item"
                  role="menuitem"
                  data-menu-action="copy-channel"
                  onClick={() =>
                    fire({ kind: "copy_channel", guildId: t.guildId, channel: t.channel })
                  }
                >
                  <Copy size={15} stroke-width={2} />
                  <span class="audio-name">复制频道</span>
                </button>
              </Show>
              <Show when={canDelete()}>
                <Show when={canEdit() || canCopy()}>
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
          );
        }}
      </Show>
    </ContextMenu>
  );
}
