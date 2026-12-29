import { For, Show, createSignal, type JSX, onCleanup, onMount } from "solid-js";
import X from "lucide-solid/icons/x";
import { safeImageUrl } from "../../src/lib/card";
import type { Platform } from "../../src/lib/api/invoke";
import artwork from "./art.svg?no-inline";

export function Avatar(props: { name: string; src?: string; size?: number }) {
  const size = () => props.size ?? 40;
  const [failed, setFailed] = createSignal("");
  const url = () => safeImageUrl(props.src);
  const letter = () => Array.from(props.name.trim())[0]?.toUpperCase() || "·";
  return <Show when={url() && url() !== failed()} fallback={
    <span class="avatar initial" aria-hidden="true" style={{
      width: size() + "px", height: size() + "px", "font-size": size() * .42 + "px",
      "--hue": String((letter().codePointAt(0)! * 47) % 360),
    }}>{letter()}</span>
  }>
    <img class="avatar" src={url()!} alt="" width={size()} height={size()} loading="lazy"
      referrerpolicy="no-referrer" onError={e => setFailed(e.currentTarget.getAttribute("src") ?? "")} />
  </Show>;
}

export function Scene() {
  return <svg class="scene" aria-label="湖畔日落" role="img" viewBox="0 0 320 126" preserveAspectRatio="xMidYMid slice">
    <use href={artwork + "#cd-hills"} />
  </svg>;
}

export function Badge(props: { platform: Platform }) {
  return <span class="badge" classList={{ oopz: props.platform === "oopz" }}>{props.platform.toUpperCase()}</span>;
}

export function Unread(props: { count: number }) {
  return <Show when={props.count > 0}>
    <span class="unread" aria-label={props.count + " 条未读"}>{props.count > 99 ? "99+" : props.count}</span>
  </Show>;
}

export function Sheet(props: { title: string; close: () => void; children: JSX.Element }) {
  let dialog!: HTMLDialogElement;
  onMount(() => dialog.showModal());
  onCleanup(() => dialog.close());
  return <dialog
    ref={dialog}
    aria-label={props.title}
    onCancel={e => { e.preventDefault(); props.close(); }}
    onClick={e => { if (e.target === dialog) props.close(); }}
  >
    <section class="sheet">
      <div class="sheet-header">
        <h2 class="grow clip">{props.title}</h2>
        <button class="tool" aria-label="关闭" onClick={props.close}><X /></button>
      </div>
      {props.children}
    </section>
  </dialog>;
}

export function Filters<T extends string>(props: { items: T[]; selected: T; choose: (value: T) => void }) {
  return <div class="filters" role="group" aria-label="按平台筛选">
    <For each={props.items}>{item =>
      <button aria-pressed={item === props.selected} onClick={() => props.choose(item)}><span>{item}</span></button>
    }</For>
  </div>;
}
