import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import ArrowLeft from "lucide-solid/icons/arrow-left";
import { api, errorText, type KookInviteItem, type KookInviteeItem } from "../../lib/api";
import { formatInviteDate } from "../../lib/inviteFormat";

const STATUS_FILTERS: ReadonlyArray<{ value: number | null; label: string }> = [
  { value: null, label: "全部" },
  { value: 0, label: "未退出" },
  { value: 254, label: "已退出" },
];

export default function KookInviteesPanel(p: {
  invite: KookInviteItem;
  onBack: () => void;
}) {
  const [statusFilter, setStatusFilter] = createSignal<number | null>(null);
  const [items, setItems] = createSignal<KookInviteeItem[]>([]);
  const [page, setPage] = createSignal(1);
  const [pageTotal, setPageTotal] = createSignal(0);
  const [counts, setCounts] = createSignal({ count: 0, keep: 0, loss: 0 });
  const [loading, setLoading] = createSignal(true);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  let backBtnRef: HTMLButtonElement | undefined;
  let alive = true;
  let reqSeq = 0;
  onMount(() => {
    queueMicrotask(() => backBtnRef?.focus());
  });
  onCleanup(() => {
    alive = false;
  });

  const fetchPage = async (targetPage: number, st: number | null, append: boolean) => {
    const seq = ++reqSeq;
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await api.kookInviteInvitees(
        p.invite.urlCode,
        p.invite.guildId,
        targetPage,
        st,
      );
      if (!alive || seq !== reqSeq) return;
      setItems((prev) => (append ? [...prev, ...res.items] : res.items));
      setPage(res.page);
      setPageTotal(res.pageTotal);
      setCounts({
        count: res.count,
        keep: res.keepCount,
        loss: res.lossCount,
      });
    } catch (e) {
      if (alive && seq === reqSeq) setError(errorText(e));
    } finally {
      if (alive && seq === reqSeq) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  createEffect(() => {
    const st = statusFilter();
    void fetchPage(1, st, false);
  });

  const hasMore = () => page() < pageTotal();

  return (
    <div class="inv-invitees-view">
      <div class="inv-sub-bar">
        <button ref={backBtnRef} type="button" class="back-btn" onClick={p.onBack}>
          <ArrowLeft size={15} />
          <span>返回列表</span>
        </button>
        <span class="inv-code-chip">{p.invite.urlCode}</span>
      </div>

      <div class="inv-filter-row">
        <div class="cm-mini-tabs" role="tablist" aria-label="成员状态筛选">
          <For each={STATUS_FILTERS}>
            {(f) => (
              <button
                type="button"
                class="cm-mini-tab"
                role="tab"
                aria-selected={statusFilter() === f.value}
                onClick={() => setStatusFilter(f.value)}
              >
                {f.label}
              </button>
            )}
          </For>
        </div>
        <div class="inv-summary-chips">
          <span class="inv-meta-tag">受邀成功 {counts().count} 人</span>
          <span class="inv-meta-tag">仍在服务器 {counts().keep} 人</span>
          <span class="inv-meta-tag">已退出 {counts().loss} 人</span>
        </div>
      </div>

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
                onClick={() => void fetchPage(1, statusFilter(), false)}
              >
                重试
              </button>
            </div>
          }
        >
          <Show
            when={items().length > 0}
            fallback={<div class="cm-state-box cm-muted">暂无受邀用户记录</div>}
          >
            <div class="inv-table-wrap">
              <div class="inv-detail-head">
                <span>用户名</span>
                <span>状态</span>
                <span>受邀加入时间</span>
                <span>最后活跃时间</span>
              </div>
              <div class="inv-table-body">
                <For each={items()}>
                  {(row) => (
                    <div class="inv-detail-row">
                      <span class="inv-cell-ellipsis">{row.showName || "未知用户"}</span>
                      <span class={row.status === 0 ? "inv-status-in" : "inv-status-out"}>
                        {row.status === 0 ? "未退出" : "已退出"}
                      </span>
                      <span class="inv-cell-num">{formatInviteDate(row.joinedTime)}</span>
                      <span class="inv-cell-num">
                        {row.activeTime > 0 ? formatInviteDate(row.activeTime) : "-"}
                      </span>
                    </div>
                  )}
                </For>
                <Show when={hasMore()}>
                  <div class="inv-more-row">
                    <button
                      type="button"
                      class="st-btn"
                      disabled={loadingMore()}
                      onClick={() => void fetchPage(page() + 1, statusFilter(), true)}
                    >
                      {loadingMore() ? "加载中" : "加载更多"}
                    </button>
                  </div>
                </Show>
              </div>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  );
}
