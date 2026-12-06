import { For, Match, Show, Switch, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import Check from "lucide-solid/icons/check";
import Copy from "lucide-solid/icons/copy";
import Search from "lucide-solid/icons/search";
import Trash from "lucide-solid/icons/trash";
import Users from "lucide-solid/icons/users";
import X from "lucide-solid/icons/x";
import { api, errorText, type KookInviteItem } from "../../lib/api";
import {
  formatInviteExpireCountdown,
  formatInviteUsage,
} from "../../lib/inviteFormat";
import { markInviteExpired } from "../../stores/inviteCache";
import { channelById } from "../../stores/session";
import Avatar from "../common/Avatar";
import { ArticleIcon, KookHash, VoiceIcon } from "../common/icons";
import Modal from "../common/Modal";
import KookInviteesPanel from "./KookInviteesPanel";

export default function KookInviteManageModal(p: {
  guildId: string;
  guildName: string;
  onClose: () => void;
}) {
  const [items, setItems] = createSignal<KookInviteItem[]>([]);
  const [page, setPage] = createSignal(1);
  const [pageTotal, setPageTotal] = createSignal(1);
  const [inviteesStartTime, setInviteesStartTime] = createSignal(0);
  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [keyword, setKeyword] = createSignal("");
  const [now, setNow] = createSignal(Date.now());
  const [copiedCode, setCopiedCode] = createSignal("");
  const [revokingCode, setRevokingCode] = createSignal("");
  const [detailTarget, setDetailTarget] = createSignal<KookInviteItem | null>(null);

  let dialogRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  let alive = true;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const tickTimer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => {
    alive = false;
    clearTimeout(copyTimer);
    clearInterval(tickTimer);
  });

  const fetchList = async (targetPage: number, append: boolean) => {
    const guildId = p.guildId;
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await api.kookInviteList(guildId, targetPage);
      if (!alive) return;
      setItems((prev) => (append ? [...prev, ...res.items] : res.items));
      setPage(res.page);
      setPageTotal(res.pageTotal);
      setInviteesStartTime(res.inviteesStartTime);
    } catch (e) {
      if (alive) setError(errorText(e));
    } finally {
      if (alive) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  onMount(() => {
    void fetchList(1, false);
  });

  const filteredItems = createMemo(() => {
    const q = keyword().trim().toLowerCase();
    if (!q) return items();
    return items().filter((it) => {
      const uName = (it.user.nickname || it.user.username || "").toLowerCase();
      const rawUser = (it.user.username || "").toLowerCase();
      const idNum = (it.user.identifyNum || "").toLowerCase();
      const ch = (it.channelName || it.guildName || "").toLowerCase();
      const code = it.urlCode.toLowerCase();
      return (
        uName.includes(q) ||
        rawUser.includes(q) ||
        idNum.includes(q) ||
        ch.includes(q) ||
        code.includes(q)
      );
    });
  });

  const handleCopy = async (item: KookInviteItem) => {
    try {
      await navigator.clipboard.writeText(item.url);
      setCopiedCode(item.urlCode);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        if (alive) setCopiedCode("");
      }, 2000);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const handleRevoke = async (item: KookInviteItem) => {
    if (item.status === 255 || revokingCode()) return;
    const guildId = item.guildId || p.guildId;
    setRevokingCode(item.urlCode);
    setError(null);
    try {
      await api.kookInviteDelete(
        item.urlCode,
        guildId,
        item.channelId || undefined,
      );
      markInviteExpired("kook", item.urlCode);
      if (!alive) return;
      setItems((prev) =>
        prev.map((x) => (x.urlCode === item.urlCode ? { ...x, status: 255 } : x)),
      );
    } catch (e) {
      if (alive) setError(errorText(e));
    } finally {
      if (alive) setRevokingCode("");
    }
  };

  const closeDetail = () => {
    const code = detailTarget()?.urlCode;
    setDetailTarget(null);
    queueMicrotask(() => {
      const btn = code
        ? Array.from(
            dialogRef?.querySelectorAll<HTMLButtonElement>("button[data-detail-code]") ?? [],
          ).find((b) => b.dataset.detailCode === code)
        : undefined;
      (btn ?? searchInputRef)?.focus();
    });
  };

  const hasMore = () => page() < pageTotal();

  return (
    <Modal
      onClose={p.onClose}
      onEscape={() => {
        if (!detailTarget()) return false;
        closeDetail();
        return true;
      }}
      dismissOutside
      labelledby="inv-manage-title"
    >
      <div ref={dialogRef} class="dialog cm-dialog inv-manage-dialog">
        <div class="inv-head">
          <div class="inv-head-text">
            <h3 id="inv-manage-title">
              {detailTarget() ? "受邀用户明细" : "邀请管理"}
            </h3>
            <Show when={p.guildName}>
              <div class="inv-channel-sub">
                <span>{p.guildName}</span>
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
          when={!detailTarget()}
          fallback={<KookInviteesPanel invite={detailTarget()!} onBack={closeDetail} />}
        >
          <div class="cm-search-box inv-manage-search">
            <Search size={15} />
            <input
              ref={searchInputRef}
              type="text"
              value={keyword()}
              placeholder="搜索邀请链接"
              aria-label="搜索邀请链接"
              onInput={(e) => setKeyword(e.currentTarget.value)}
            />
            <Show when={keyword()}>
              <button
                type="button"
                class="icon-btn inv-search-clear"
                aria-label="清空搜索"
                data-tip="清空搜索"
                onClick={() => setKeyword("")}
              >
                <X size={14} />
              </button>
            </Show>
          </div>

          <Show when={error() && items().length > 0}>
            {(err) => <p class="dialog-error">{err()}</p>}
          </Show>

          <Show
            when={!loading()}
            fallback={<div class="cm-state-box cm-muted">加载中</div>}
          >
            <Show
              when={!error() || items().length > 0}
              fallback={
                <div class="cm-state-box">
                  <p class="dialog-error">{error()}</p>
                  <button
                    type="button"
                    class="st-btn"
                    onClick={() => void fetchList(1, false)}
                  >
                    重试
                  </button>
                </div>
              }
            >
              <Show
                when={filteredItems().length > 0}
                fallback={
                  <div class="cm-state-box cm-muted">
                    {keyword().trim() ? "没有匹配的邀请链接" : "当前暂无邀请链接"}
                  </div>
                }
              >
                <div class="inv-table-wrap">
                  <div class="inv-manage-head">
                    <span>邀请人</span>
                    <span>邀请码</span>
                    <span>使用次数</span>
                    <span>剩余时间</span>
                    <span>受邀人数</span>
                    <span>操作</span>
                  </div>
                  <div class="inv-table-body">
                    <For each={filteredItems()}>
                      {(item) => {
                        const isRevoked = () => item.status === 255;
                        const isExpired = () =>
                          !isRevoked() && item.expireTime > 0 && item.expireTime <= now();
                        const isExhausted = () =>
                          !isRevoked() && item.remainingTimes === 0 && item.usingTimes > 0;
                        const inactive = () => isRevoked() || isExpired() || isExhausted();
                        const chHit = () =>
                          item.channelId ? channelById(item.channelId)?.channel : undefined;
                        const isVoiceRow = () =>
                          item.inviteType === 2 || chHit()?.type === "voice";
                        const isArticleRow = () =>
                          item.inviteType === 4 || Boolean(chHit()?.article);
                        const userDisplay = () =>
                          item.user.nickname || item.user.username || "未知用户";
                        const inviteesText = () =>
                          item.createdAt < inviteesStartTime()
                            ? "-"
                            : item.inviteesCount > 99999
                              ? "99999+"
                              : String(item.inviteesCount);
                        return (
                          <div class={`inv-manage-row ${inactive() ? "inactive" : ""}`}>
                            <div class="inv-user-cell">
                              <Avatar
                                user={{
                                  id: item.user.id,
                                  name: userDisplay(),
                                  avatar: item.user.avatar || undefined,
                                  online: false,
                                }}
                                size={32}
                              />
                              <div class="inv-user-meta">
                                <div class="inv-user-line">
                                  <span class="inv-cell-ellipsis">{userDisplay()}</span>
                                  <Show when={item.user.identifyNum}>
                                    <span class="inv-user-tag">#{item.user.identifyNum}</span>
                                  </Show>
                                </div>
                                <div class="inv-target-line">
                                  <Show
                                    when={item.channelName}
                                    fallback={<span>{item.guildName || p.guildName}</span>}
                                  >
                                    <span class="inv-channel-icon" aria-hidden="true">
                                      <Switch fallback={<KookHash />}>
                                        <Match when={isVoiceRow()}><VoiceIcon /></Match>
                                        <Match when={isArticleRow()}><ArticleIcon /></Match>
                                      </Switch>
                                    </span>
                                    <span class="inv-cell-ellipsis">{item.channelName}</span>
                                  </Show>
                                </div>
                              </div>
                            </div>

                            <div class="inv-code-cell">
                              <span class="inv-code-mono">{item.urlCode}</span>
                              <Show when={isRevoked()}>
                                <span class="inv-badge-muted">已作废</span>
                              </Show>
                            </div>

                            <span class="inv-cell-num">
                              {formatInviteUsage(item.usingTimes, item.remainingTimes)}
                            </span>

                            <span class="inv-cell-num">
                              {formatInviteExpireCountdown(item.expireTime, item.status, now())}
                            </span>

                            <span class="inv-cell-num">{inviteesText()}</span>

                            <div class="inv-row-actions">
                              <button
                                type="button"
                                class="icon-btn"
                                disabled={inactive()}
                                data-tip={
                                  inactive()
                                    ? undefined
                                    : copiedCode() === item.urlCode
                                      ? "已复制"
                                      : "复制链接"
                                }
                                aria-label={copiedCode() === item.urlCode ? "已复制" : "复制链接"}
                                onClick={() => void handleCopy(item)}
                              >
                                <Show
                                  when={copiedCode() === item.urlCode}
                                  fallback={<Copy size={15} />}
                                >
                                  <Check size={15} />
                                </Show>
                              </button>
                              <button
                                type="button"
                                class="icon-btn"
                                data-detail-code={item.urlCode}
                                data-tip="受邀明细"
                                aria-label="受邀明细"
                                onClick={() => setDetailTarget(item)}
                              >
                                <Users size={15} />
                              </button>
                              <button
                                type="button"
                                class="icon-btn inv-danger-icon"
                                disabled={isRevoked() || revokingCode() === item.urlCode}
                                data-tip={
                                  isRevoked() || revokingCode() === item.urlCode
                                    ? undefined
                                    : "作废邀请"
                                }
                                aria-label="作废邀请"
                                onClick={() => void handleRevoke(item)}
                              >
                                <Trash size={15} />
                              </button>
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </div>
              </Show>
              <Show when={hasMore()}>
                <div class="inv-more-row">
                  <button
                    type="button"
                    class="st-btn"
                    disabled={loadingMore()}
                    onClick={() => void fetchList(page() + 1, true)}
                  >
                    {loadingMore() ? "加载中" : "加载更多"}
                  </button>
                </div>
              </Show>
            </Show>
          </Show>
        </Show>
      </div>
    </Modal>
  );
}
