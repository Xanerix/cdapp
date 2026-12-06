import { For, Show, onMount } from "solid-js";
import Check from "lucide-solid/icons/check";
import { KOOK_DURATION_OPTIONS, KOOK_TIMES_OPTIONS } from "../../lib/inviteFormat";
import { Caret } from "../common/icons";

export default function KookInviteSettingsPanel(p: {
  duration: number;
  settingTimes: number;
  saveAsDefault: boolean;
  currentDuration: number;
  currentTimes: number;
  busy: boolean;
  error: string | null;
  onDurationChange: (v: number) => void;
  onTimesChange: (v: number) => void;
  onSaveDefaultChange: (v: boolean) => void;
  onCancel: () => void;
  onApply: () => void;
}) {
  let firstSelectRef: HTMLSelectElement | undefined;
  onMount(() => {
    queueMicrotask(() => firstSelectRef?.focus());
  });

  const unchanged = () =>
    p.duration === p.currentDuration &&
    p.settingTimes === p.currentTimes &&
    !p.saveAsDefault;

  return (
    <div class="inv-settings-panel">
      <div class="cm-field">
        <label class="field-label" for="inv-kook-duration">
          有效期
        </label>
        <div class="cm-select">
          <select
            ref={firstSelectRef}
            id="inv-kook-duration"
            value={String(p.duration)}
            disabled={p.busy}
            onChange={(e) => p.onDurationChange(Number(e.currentTarget.value))}
          >
            <For each={KOOK_DURATION_OPTIONS}>
              {(opt) => <option value={String(opt.value)}>{opt.label}</option>}
            </For>
          </select>
          <span class="cm-select-arrow" aria-hidden="true">
            <Caret />
          </span>
        </div>
      </div>

      <div class="cm-field">
        <label class="field-label" for="inv-kook-times">
          有效次数
        </label>
        <div class="cm-select">
          <select
            id="inv-kook-times"
            value={String(p.settingTimes)}
            disabled={p.busy}
            onChange={(e) => p.onTimesChange(Number(e.currentTarget.value))}
          >
            <For each={KOOK_TIMES_OPTIONS}>
              {(opt) => <option value={String(opt.value)}>{opt.label}</option>}
            </For>
          </select>
          <span class="cm-select-arrow" aria-hidden="true">
            <Caret />
          </span>
        </div>
      </div>

      <button
        type="button"
        class="share-check inv-default-check"
        role="checkbox"
        aria-checked={p.saveAsDefault}
        disabled={p.busy}
        onClick={() => p.onSaveDefaultChange(!p.saveAsDefault)}
      >
        <span class={`check-box ${p.saveAsDefault ? "on" : ""}`}>
          <Show when={p.saveAsDefault}>
            <Check size={12} stroke-width={2.5} />
          </Show>
        </span>
        <span>默认以此设置生成链接</span>
      </button>

      <Show when={p.error}>{(err) => <p class="dialog-error">{err()}</p>}</Show>

      <div class="dialog-actions cm-actions">
        <button
          type="button"
          class="dialog-cancel"
          disabled={p.busy}
          onClick={p.onCancel}
        >
          返回
        </button>
        <button
          type="button"
          class="dialog-primary"
          disabled={p.busy || unchanged()}
          onClick={p.onApply}
        >
          {p.busy ? "生成中" : "生成新链接"}
        </button>
      </div>
    </div>
  );
}
