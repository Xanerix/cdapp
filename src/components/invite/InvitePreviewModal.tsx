import { Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import ExternalLink from "lucide-solid/icons/external-link";
import X from "lucide-solid/icons/x";
import { api, errorText } from "../../lib/api";
import { normalizeOopzChannelKind, safeImageUrl, type InviteChannelKind } from "../../lib/card";
import { navigateToInvitedTarget, type InvitePreviewSpec } from "../../stores/invite";
import {
  kookPreviewChannelKind,
  seedKookInviteCache,
  seedOopzInviteCache,
} from "../../stores/inviteCache";
import { enterVoice, guildById } from "../../stores/session";
import { voice, voiceActive } from "../../stores/voice";
import { ArticleIcon, KookHash, VoiceIcon } from "../common/icons";
import Modal from "../common/Modal";

type NormalizedPreview = {
  valid: boolean;
  expired: boolean;
  isTalkRoom: boolean;
  message: string;
  guildId: string;
  guildName: string;
  guildIcon: string | null;
  channelId: string;
  channelName: string;
  channelKind: InviteChannelKind;
  isVoice: boolean;
  onlineCount?: number;
  memberCount?: number;
  inviterName: string;
  joined: boolean;
};

export default function InvitePreviewModal(p: {
  spec: InvitePreviewSpec;
  onClose: () => void;
}) {
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [preview, setPreview] = createSignal<NormalizedPreview | null>(null);
  const [submitting, setSubmitting] = createSignal(false);
  const [submitError, setSubmitError] = createSignal<string | null>(null);
  const [voiceConfirmStep, setVoiceConfirmStep] = createSignal(false);
  const [iconBroken, setIconBroken] = createSignal(false);

  let alive = true;
  onCleanup(() => {
    alive = false;
  });

  createEffect(on(() => preview()?.guildIcon, () => setIconBroken(false), { defer: true }));

  const loadPreview = async () => {
    const spec = p.spec;
    setLoading(true);
    setLoadError(null);
    setSubmitError(null);
    try {
      if (spec.platform === "oopz") {
        const d = await api.oopzInviteDetail(spec.code);
        seedOopzInviteCache(d);
        if (!alive) return;
        const isTalkRoom = d.itemType.toUpperCase() === "TALKROOM";
        const channelKind = normalizeOopzChannelKind(d.channelType, d.itemType) ?? "text";
        const isVoice = channelKind === "voice";
        setPreview({
          valid: d.valid,
          expired: d.expired,
          isTalkRoom,
          message: d.expired ? "邀请链接已过期或不存在" : "",
          guildId: d.areaId,
          guildName: d.areaName,
          guildIcon: safeImageUrl(d.areaAvatar),
          channelId: d.channelId,
          channelName: d.channelName,
          channelKind,
          isVoice,
          onlineCount: d.onlineCount ?? undefined,
          memberCount: d.memberCount ?? undefined,
          inviterName: "",
          joined: Boolean(d.areaId && guildById(d.areaId)),
        });
      } else {
        const d = await api.kookInvitePreview(spec.code);
        seedKookInviteCache(d);
        if (!alive) return;
        const channelKind = kookPreviewChannelKind(d) ?? "text";
        const isVoice = channelKind === "voice";
        setPreview({
          valid: d.valid,
          expired: d.expired,
          isTalkRoom: false,
          message: d.message || (d.expired ? "邀请链接已过期或不存在" : ""),
          guildId: d.guildId,
          guildName: d.guildName,
          guildIcon: safeImageUrl(d.guildIcon),
          channelId: d.channelId,
          channelName: d.channelName,
          channelKind,
          isVoice,
          onlineCount: d.onlineCount ?? undefined,
          memberCount: d.memberCount ?? undefined,
          inviterName: d.inviterName,
          joined: d.joined || Boolean(d.guildId && guildById(d.guildId)),
        });
      }
    } catch (e) {
      if (alive) setLoadError(errorText(e));
    } finally {
      if (alive) setLoading(false);
    }
  };

  onMount(() => {
    void loadPreview();
  });

  const alreadyJoined = createMemo(() => {
    const pv = preview();
    if (!pv || !pv.guildId) return false;
    return pv.joined || Boolean(guildById(pv.guildId));
  });

  const inTargetVoiceRoom = createMemo(() => {
    const pv = preview();
    if (!pv || !pv.isVoice || !pv.channelId) return false;
    return voiceActive() && voice.channelId === pv.channelId;
  });

  const openExternal = () => {
    const href = p.spec.url;
    if (!href) return;
    openUrl(href).catch(() => window.open(href, "_blank", "noopener,noreferrer"));
  };

  const handleJump = async (joinVoiceRoom: boolean) => {
    const pv = preview();
    if (!pv || !pv.guildId || submitting()) return;
    const spec = p.spec;
    const onClose = p.onClose;
    const cid = pv.channelId;
    const wantVoice = joinVoiceRoom && pv.isVoice && Boolean(cid);
    setSubmitting(true);
    setSubmitError(null);
    try {
      await navigateToInvitedTarget({
        platform: spec.platform,
        guildId: pv.guildId,
        channelId: cid || undefined,
        isVoice: pv.isVoice,
        joinVoiceAfterSelect: false,
      });
      if (!alive) return;
      onClose();
      if (wantVoice) {
        await enterVoice(cid, null, spec.platform);
      }
    } catch (e) {
      if (alive) setSubmitError(errorText(e));
    } finally {
      if (alive) setSubmitting(false);
    }
  };

  const handleAccept = async () => {
    const pv = preview();
    if (!pv || submitting()) return;
    const spec = p.spec;
    const onClose = p.onClose;
    setSubmitting(true);
    setSubmitError(null);
    try {
      let targetGuildId = pv.guildId;
      if (spec.platform === "oopz") {
        await api.oopzInviteAccept(pv.guildId);
      } else {
        const res = await api.kookInviteAccept(spec.code);
        if (res.guildId) targetGuildId = res.guildId;
      }
      if (!alive) return;
      await navigateToInvitedTarget({
        platform: spec.platform,
        guildId: targetGuildId,
        channelId: pv.channelId || undefined,
        isVoice: pv.isVoice,
        joinVoiceAfterSelect: false,
        refreshGuildsFirst: true,
      });
      if (!alive) return;
      if (pv.isVoice && pv.channelId && !inTargetVoiceRoom()) {
        setVoiceConfirmStep(true);
      } else {
        onClose();
      }
    } catch (e) {
      if (alive) setSubmitError(errorText(e));
    } finally {
      if (alive) setSubmitting(false);
    }
  };

  const handleConfirmVoiceJoin = async () => {
    const pv = preview();
    if (!pv?.channelId || submitting()) return;
    const spec = p.spec;
    const onClose = p.onClose;
    const cid = pv.channelId;
    onClose();
    await enterVoice(cid, null, spec.platform);
  };

  const noun = () => (p.spec.platform === "oopz" ? "域" : "服务器");

  return (
    <Modal onClose={p.onClose} dismissOutside labelledby="inv-preview-title">
      <div class="dialog cm-dialog inv-preview-dialog">
        <div class="inv-head">
          <h3 id="inv-preview-title">{`${noun()}邀请`}</h3>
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
          when={!loading()}
          fallback={<div class="cm-state-box cm-muted">正在读取邀请信息</div>}
        >
          <Show
            when={!loadError()}
            fallback={
              <div class="cm-state-box">
                <p class="dialog-error">{loadError()}</p>
                <div class="inv-preview-err-actions">
                  <button type="button" class="st-btn" onClick={() => void loadPreview()}>
                    重试
                  </button>
                  <button type="button" class="st-btn" onClick={openExternal}>
                    浏览器打开
                  </button>
                </div>
              </div>
            }
          >
            <Show when={preview()}>
              {(pv) => (
                <Show
                  when={pv().valid && !pv().expired}
                  fallback={
                    <div class="inv-preview-expired">
                      <p class="inv-expired-title">
                        {pv().message || "邀请链接已过期或不存在"}
                      </p>
                      <div class="dialog-actions cm-actions">
                        <button
                          type="button"
                          class="dialog-cancel inv-ext-btn"
                          onClick={openExternal}
                        >
                          <ExternalLink size={14} />
                          <span>浏览器打开</span>
                        </button>
                        <button type="button" class="dialog-primary" onClick={p.onClose}>
                          关闭
                        </button>
                      </div>
                    </div>
                  }
                >
                  <div class="inv-preview-card">
                    <div class="inv-preview-icon">
                      <Show
                        when={pv().guildIcon && !iconBroken()}
                        fallback={
                          <span>
                            {(pv().guildName.trim()[0] ?? (pv().isTalkRoom ? "厅" : noun()[0])).toUpperCase()}
                          </span>
                        }
                      >
                        <img
                          src={pv().guildIcon!}
                          alt=""
                          referrerPolicy="no-referrer"
                          onError={() => setIconBroken(true)}
                        />
                      </Show>
                    </div>
                    <Show when={pv().inviterName}>
                      <div class="inv-preview-inviter">
                        {pv().inviterName} 邀请你加入
                      </div>
                    </Show>
                    <div class="inv-preview-name">
                      {pv().guildName || (pv().isTalkRoom ? "语音厅" : noun())}
                    </div>
                    <Show when={!pv().isTalkRoom && pv().channelName}>
                      <div class="inv-preview-channel">
                        <span class="inv-channel-icon" aria-hidden="true">
                          <Switch fallback={<KookHash />}>
                            <Match when={pv().channelKind === "voice"}><VoiceIcon /></Match>
                            <Match when={pv().channelKind === "article"}><ArticleIcon /></Match>
                          </Switch>
                        </span>
                        <span>{pv().channelName}</span>
                      </div>
                    </Show>
                    <Show
                      when={
                        pv().onlineCount !== undefined || pv().memberCount !== undefined
                      }
                    >
                      <div class="inv-preview-counts">
                        <Show when={pv().onlineCount !== undefined}>
                          <span>{pv().onlineCount} 人在线</span>
                        </Show>
                        <Show when={pv().memberCount !== undefined}>
                          <span>{pv().memberCount} 位成员</span>
                        </Show>
                      </div>
                    </Show>
                  </div>

                  <Show when={pv().isTalkRoom}>
                    <p class="cm-notice">暂不支持语音厅邀请</p>
                  </Show>

                  <Show when={voiceConfirmStep()}>
                    <p class="cm-notice">{`已加入${noun()}`}</p>
                  </Show>

                  <Show when={submitError()}>
                    {(err) => <p class="dialog-error">{err()}</p>}
                  </Show>

                  <div class="inv-preview-foot">
                    <button
                      type="button"
                      class="dialog-cancel inv-ext-btn"
                      disabled={submitting()}
                      onClick={openExternal}
                    >
                      <ExternalLink size={14} />
                      <span>浏览器打开</span>
                    </button>

                    <div class="inv-preview-primary-group">
                      <Show
                        when={!pv().isTalkRoom}
                        fallback={
                          <button type="button" class="dialog-primary" onClick={p.onClose}>
                            关闭
                          </button>
                        }
                      >
                        <Show
                          when={!voiceConfirmStep()}
                          fallback={
                            <>
                              <button
                                type="button"
                                class="dialog-cancel"
                                disabled={submitting()}
                                onClick={p.onClose}
                              >
                                暂不进入
                              </button>
                              <button
                                type="button"
                                class="dialog-primary"
                                disabled={submitting()}
                                onClick={() => void handleConfirmVoiceJoin()}
                              >
                                {submitting() ? "连接中" : "进入语音频道"}
                              </button>
                            </>
                          }
                        >
                          <Show
                            when={!alreadyJoined()}
                            fallback={
                              <Show
                                when={pv().isVoice && pv().channelId && !inTargetVoiceRoom()}
                                fallback={
                                  <button
                                    type="button"
                                    class="dialog-primary"
                                    disabled={submitting()}
                                    onClick={() => void handleJump(false)}
                                  >
                                    {pv().channelId && pv().channelKind === "text"
                                      ? "前往频道"
                                      : `打开${noun()}`}
                                  </button>
                                }
                              >
                                <button
                                  type="button"
                                  class="dialog-cancel"
                                  disabled={submitting()}
                                  onClick={() => void handleJump(false)}
                                >
                                  {`打开${noun()}`}
                                </button>
                                <button
                                  type="button"
                                  class="dialog-primary"
                                  disabled={submitting()}
                                  onClick={() => void handleJump(true)}
                                >
                                  {submitting() ? "连接中" : "进入语音频道"}
                                </button>
                              </Show>
                            }
                          >
                            <button
                              type="button"
                              class="dialog-primary"
                              disabled={submitting()}
                              onClick={() => void handleAccept()}
                            >
                              {submitting() ? "加入中" : "接受邀请"}
                            </button>
                          </Show>
                        </Show>
                      </Show>
                    </div>
                  </div>
                </Show>
              )}
            </Show>
          </Show>
        </Show>
      </div>
    </Modal>
  );
}
