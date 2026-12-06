import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { api, errorText, type Platform } from "../../lib/api";
import { sendOopzDirectInvite } from "../../stores/invite";
import { session } from "../../stores/session";
import { isUserLocallyKnownInGuild } from "../../stores/userCard";
import GuildIcon from "../common/GuildIcon";
import type { SendStatus } from "./InviteCandidateList";

type InvitableEntry = {
  id: string;
  name: string;
  icon?: string;
};

export default function UserCardInvitePicker(p: {
  platform: Platform;
  userId: string;
  contextGuildId: string | null;
}) {
  const [kookList, setKookList] = createSignal<InvitableEntry[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [sendStates, setSendStates] = createSignal<Record<string, SendStatus>>({});
  const [sendErr, setSendErr] = createSignal<string | null>(null);

  let alive = true;
  let reqSeq = 0;
  onCleanup(() => {
    alive = false;
  });

  const loadKookGuilds = async () => {
    const seq = ++reqSeq;
    setLoading(true);
    setError(null);
    try {
      const list = await api.kookInvitableGuilds();
      if (!alive || seq !== reqSeq) return;
      setKookList(
        list.map((g) => ({
          id: g.id,
          name: g.name,
          icon: g.icon || undefined,
        })),
      );
    } catch (e) {
      if (alive && seq === reqSeq) setError(errorText(e));
    } finally {
      if (alive && seq === reqSeq) setLoading(false);
    }
  };

  createEffect(
    on(
      () => [p.platform, p.userId],
      () => {
        setSendStates({});
        setSendErr(null);
        setError(null);
        if (p.platform === "kook") void loadKookGuilds();
        else setLoading(false);
      },
    ),
  );

  const entries = createMemo<InvitableEntry[]>(() => {
    if (p.platform === "oopz") {
      return session.guilds
        .filter((g) => g.platform === "oopz")
        .map((g) => ({ id: g.id, name: g.name, icon: g.icon }));
    }
    return kookList();
  });

  const isAlreadyInTarget = (guildId: string): boolean =>
    isUserLocallyKnownInGuild(p.userId, guildId);

  const handleInvite = async (guildId: string) => {
    const cur = sendStates()[guildId];
    if (cur === "sending" || cur === "sent") return;
    setSendErr(null);
    setSendStates((prev) => ({ ...prev, [guildId]: "sending" }));
    try {
      if (p.platform === "oopz") {
        await sendOopzDirectInvite(guildId, p.userId);
      } else {
        await api.kookInviteSend({
          guildId,
          targetId: p.userId,
          contextGuildId: p.contextGuildId ?? undefined,
        });
      }
      if (alive) setSendStates((prev) => ({ ...prev, [guildId]: "sent" }));
    } catch (e) {
      if (alive) {
        setSendStates((prev) => ({ ...prev, [guildId]: "failed" }));
        setSendErr(errorText(e));
      }
    }
  };

  return (
    <div class="user-card-section uc-invite-section">
      <div class="user-card-label">
        {p.platform === "oopz" ? "选择要邀请加入的域" : "选择要邀请加入的服务器"}
      </div>
      <Show when={!loading()} fallback={<div class="user-card-note">加载中</div>}>
        <Show
          when={!error()}
          fallback={
            <div class="user-card-error" role="alert">
              <span>{error()}</span>
              <button
                type="button"
                class="user-card-retry"
                onClick={() => {
                  if (p.platform === "kook") void loadKookGuilds();
                  else setError(null);
                }}
              >
                重试
              </button>
            </div>
          }
        >
          <Show
            when={entries().length > 0}
            fallback={
              <div class="user-card-note">
                {p.platform === "oopz" ? "暂无可邀请的域" : "暂无可邀请的服务器"}
              </div>
            }
          >
            <div class="uc-invite-list">
              <For each={entries()}>
                {(g) => {
                  const inGuild = () => isAlreadyInTarget(g.id);
                  const st = () => sendStates()[g.id] ?? "idle";
                  const disabled = () =>
                    inGuild() || st() === "sending" || st() === "sent";
                  const label = () =>
                    inGuild()
                      ? p.platform === "oopz"
                        ? "已在域内"
                        : "已在服内"
                      : st() === "sending"
                        ? "发送中"
                        : st() === "sent"
                          ? "已发送"
                          : st() === "failed"
                            ? "重试"
                            : "邀请";
                  return (
                    <div class="uc-invite-row">
                      <GuildIcon name={g.name} icon={g.icon} size={28} />
                      <span class="uc-invite-name">{g.name}</span>
                      <button
                        type="button"
                        class={`st-btn uc-invite-send ${st() === "sent" || inGuild() ? "sent" : st() === "failed" ? "danger" : "brand"}`}
                        disabled={disabled()}
                        onClick={() => void handleInvite(g.id)}
                      >
                        {label()}
                      </button>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </Show>
      <Show when={sendErr()}>
        {(err) => <div class="uc-invite-err">{err()}</div>}
      </Show>
    </div>
  );
}
