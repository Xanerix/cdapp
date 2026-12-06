import { Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import Check from "lucide-solid/icons/check";
import Copy from "lucide-solid/icons/copy";
import SlidersHorizontal from "lucide-solid/icons/sliders-horizontal";
import X from "lucide-solid/icons/x";
import { api, errorText, type OopzFriendItem } from "../../lib/api";
import {
  formatKookRemainExp,
  formatKookRemainTimes,
  normalizeKookDuration,
  normalizeKookTimes,
} from "../../lib/inviteFormat";
import { sendOopzDirectInvite, type InviteCreateSpec } from "../../stores/invite";
import { loadDms, platformMeId, session } from "../../stores/session";
import { ArticleIcon, KookHash, VoiceIcon } from "../common/icons";
import Modal from "../common/Modal";
import InviteCandidateList, {
  type InviteCandidate,
  type SendStatus,
} from "./InviteCandidateList";
import KookInviteSettingsPanel from "./KookInviteSettingsPanel";

export default function InviteModal(p: {
  spec: InviteCreateSpec;
  onClose: () => void;
}) {
  const [search, setSearch] = createSignal("");
  const [oopzTab, setOopzTab] = createSignal<"friends" | "dms">("friends");
  const [oopzFriends, setOopzFriends] = createSignal<OopzFriendItem[]>([]);
  const [friendsLoading, setFriendsLoading] = createSignal(false);
  const [friendsError, setFriendsError] = createSignal<string | null>(null);

  const [inviteUrl, setInviteUrl] = createSignal("");
  const [linkLoading, setLinkLoading] = createSignal(true);
  const [linkError, setLinkError] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);

  const [duration, setDuration] = createSignal(604800);
  const [settingTimes, setSettingTimes] = createSignal(-1);
  const [remainExp, setRemainExp] = createSignal(604800);
  const [remainTimes, setRemainTimes] = createSignal(-1);

  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [draftDuration, setDraftDuration] = createSignal(604800);
  const [draftTimes, setDraftTimes] = createSignal(-1);
  const [draftSaveDefault, setDraftSaveDefault] = createSignal(false);
  const [settingsBusy, setSettingsBusy] = createSignal(false);
  const [settingsError, setSettingsError] = createSignal<string | null>(null);

  const [sendStates, setSendStates] = createSignal<Record<string, SendStatus>>({});
  const [sendErr, setSendErr] = createSignal<string | null>(null);

  let settingsTriggerRef: HTMLButtonElement | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  onCleanup(() => {
    alive = false;
    clearTimeout(copyTimer);
  });

  const loadInitialLink = async () => {
    const platform = p.spec.platform;
    const guildId = p.spec.guildId;
    const channelId = p.spec.channelId;
    setLinkLoading(true);
    setLinkError(null);
    try {
      if (platform === "oopz") {
        const res = await api.oopzInviteGenerate(guildId, channelId);
        if (!alive) return;
        setInviteUrl(res.url);
      } else {
        const defs = await api
          .kookInviteDefaults()
          .catch(() => ({ duration: 604800, settingTimes: -1, saveAsDefault: false }));
        if (!alive) return;
        const dur = normalizeKookDuration(defs.duration);
        const times = normalizeKookTimes(defs.settingTimes);
        setDuration(dur);
        setSettingTimes(times);
        const created = await api.kookInviteCreate({
          guildId,
          channelId,
          duration: dur,
          settingTimes: times,
          saveAsDefault: false,
        });
        if (!alive) return;
        setInviteUrl(created.url);
        setRemainExp(created.remainExpTime);
        setRemainTimes(created.remainTimes);
      }
    } catch (e) {
      if (alive) setLinkError(errorText(e));
    } finally {
      if (alive) setLinkLoading(false);
    }
  };

  const loadOopzFriendsList = async () => {
    setFriendsLoading(true);
    setFriendsError(null);
    try {
      const list = await api.oopzFriends();
      if (alive) setOopzFriends(list);
    } catch (e) {
      if (alive) setFriendsError(errorText(e));
    } finally {
      if (alive) setFriendsLoading(false);
    }
  };

  onMount(() => {
    void loadInitialLink();
    if (p.spec.platform === "oopz") {
      void loadOopzFriendsList();
      if (!session.dms.some((d) => d.platform === "oopz")) {
        void loadDms(false, "oopz");
      }
    } else if (!session.dmList.loaded && !session.dmList.loading) {
      void loadDms(false, "kook");
    }
  });

  const dmCandidates = createMemo<InviteCandidate[]>(() => {
    const plat = p.spec.platform;
    const me = platformMeId(plat);
    const out: InviteCandidate[] = [];
    const seen = new Set<string>();
    for (const c of session.dms) {
      if ((c.platform ?? "kook") !== plat) continue;
      const u = c.target;
      if (!u.id || u.id === me || u.bot || u.system || seen.has(u.id)) continue;
      seen.add(u.id);
      const name = u.nickname || u.username || "未知用户";
      const subLabel =
        plat === "oopz"
          ? u.identifyNum
            ? `ID ${u.identifyNum}`
            : ""
          : u.identifyNum
            ? `#${u.identifyNum}`
            : "";
      out.push({ id: u.id, name, subLabel, avatar: u.avatar, online: u.online });
    }
    return out;
  });

  const friendCandidates = createMemo<InviteCandidate[]>(() => {
    const me = platformMeId("oopz");
    return oopzFriends()
      .filter((f) => f.id && f.id !== me)
      .map((f) => ({
        id: f.id,
        name: f.nickname || f.username || "未知用户",
        subLabel: f.identifyNum ? `ID ${f.identifyNum}` : "",
        avatar: f.avatar,
        online: f.online,
      }));
  });

  const filteredCandidates = createMemo<InviteCandidate[]>(() => {
    const base =
      p.spec.platform === "oopz" && oopzTab() === "friends"
        ? friendCandidates()
        : dmCandidates();
    const q = search().trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (item) =>
        item.name.toLowerCase().includes(q) || item.subLabel.toLowerCase().includes(q),
    );
  });

  const candidatesLoading = () =>
    p.spec.platform === "oopz" && oopzTab() === "friends"
      ? friendsLoading()
      : session.dmList.loading && dmCandidates().length === 0;

  const candidatesError = () =>
    p.spec.platform === "oopz" && oopzTab() === "friends"
      ? friendsError()
      : session.dmList.failed && dmCandidates().length === 0
        ? "无法加载私信列表"
        : null;

  const handleRetryCandidates = () => {
    if (p.spec.platform === "oopz" && oopzTab() === "friends") {
      void loadOopzFriendsList();
    } else {
      void loadDms(false, p.spec.platform);
    }
  };

  const handleCopy = async () => {
    const url = inviteUrl();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      if (!alive) return;
      setCopied(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        if (alive) setCopied(false);
      }, 2000);
    } catch (e) {
      if (alive) setLinkError(errorText(e));
    }
  };

  const handleSend = async (userId: string) => {
    const cur = sendStates()[userId];
    if (cur === "sending" || cur === "sent") return;
    const platform = p.spec.platform;
    const guildId = p.spec.guildId;
    const channelId = p.spec.channelId;
    setSendErr(null);
    setSendStates((prev) => ({ ...prev, [userId]: "sending" }));
    try {
      if (platform === "oopz") {
        const usedUrl = await sendOopzDirectInvite(
          guildId,
          userId,
          channelId,
          inviteUrl() || undefined,
        );
        if (!alive) return;
        if (!inviteUrl()) setInviteUrl(usedUrl);
      } else {
        let codeUrl = inviteUrl();
        if (!codeUrl) {
          const created = await api.kookInviteCreate({
            guildId,
            channelId,
            duration: duration(),
            settingTimes: settingTimes(),
            saveAsDefault: false,
          });
          if (!alive) return;
          codeUrl = created.url;
          setInviteUrl(created.url);
          setRemainExp(created.remainExpTime);
          setRemainTimes(created.remainTimes);
        }
        await api.kookInviteSend({
          guildId,
          targetId: userId,
          inviteCode: codeUrl,
        });
        if (!alive) return;
      }
      setSendStates((prev) => ({ ...prev, [userId]: "sent" }));
    } catch (e) {
      if (alive) {
        setSendStates((prev) => ({ ...prev, [userId]: "failed" }));
        setSendErr(errorText(e));
      }
    }
  };

  const openSettings = () => {
    setDraftDuration(duration());
    setDraftTimes(settingTimes());
    setDraftSaveDefault(false);
    setSettingsError(null);
    setSettingsOpen(true);
  };

  const closeSettings = (restoreFocus = true) => {
    setSettingsOpen(false);
    if (restoreFocus) {
      queueMicrotask(() => settingsTriggerRef?.focus());
    }
  };

  const applySettings = async () => {
    const guildId = p.spec.guildId;
    const channelId = p.spec.channelId;
    const dur = draftDuration();
    const times = draftTimes();
    const saveAsDefault = draftSaveDefault();
    setSettingsBusy(true);
    setSettingsError(null);
    try {
      const created = await api.kookInviteCreate({
        guildId,
        channelId,
        duration: dur,
        settingTimes: times,
        saveAsDefault,
      });
      if (!alive) return;
      setDuration(dur);
      setSettingTimes(times);
      setInviteUrl(created.url);
      setRemainExp(created.remainExpTime);
      setRemainTimes(created.remainTimes);
      setCopied(false);
      setSendStates({});
      setSendErr(null);
      closeSettings(true);
    } catch (e) {
      if (alive) setSettingsError(errorText(e));
    } finally {
      if (alive) setSettingsBusy(false);
    }
  };

  return (
    <Modal
      onClose={p.onClose}
      onEscape={() => {
        if (!settingsOpen()) return false;
        if (!settingsBusy()) closeSettings(true);
        return true;
      }}
      dismissOutside
      labelledby="inv-modal-title"
    >
      <div class="dialog cm-dialog inv-dialog">
        <div class="inv-head">
          <div class="inv-head-text">
            <h3 id="inv-modal-title">
              {settingsOpen() ? "链接设置" : `邀请好友加入 ${p.spec.guildName}`}
            </h3>
            <Show when={!settingsOpen() && p.spec.channelName}>
              <div class="inv-channel-sub">
                <span class="inv-channel-icon" aria-hidden="true">
                  <Show
                    when={p.spec.channelType === "voice"}
                    fallback={
                      <Show
                        when={p.spec.isArticle || p.spec.channelType === "article"}
                        fallback={<KookHash />}
                      >
                        <ArticleIcon />
                      </Show>
                    }
                  >
                    <VoiceIcon />
                  </Show>
                </span>
                <span>{p.spec.channelName}</span>
              </div>
            </Show>
          </div>
          <button
            type="button"
            class="icon-btn"
            aria-label="关闭"
            data-tip="关闭"
            onClick={p.onClose}
          >
            <X size={18} />
          </button>
        </div>

        <Show
          when={!settingsOpen()}
          fallback={
            <KookInviteSettingsPanel
              duration={draftDuration()}
              settingTimes={draftTimes()}
              saveAsDefault={draftSaveDefault()}
              currentDuration={duration()}
              currentTimes={settingTimes()}
              busy={settingsBusy()}
              error={settingsError()}
              onDurationChange={setDraftDuration}
              onTimesChange={setDraftTimes}
              onSaveDefaultChange={setDraftSaveDefault}
              onCancel={() => closeSettings(true)}
              onApply={() => void applySettings()}
            />
          }
        >
          <InviteCandidateList
            platform={p.spec.platform}
            search={search()}
            onSearch={setSearch}
            oopzTab={p.spec.platform === "oopz" ? oopzTab() : undefined}
            onOopzTab={(t) => {
              setOopzTab(t);
              if (t === "dms" && !session.dms.some((d) => d.platform === "oopz")) {
                void loadDms(false, "oopz");
              }
            }}
            items={filteredCandidates()}
            loading={candidatesLoading()}
            error={candidatesError()}
            onRetryLoad={handleRetryCandidates}
            sendStates={sendStates()}
            sendDisabled={linkLoading() && !inviteUrl()}
            onSend={(uid) => void handleSend(uid)}
          />

          <Show when={sendErr()}>{(err) => <p class="dialog-error">{err()}</p>}</Show>

          <div class="inv-link-section">
            <div class="field-label">分享邀请链接</div>
            <div class="inv-link-box">
              <input
                type="text"
                class="inv-link-input"
                readOnly
                value={inviteUrl() || (linkLoading() ? "正在生成链接" : "")}
                aria-label="邀请链接"
                onFocus={(e) => e.currentTarget.select()}
              />
              <button
                type="button"
                class={`inv-copy-btn ${copied() ? "copied" : ""}`}
                disabled={!inviteUrl()}
                onClick={() => void handleCopy()}
              >
                <Show when={copied()} fallback={<Copy size={14} />}>
                  <Check size={14} />
                </Show>
                <span>{copied() ? "已复制" : "复制"}</span>
              </button>
            </div>

            <Show when={linkError()}>
              {(err) => (
                <div class="inv-link-err">
                  <span>{err()}</span>
                  <button
                    type="button"
                    class="link-btn"
                    onClick={() => void loadInitialLink()}
                  >
                    重试
                  </button>
                </div>
              )}
            </Show>

            <Show when={p.spec.platform === "kook" && !linkError()}>
              <div class="inv-kook-meta">
                <div class="inv-meta-tags">
                  <span class="inv-meta-tag">
                    {formatKookRemainExp(remainExp(), duration())}
                  </span>
                  <span class="inv-meta-tag">
                    {formatKookRemainTimes(remainTimes())}
                  </span>
                </div>
                <button
                  ref={settingsTriggerRef}
                  type="button"
                  class="inv-settings-trigger"
                  disabled={linkLoading()}
                  onClick={openSettings}
                >
                  <SlidersHorizontal size={13} />
                  <span>设置链接</span>
                </button>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </Modal>
  );
}
