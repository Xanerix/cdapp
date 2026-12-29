import { Match, Show, Switch, createSignal, onCleanup, onMount } from "solid-js";
import { isTauri } from "@tauri-apps/api/core";
import ArrowLeft from "lucide-solid/icons/arrow-left";
import ChevronRight from "lucide-solid/icons/chevron-right";
import MessageSquareText from "lucide-solid/icons/message-square-text";
import Smartphone from "lucide-solid/icons/smartphone";
import KookLogin from "../../src/components/auth/KookLogin";
import OopzLogin, { createOopzCtrl } from "../../src/components/auth/OopzLogin";
import type { Platform } from "../../src/lib/api";
import { boot, enterWorkspace, session, setSession, skipRestore } from "../../src/stores/session";
import { Scene } from "./parts";
import { connected } from "./session";

export const hasBridge = () => isTauri() && "__TAURI_INTERNALS__" in window;

export function Gate() {
  return <Switch>
    <Match when={!hasBridge()}>
      <div class="center"><Brand /><h2>请在 Android 应用中打开</h2><p>登录和消息收发需要设备上的 cdapp 服务。</p></div>
    </Match>
    <Match when={session.phase === "restore_failed"}>
      <div class="center">
        <Brand /><h2>暂时无法恢复登录</h2><p role="alert">{session.error}</p>
        <button class="btn-primary" onClick={() => void boot()}>重新连接</button>
        <button class="link" onClick={skipRestore}>返回登录页</button>
      </div>
    </Match>
    <Match when={session.phase === "login"}><Login /></Match>
    <Match when={true}><div class="center" role="status"><Brand /><p>正在恢复登录…</p></div></Match>
  </Switch>;
}

function Brand() {
  return <div class="brand"><img class="logo" width="42" height="42" src="/icon.svg" alt="" />cdapp</div>;
}

function Login() {
  const [provider, setProvider] = createSignal<Platform | null>(session.loginTarget);
  const [confirming, setConfirming] = createSignal(false);
  const [leaving, setLeaving] = createSignal(false);
  let mounted = true;
  const busy = (): boolean => confirming() || oopz.busy() || leaving();

  const push = () => window.history.pushState({ login: true }, "");
  function choose(p: Platform) {
    if (busy()) return;
    push();
    setProvider(p);
  }
  function success() {
    if (!mounted) return;
    setLeaving(true);
    window.history.back();
  }
  const oopz = createOopzCtrl({
    isMounted: () => mounted,
    isActive: () => provider() === "oopz",
    isFocusBusy: busy,
    onSuccess: success,
  });
  function back() {
    if (!provider()) return;
    if (busy() && !leaving()) {
      push();
      return;
    }
    if (connected().length) {
      void enterWorkspace();
    } else {
      oopz.switchOopzMode("sms");
      oopz.setPassword("");
      oopz.setCode("");
      oopz.setPhone("");
      oopz.setShowPwd(false);
      setSession("loginTarget", null);
      setProvider(null);
      setLeaving(false);
    }
  }

  onMount(() => {
    if (provider()) push();
    // Returning from "add account" should keep the profile. A fresh login opens channels.
    else if (!connected().length && window.history.state?.tab === "profile") window.history.back();
    window.addEventListener("popstate", back);
  });
  onCleanup(() => {
    mounted = false;
    oopz.dispose();
    window.removeEventListener("popstate", back);
  });

  return <div class="login scroll">
    <Show when={provider()} fallback={
      <div class="welcome">
        <section class="horizon"><Scene /><Brand /></section>
        <div class="signin">
          <h1>登录 cdapp</h1>
          <p>选择一个平台，登录后可以在「我的」中添加另一个账号。</p>
          <button class="provider" onClick={() => choose("kook")}>
            <span class="method"><MessageSquareText /></span><div class="grow"><strong>KOOK</strong><p>手机号验证码或密码</p></div><ChevronRight />
          </button>
          <button class="provider" onClick={() => choose("oopz")}>
            <span class="method purple"><Smartphone /></span><div class="grow"><strong>OOPZ</strong><p>手机号验证码或密码</p></div><ChevronRight />
          </button>
          <Show when={session.notice}><p role="alert">KOOK · {session.notice}</p></Show>
          <Show when={session.oopzNotice}><p role="alert">OOPZ · {session.oopzNotice}</p></Show>
          <Show when={session.error}><p role="alert">{session.error}</p></Show>
          <Show when={connected().length}><button class="link" onClick={() => void enterWorkspace()}>返回频道</button></Show>
        </div>
      </div>
    }>
      {p => <div class="login-detail">
        <header class="topbar">
          <button class="tool" disabled={busy()} aria-label="返回" onClick={() => window.history.back()}><ArrowLeft /></button>
          <h2>{p().toUpperCase()} 登录</h2>
        </header>
        <div class="signin">
          <Show when={p() === "kook"} fallback={<OopzLogin ctrl={oopz} />}>
            <KookLogin onConfirming={setConfirming} onSuccess={success} />
          </Show>
        </div>
      </div>}
    </Show>
  </div>;
}
