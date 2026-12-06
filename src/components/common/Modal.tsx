import { onCleanup, onMount, type JSX } from "solid-js";
import { closeUserCard } from "../../stores/userCard";
import { focusRestoreTarget } from "./ContextMenu";

export default function Modal(p: {
  children: JSX.Element;
  onClose: () => void;
  onEscape?: () => boolean;
  class?: string;
  label?: string;
  labelledby?: string;
  alert?: boolean;
  dismissOutside?: boolean;
}) {
  let dialog!: HTMLDialogElement;
  let escapeHandled = false;
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  onMount(() => {
    closeUserCard(false);
    dialog.showModal();
  });
  onCleanup(() => {
    dialog.close();
    const blocking = [
      ...document.querySelectorAll(".settings, dialog[open], .dialog-mask"),
    ].some(
      (el) =>
        el !== dialog &&
        (!(el instanceof HTMLDialogElement) || el.open) &&
        (!back || !el.contains(back)),
    );
    if (blocking) return;
    focusRestoreTarget(back);
  });
  return (
    <dialog
      ref={dialog}
      class={p.class ?? "dialog-mask"}
      role={p.alert ? "alertdialog" : "dialog"}
      aria-modal="true"
      aria-label={p.label}
      aria-labelledby={p.labelledby}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        escapeHandled = true;
        queueMicrotask(() => {
          escapeHandled = false;
        });
        if (!p.onEscape?.()) p.onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (escapeHandled) {
          escapeHandled = false;
          return;
        }
        if (!p.onEscape?.()) p.onClose();
      }}
      onClick={(e) => p.dismissOutside && e.target === e.currentTarget && p.onClose()}
    >
      {p.children}
    </dialog>
  );
}
