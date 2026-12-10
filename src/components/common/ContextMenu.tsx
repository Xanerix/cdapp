import { createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { logUiAnomaly } from "../../lib/diag";
import { closeUserCard, onUserCardOpen } from "../../stores/userCard";

export function resolveMenuRestoreEl(e: MouseEvent): HTMLElement | null {
  if (e.currentTarget instanceof HTMLElement) return e.currentTarget;
  if (e.target instanceof Element) {
    const hit = e.target.closest<HTMLElement>(
      '[tabindex="0"], button, .guild-item, .channel, .sidebar-top',
    );
    if (hit) return hit;
  }
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function focusSingleElement(el: HTMLElement): boolean {
  const visible = typeof el.checkVisibility === "function" ? el.checkVisibility() : true;
  if (!visible && el.classList.contains("channel-invite-btn")) {
    el.style.display = "flex";
    el.focus();
    el.style.display = "";
  } else {
    el.focus();
  }
  return document.activeElement === el;
}

export function focusRestoreTarget(
  target: HTMLElement | null | undefined,
  fallback?: HTMLElement | null,
) {
  const tryFocus = (el: HTMLElement | null | undefined): boolean => {
    if (!el?.isConnected) return false;
    if (focusSingleElement(el)) return true;
    const inner = el.querySelector<HTMLElement>(
      '[tabindex="0"], button:not(:disabled), [href]',
    );
    if (inner && focusSingleElement(inner)) return true;
    const ancestor = el.closest<HTMLElement>('[tabindex="0"], button, [href]');
    if (ancestor && ancestor !== el && focusSingleElement(ancestor)) return true;
    return false;
  };
  if (tryFocus(target)) return;
  if (fallback && fallback !== target) tryFocus(fallback);
}

export default function ContextMenu(p: {
  x: number;
  y: number;
  label: string;
  class?: string;
  menuKind?: string;
  repositionKey?: string;
  restoreEl?: HTMLElement | null;
  onClose: () => void;
  children: JSX.Element;
}) {
  let root!: HTMLDivElement;
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const [pos, setPos] = createSignal({ x: p.x, y: p.y });

  const items = () =>
    Array.from(root.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));

  const place = (x: number, y: number) => {
    if (!root || !root.isConnected) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || innerWidth <= 0 || innerHeight <= 0) {
      logUiAnomaly("menu-geom", `右键菜单坐标或视口异常 pos=(${x},${y}) viewport=${innerWidth}x${innerHeight}`);
      setPos({ x: 8, y: 8 });
      return;
    }
    setPos({
      x: Math.max(8, Math.min(x, innerWidth - root.offsetWidth - 8)),
      y: Math.max(8, Math.min(y, innerHeight - root.offsetHeight - 8)),
    });
  };

  onMount(() => {
    closeUserCard(false);
    place(p.x, p.y);
    items()[0]?.focus();
  });

  createEffect(() => {
    const x = p.x;
    const y = p.y;
    void p.repositionKey;
    queueMicrotask(() => place(x, y));
  });

  const handleClose = () => p.onClose();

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
  const offCard = onUserCardOpen(handleClose);
  onCleanup(() => {
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", handleClose);
    offCard();
  });

  return (
    <Portal>
      <div
        class={p.class ? `member-menu ${p.class}` : "member-menu"}
        ref={root}
        role="menu"
        aria-label={p.label}
        data-menu-kind={p.menuKind}
        style={{ left: `${pos().x}px`, top: `${pos().y}px` }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {p.children}
      </div>
    </Portal>
  );
}
