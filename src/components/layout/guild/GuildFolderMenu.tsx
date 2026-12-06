import { Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import type { Platform } from "../../../lib/api";
import { isTempFolderId } from "../../../lib/guildRail";
import { accessState, guildCapsOf, session, setSession } from "../../../stores/session";
import { focusRestoreTarget } from "../../common/ContextMenu";

export type FolderMenuTarget = {
  platform: Platform;
  folderId: string;
  name: string;
  color: number | null;
};

export type GuildMenuTarget = {
  platform: Platform;
  guildId: string;
  name: string;
};

export default function GuildFolderMenu(p: {
  x: number;
  y: number;
  guild?: GuildMenuTarget | null;
  folder: FolderMenuTarget | null;
  restoreEl?: HTMLElement | null;
  canExpandAll: boolean;
  canCollapseAll: boolean;
  onInviteGuild?: (guild: GuildMenuTarget) => void;
  onManageInvites?: (guild: GuildMenuTarget) => void;
  onSettings: (folder: FolderMenuTarget) => void;
  onDissolve: (folder: FolderMenuTarget) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onClose: () => void;
}) {
  let root!: HTMLDivElement;
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const [pos, setPos] = createSignal({ x: p.x, y: p.y });
  const temp = () => Boolean(p.folder && isTempFolderId(p.folder.folderId));
  const accessLoading = createMemo(() => {
    const g = p.guild;
    if (!g || g.platform === "oopz") return false;
    return accessState(g.guildId) === "loading";
  });
  const accessFailed = createMemo(() => {
    const g = p.guild;
    if (!g || g.platform === "oopz") return false;
    return accessState(g.guildId) === "failed";
  });
  const canInvite = createMemo(() => {
    const g = p.guild;
    if (!g) return false;
    if (g.platform === "oopz") return Boolean(session.oopz?.uid);
    return Boolean(guildCapsOf(g.guildId)?.canCreateInvite);
  });
  const canManageInvites = createMemo(() => {
    const g = p.guild;
    if (!g || g.platform === "oopz") return false;
    return Boolean(guildCapsOf(g.guildId)?.manageInvites);
  });

  const items = () => Array.from(root.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));

  const place = (x: number, y: number) => {
    if (!root || !root.isConnected) return;
    setPos({
      x: Math.max(8, Math.min(x, innerWidth - root.offsetWidth - 8)),
      y: Math.max(8, Math.min(y, innerHeight - root.offsetHeight - 8)),
    });
  };

  const handleClose = () => p.onClose();

  let disposed = false;
  let hadMenuItems = false;
  let notifiedFailedGuild = "";

  onMount(() => {
    place(p.x, p.y);
    const list = items();
    if (list.length > 0) {
      hadMenuItems = true;
      list[0]?.focus();
    }
  });

  createEffect(() => {
    const x = p.x;
    const y = p.y;
    void p.folder?.folderId;
    const gid = p.guild?.guildId ?? "";
    const loading = accessLoading();
    const failed = accessFailed();
    const inv = canInvite();
    const mgr = canManageInvites();
    if (failed && gid && notifiedFailedGuild !== gid) {
      notifiedFailedGuild = gid;
      setSession("error", "无法读取服务器权限");
    }
    const hasOtherItems = Boolean(p.folder) || p.canExpandAll || p.canCollapseAll;
    if (failed && !hasOtherItems) {
      const restoreEl = p.restoreEl;
      handleClose();
      focusRestoreTarget(restoreEl, back);
      return;
    }
    if (!loading && !inv && !mgr && !hasOtherItems) {
      const restoreEl = p.restoreEl;
      handleClose();
      focusRestoreTarget(restoreEl, back);
      return;
    }
    queueMicrotask(() => {
      if (disposed) return;
      place(x, y);
      if (!loading) {
        const list = items();
        if (list.length > 0 && !hadMenuItems) {
          hadMenuItems = true;
          if (!list.includes(document.activeElement as HTMLButtonElement)) {
            list[0]?.focus();
          }
        }
      }
    });
  });

  const onDown = (e: PointerEvent) => {
    const t = e.target as Element;
    if (!root.contains(t)) handleClose();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      const restoreEl = p.restoreEl;
      handleClose();
      focusRestoreTarget(restoreEl, back);
      return;
    }
    const list = items();
    if (!list.length) return;
    const cur = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      list[(cur + 1) % list.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      list[(cur - 1 + list.length) % list.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      list[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      list[list.length - 1]?.focus();
    }
  };
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("blur", handleClose);
  onCleanup(() => {
    disposed = true;
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", handleClose);
  });

  const act = (fn: () => void, restore = true) => {
    const restoreEl = p.restoreEl;
    handleClose();
    if (restore) focusRestoreTarget(restoreEl, back);
    fn();
  };

  return (
    <Portal>
      <div
        class="member-menu guild-folder-menu"
        ref={root}
        role="menu"
        aria-label={
          p.guild?.name || (p.folder ? p.folder.name || "文件夹操作" : "文件夹操作")
        }
        style={{ left: `${pos().x}px`, top: `${pos().y}px` }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <Show when={accessLoading()}>
          <div class="audio-note">正在读取权限</div>
        </Show>
        <Show when={canInvite() ? p.guild : null} keyed>
          {(g) => (
            <button
              type="button"
              class="audio-item"
              role="menuitem"
              onClick={() => {
                const cb = p.onInviteGuild;
                act(() => cb?.(g));
              }}
            >
              <span class="audio-name">邀请其他人</span>
            </button>
          )}
        </Show>
        <Show when={canManageInvites() ? p.guild : null} keyed>
          {(g) => (
            <button
              type="button"
              class="audio-item"
              role="menuitem"
              onClick={() => {
                const cb = p.onManageInvites;
                act(() => cb?.(g));
              }}
            >
              <span class="audio-name">邀请管理</span>
            </button>
          )}
        </Show>
        <Show
          when={
            (accessLoading() || canInvite() || canManageInvites()) &&
            (Boolean(p.folder) || p.canExpandAll || p.canCollapseAll)
          }
        >
          <div class="menu-sep" role="separator" />
        </Show>
        <Show when={p.folder} keyed>
          {(f) => (
            <>
              <button
                class="audio-item"
                role="menuitem"
                disabled={temp()}
                onClick={() => {
                  const cb = p.onSettings;
                  act(() => cb(f));
                }}
              >
                <span class="audio-name">文件夹设置</span>
              </button>
              <button
                class="audio-item danger"
                role="menuitem"
                disabled={temp()}
                onClick={() => {
                  const cb = p.onDissolve;
                  act(() => cb(f), true);
                }}
              >
                <span class="audio-name">解散文件夹</span>
              </button>
              <Show when={p.canExpandAll || p.canCollapseAll}>
                <div class="menu-sep" role="separator" />
              </Show>
            </>
          )}
        </Show>
        <Show when={p.canExpandAll}>
          <button class="audio-item" role="menuitem" onClick={() => act(p.onExpandAll, true)}>
            <span class="audio-name">展开所有文件夹</span>
          </button>
        </Show>
        <Show when={p.canCollapseAll}>
          <button class="audio-item" role="menuitem" onClick={() => act(p.onCollapseAll, true)}>
            <span class="audio-name">折叠所有文件夹</span>
          </button>
        </Show>
      </div>
    </Portal>
  );
}
