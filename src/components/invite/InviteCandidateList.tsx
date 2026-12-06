import { For, Show } from "solid-js";
import Search from "lucide-solid/icons/search";
import X from "lucide-solid/icons/x";
import type { Platform } from "../../lib/api";
import Avatar from "../common/Avatar";

export type InviteCandidate = {
  id: string;
  name: string;
  subLabel: string;
  avatar: string;
  online: boolean;
};

export type SendStatus = "idle" | "sending" | "sent" | "failed";

export default function InviteCandidateList(p: {
  platform: Platform;
  search: string;
  onSearch: (v: string) => void;
  oopzTab?: "friends" | "dms";
  onOopzTab?: (tab: "friends" | "dms") => void;
  items: InviteCandidate[];
  loading: boolean;
  error: string | null;
  onRetryLoad: () => void;
  sendStates: Record<string, SendStatus>;
  sendDisabled?: boolean;
  onSend: (userId: string) => void;
}) {
  return (
    <div class="inv-candidates">
      <Show when={p.platform === "oopz" && p.oopzTab && p.onOopzTab}>
        <div class="sub-tabs inv-tabs" role="tablist" aria-label="联系人列表">
          <button
            type="button"
            class="sub-tab"
            role="tab"
            aria-selected={p.oopzTab === "friends"}
            onClick={() => p.onOopzTab?.("friends")}
          >
            好友
          </button>
          <button
            type="button"
            class="sub-tab"
            role="tab"
            aria-selected={p.oopzTab === "dms"}
            onClick={() => p.onOopzTab?.("dms")}
          >
            私信
          </button>
        </div>
      </Show>

      <div class="cm-search-box inv-search">
        <Search size={15} />
        <input
          type="text"
          value={p.search}
          placeholder="搜索联系人"
          aria-label="搜索联系人"
          onInput={(e) => p.onSearch(e.currentTarget.value)}
        />
        <Show when={p.search}>
          <button
            type="button"
            class="icon-btn inv-search-clear"
            aria-label="清空搜索"
            data-tip="清空搜索"
            onClick={() => p.onSearch("")}
          >
            <X size={14} />
          </button>
        </Show>
      </div>

      <div class="inv-candidate-list">
        <Show
          when={!p.loading || p.items.length > 0}
          fallback={<div class="inv-empty">加载中</div>}
        >
          <Show
            when={!p.error || p.items.length > 0}
            fallback={
              <div class="inv-empty">
                <span>{p.error}</span>
                <button type="button" class="st-btn" onClick={p.onRetryLoad}>
                  重试
                </button>
              </div>
            }
          >
            <Show
              when={p.items.length > 0}
              fallback={
                <div class="inv-empty">
                  {p.search.trim() ? "没有匹配的联系人" : "暂无可邀请的联系人"}
                </div>
              }
            >
              <For each={p.items}>
                {(item) => {
                  const st = () => p.sendStates[item.id] ?? "idle";
                  const disabled = () =>
                    Boolean(p.sendDisabled) || st() === "sending" || st() === "sent";
                  const btnText = () =>
                    st() === "sending"
                      ? "发送中"
                      : st() === "sent"
                        ? "已发送"
                        : st() === "failed"
                          ? "重试"
                          : "邀请";
                  return (
                    <div class="inv-candidate-row">
                      <Avatar
                        user={{
                          id: item.id,
                          name: item.name,
                          avatar: item.avatar || undefined,
                          online: item.online,
                        }}
                        size={34}
                        status
                      />
                      <div class="inv-candidate-info">
                        <span class="inv-candidate-name">{item.name}</span>
                        <Show when={item.subLabel}>
                          <span class="inv-candidate-sub">{item.subLabel}</span>
                        </Show>
                      </div>
                      <button
                        type="button"
                        class={`st-btn inv-send-btn ${st() === "sent" ? "sent" : st() === "failed" ? "danger" : "brand"}`}
                        disabled={disabled()}
                        onClick={() => p.onSend(item.id)}
                      >
                        {btnText()}
                      </button>
                    </div>
                  );
                }}
              </For>
            </Show>
          </Show>
        </Show>
      </div>
    </div>
  );
}
