import { Show, createSignal, onMount } from "solid-js";
import ExternalLink from "lucide-solid/icons/external-link";
import { errorText } from "../../lib/api";
import { storage } from "../../stores/storage";
import {
  checkForUpdate,
  loadUpdateStatus,
  openReleasePage,
  setUpdateChannel,
  startUpdateInstall,
  updater,
} from "../../stores/updater";
import { voiceActive } from "../../stores/voice";
import ConfirmModal from "../common/ConfirmModal";
import ReleaseNotes from "../common/ReleaseNotes";
import { Note, Row, Section, Select } from "./parts";

export default function UpdateSettings() {
  const [confirmNightly, setConfirmNightly] = createSignal(false);
  const [channelError, setChannelError] = createSignal<string | null>(null);

  onMount(() => {
    if (!updater.currentVersion) void loadUpdateStatus();
  });

  const statusTag = () => {
    if (updater.phase === "checking") return { text: "正在检查", kind: "brand" };
    if (updater.info) return { text: "有新版本", kind: "brand" };
    if (updater.phase === "up_to_date") return { text: "已是最新版本", kind: "good" };
    return null;
  };

  const onChannelChange = (value: string) => {
    setChannelError(null);
    if (value === updater.channel) return;
    if (value === "nightly") {
      setConfirmNightly(true);
      return;
    }
    if (value === "stable") {
      void setUpdateChannel("stable").catch((e) => {
        setChannelError(errorText(e));
      });
    }
  };

  return (
    <>
      <div class="st-profile">
        <img class="upd-icon" src="/icon.svg" alt="" width={44} height={44} draggable={false} />
        <div class="st-profile-text">
          <div class="st-upd-head">
            <span class="st-profile-name">CD</span>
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
                disabled={updater.phase === "checking" || updater.channelBusy}
                onClick={() => void checkForUpdate()}
              >
                检查更新
              </button>
            }
          >
            <button
              type="button"
              class="st-btn brand"
              disabled={storage.busy || updater.channelBusy}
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

      <Section
        title="更新设置"
        notes={<Show when={channelError()}>{(m) => <Note warn>{m()}</Note>}</Show>}
      >
        <Row
          label="更新渠道"
          for="st-update-channel"
          desc={updater.channel === "nightly" ? "预览版可能不稳定" : undefined}
        >
          <Select
            id="st-update-channel"
            label="更新渠道"
            disabled={updater.channelBusy || updater.phase === "checking" || updater.bootOverlay}
            value={confirmNightly() ? "nightly" : updater.channel}
            onChange={onChannelChange}
          >
            <option value="stable">稳定版</option>
            <option value="nightly">预览版</option>
          </Select>
        </Row>
      </Section>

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

      <Show when={confirmNightly()}>
        <ConfirmModal
          kind="update-channel"
          title="切换到预览版"
          body="预览版可能存在故障或不稳定问题。"
          confirmLabel="确认切换"
          onConfirm={async () => {
            await setUpdateChannel("nightly");
          }}
          onClose={() => setConfirmNightly(false)}
        />
      </Show>
    </>
  );
}
