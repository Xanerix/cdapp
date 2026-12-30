import { Show, onMount } from "solid-js";
import ExternalLink from "lucide-solid/icons/external-link";
import { storage } from "../../stores/storage";
import {
  checkForUpdate,
  loadUpdateStatus,
  openReleasePage,
  startUpdateInstall,
  updater,
} from "../../stores/updater";
import { voiceActive } from "../../stores/voice";
import ReleaseNotes from "../common/ReleaseNotes";
import { Note, Section } from "./parts";

export default function UpdateSettings() {
  onMount(() => {
    if (!updater.currentVersion) void loadUpdateStatus();
  });

  const statusTag = () => {
    if (updater.phase === "checking") return { text: "正在检查", kind: "brand" };
    if (updater.info) return { text: "有新版本", kind: "brand" };
    if (updater.phase === "up_to_date") return { text: "已是最新版本", kind: "good" };
    return null;
  };

  return (
    <>
      <div class="st-profile">
        <img class="upd-icon" src="/icon.svg" alt="" width={44} height={44} draggable={false} />
        <div class="st-profile-text">
          <div class="st-upd-head">
            <span class="st-profile-name">cdapp</span>
            <Show when={statusTag()}>
              {(tag) => <span class={`st-upd-tag ${tag().kind}`}>{tag().text}</span>}
            </Show>
          </div>
          <div class="st-profile-id">
            {updater.currentVersion ? `v${updater.currentVersion}` : ""}
          </div>
        </div>
        <div class="st-row-ctl">
          <Show
            when={updater.info}
            fallback={
              <button
                type="button"
                class="st-btn"
                disabled={updater.phase === "checking"}
                onClick={() => void checkForUpdate()}
              >
                检查更新
              </button>
            }
          >
            <button
              type="button"
              class="st-btn brand"
              disabled={storage.busy}
              onClick={() => void startUpdateInstall()}
            >
              立即更新
            </button>
          </Show>
        </div>
      </div>

      <Show when={updater.phase === "checking"}>
        <div class="st-notes"><Note>正在检查更新。</Note></div>
      </Show>
      <Show when={updater.error}>
        {(m) => <div class="st-notes"><Note warn>{m()}</Note></div>}
      </Show>

      <Show when={updater.info}>
        {(info) => (
          <Section title="更新内容">
            <div class="st-upd-release">
              <div class="st-upd-meta">
                <span class="upd-ver-new">v{info().version}</span>
                <div class="st-upd-meta-right">
                  <Show when={info().pubDate}>{(d) => <span>{d()}</span>}</Show>
                  <button
                    type="button"
                    class="upd-link"
                    onClick={() => void openReleasePage(info().releaseUrl)}
                  >
                    <span>发布页</span>
                    <ExternalLink size={13} />
                  </button>
                </div>
              </div>
              <div class="st-upd-notes">
                <ReleaseNotes notes={info().notes} />
              </div>
              <Show when={voiceActive()}>
                <p class="cm-notice upd-voice-notice">更新将断开当前语音。</p>
              </Show>
            </div>
          </Section>
        )}
      </Show>
    </>
  );
}
