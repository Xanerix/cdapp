import { Show, createUniqueId, onMount } from "solid-js";
import ExternalLink from "lucide-solid/icons/external-link";
import X from "lucide-solid/icons/x";
import { session } from "../../stores/session";
import { soundsPending } from "../../stores/sounds";
import { storage } from "../../stores/storage";
import {
  dismissUpdatePrompt,
  openReleasePage,
  startUpdateInstall,
  updater,
} from "../../stores/updater";
import { voiceActive } from "../../stores/voice";
import Modal from "./Modal";
import ReleaseNotes from "./ReleaseNotes";

function UpdateDialogBody(p: { titleId: string }) {
  let box!: HTMLDivElement;
  let installBtn!: HTMLButtonElement;
  onMount(() => {
    installBtn.focus();
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [tabindex="0"]',
      ),
    ].filter((el) => el.checkVisibility());
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const cur = document.activeElement as HTMLElement | null;
    if (!cur || !items.includes(cur)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey && cur === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && cur === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const info = () => updater.info!;

  return (
    <div ref={box} class="dialog upd-dialog" onKeyDown={onKeyDown}>
      <div class="upd-head">
        <img class="upd-icon" src="/icon.svg" alt="" width={44} height={44} draggable={false} />
        <div class="upd-head-text">
          <h3 id={p.titleId}>发现新版本</h3>
          <div class="upd-meta">
            <span class="upd-ver">
              <span>v{info().currentVersion}</span>
              <span aria-hidden="true">→</span>
              <span class="upd-ver-new">v{info().version}</span>
            </span>
            <Show when={info().pubDate}>{(d) => <span>{d()}</span>}</Show>
          </div>
        </div>
        <button
          type="button"
          class="icon-btn upd-close"
          data-tip="关闭"
          aria-label="关闭"
          onClick={dismissUpdatePrompt}
        >
          <X size={18} />
        </button>
      </div>

      <div class="upd-notes-card">
        <div class="upd-notes-scroll" tabIndex={0} aria-label="更新内容">
          <ReleaseNotes notes={info().notes} />
        </div>
      </div>

      <Show when={voiceActive()}>
        <p class="cm-notice upd-voice-notice">更新将断开当前语音。</p>
      </Show>

      <div class="upd-foot">
        <button
          type="button"
          class="upd-link"
          onClick={() => void openReleasePage(info().releaseUrl)}
        >
          <span>发布页</span>
          <ExternalLink size={13} />
        </button>
        <div class="dialog-actions upd-actions">
          <button type="button" class="dialog-cancel" onClick={dismissUpdatePrompt}>
            稍后更新
          </button>
          <button
            ref={installBtn}
            type="button"
            class="dialog-primary"
            disabled={storage.busy}
            onClick={() => void startUpdateInstall()}
          >
            立即更新
          </button>
        </div>
      </div>
    </div>
  );
}

export default function UpdateModal() {
  const titleId = createUniqueId();
  return (
    <Show
      when={
        updater.promptOpen &&
        updater.info &&
        !updater.bootOverlay &&
        session.phase !== "boot" &&
        !soundsPending()
      }
    >
      <Modal labelledby={titleId} onClose={dismissUpdatePrompt} dismissOutside>
        <UpdateDialogBody titleId={titleId} />
      </Modal>
    </Show>
  );
}
