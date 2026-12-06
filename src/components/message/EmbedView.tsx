import { For, Match, Show, Switch, createEffect, createSignal, on, untrack } from "solid-js";
import Play from "lucide-solid/icons/play";
import type { Platform } from "../../lib/api";
import { durationText, type Embed, type InviteChannelKind } from "../../lib/content";
import { getCachedInvite, resolveInviteMeta } from "../../stores/inviteCache";
import { platformMeId } from "../../stores/session";
import { ArticleIcon, KookHash, VoiceIcon } from "../common/icons";
import { open } from "./Kmd";

function EmbedThumb(p: { src: string; alt: string; class: string }) {
  const [broken, setBroken] = createSignal(false);
  createEffect(on(() => p.src, () => setBroken(false), { defer: true }));
  return (
    <Show when={!broken()}>
      <img
        class={p.class}
        src={p.src}
        alt={p.alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    </Show>
  );
}

function LinkEmbed(p: { e: Extract<Embed, { t: "link" }> }) {
  return (
    <div class="embed-card embed-link" style={p.e.color ? { "--embed-accent": p.e.color } : undefined}>
      <div class="embed-body">
        <Show when={p.e.siteName}><div class="embed-site">{p.e.siteName}</div></Show>
        <a class="embed-title link" href={p.e.url} rel="noopener noreferrer" target="_blank" onClick={(ev) => open(ev, p.e.url)}>
          {p.e.title || p.e.url}
        </a>
        <Show when={p.e.description}><div class="embed-desc">{p.e.description}</div></Show>
      </div>
      <Show when={p.e.image}>{(img) => <EmbedThumb src={img()} alt={p.e.title} class="embed-link-img" />}</Show>
    </div>
  );
}

function BiliEmbed(p: { e: Extract<Embed, { t: "bili-video" }> }) {
  const dur = () => (p.e.duration > 0 ? durationText(p.e.duration) : "");
  return (
    <div class="embed-card embed-bili">
      <div class="embed-site">哔哩哔哩视频</div>
      <a class="embed-title link" href={p.e.url} rel="noopener noreferrer" target="_blank" onClick={(ev) => open(ev, p.e.url)}>
        {p.e.title || p.e.url}
      </a>
      <Show when={p.e.pic}>
        {(pic) => (
          <a class="embed-bili-cover" href={p.e.url} rel="noopener noreferrer" target="_blank" onClick={(ev) => open(ev, p.e.url)}>
            <EmbedThumb src={pic()} alt={p.e.title} class="embed-bili-img" />
            <span class="embed-bili-play" aria-hidden="true">
              <Play size={18} fill="currentColor" />
            </span>
            <Show when={dur()}><span class="embed-dur">{dur()}</span></Show>
          </a>
        )}
      </Show>
    </div>
  );
}

export function InviteEmbed(p: {
  platform?: Platform;
  code?: string;
  kind: string;
  name: string;
  channelName?: string;
  channelType?: InviteChannelKind;
  icon: string | null;
  url: string | null;
  expired: boolean;
  onlineCount?: number;
  memberCount?: number;
}) {
  createEffect(() => {
    const plat = p.platform;
    const code = p.code;
    if (plat && code && platformMeId(plat)) {
      untrack(() => {
        void resolveInviteMeta(plat, code);
      });
    }
  });

  const cached = () => (p.platform && p.code ? getCachedInvite(p.platform, p.code) : undefined);
  const expired = () => {
    const c = cached();
    return c ? c.expired : p.expired;
  };
  const name = () => cached()?.name || p.name;
  const icon = () => cached()?.icon ?? p.icon;
  const channelName = () => {
    const c = cached();
    return c?.valid ? c.channelName : (c?.channelName || p.channelName);
  };
  const channelType = () => {
    const c = cached();
    return c?.valid ? c.channelType : (c?.channelType ?? p.channelType);
  };
  const onlineCount = () => {
    const c = cached();
    return c?.valid ? (c.onlineCount ?? p.onlineCount) : p.onlineCount;
  };
  const memberCount = () => {
    const c = cached();
    return c?.valid ? (c.memberCount ?? p.memberCount) : p.memberCount;
  };

  const title = () => name() || (expired() ? "邀请已失效" : p.kind);
  const initial = () => (title().trim()[0] ?? "邀").toUpperCase();
  const [iconBroken, setIconBroken] = createSignal(false);
  createEffect(on(icon, () => setIconBroken(false), { defer: true }));
  return (
    <div class={`embed-card embed-invite ${expired() ? "expired" : ""}`}>
      <div class="embed-invite-icon">
        <Show when={icon() && !iconBroken()} fallback={<span>{initial()}</span>}>
          <img src={icon()!} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setIconBroken(true)} />
        </Show>
      </div>
      <div class="embed-invite-body">
        <div class="embed-site">{p.kind}</div>
        <div class="embed-invite-name">{title()}</div>
        <Show when={channelName()}>
          {(ch) => (
            <div class="embed-site embed-invite-channel">
              <span class="inv-channel-icon" aria-hidden="true">
                <Switch fallback={<KookHash size={13} />}>
                  <Match when={channelType() === "voice"}><VoiceIcon size={13} /></Match>
                  <Match when={channelType() === "article"}><ArticleIcon size={13} /></Match>
                </Switch>
              </span>
              <span>{ch()}</span>
            </div>
          )}
        </Show>
        <div class="embed-invite-meta">
          <Show when={expired()}><span class="embed-badge expired">已过期</span></Show>
          <Show when={!expired() && onlineCount() !== undefined}><span>{onlineCount()} 人在线</span></Show>
          <Show when={!expired() && memberCount() !== undefined}><span>{memberCount()} 位成员</span></Show>
        </div>
      </div>
      <Show when={!expired() && p.url}>
        {(u) => (
          <a class="card-btn card-btn-primary embed-invite-btn" href={u()} rel="noopener noreferrer" target="_blank" onClick={(ev) => open(ev, u())}>
            查看邀请
          </a>
        )}
      </Show>
    </div>
  );
}

export default function EmbedView(p: { embeds: Embed[] }) {
  return (
    <div class="msg-embeds">
      <For each={p.embeds}>
        {(e) => (
          <Switch>
            <Match when={e.t === "link" && e}>{(x) => <LinkEmbed e={x()} />}</Match>
            <Match when={e.t === "bili-video" && e}>{(x) => <BiliEmbed e={x()} />}</Match>
            <Match when={e.t === "kook-invite" && e}>
              {(x) => (
                <InviteEmbed
                  platform="kook"
                  code={x().code}
                  kind="服务器邀请"
                  name={x().name}
                  channelName={x().channelName}
                  channelType={x().channelType}
                  icon={x().icon}
                  url={x().url}
                  expired={x().expired}
                  onlineCount={x().onlineCount}
                  memberCount={x().memberCount}
                />
              )}
            </Match>
            <Match when={e.t === "oopz-invite" && e}>
              {(x) => (
                <InviteEmbed
                  platform="oopz"
                  code={x().code}
                  kind="域邀请"
                  name={x().name}
                  channelName={x().channelName}
                  channelType={x().channelType}
                  icon={x().avatar}
                  url={x().url}
                  expired={x().expired}
                  onlineCount={x().onlineCount}
                  memberCount={x().memberCount}
                />
              )}
            </Match>
          </Switch>
        )}
      </For>
    </div>
  );
}
