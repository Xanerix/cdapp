import { For, Show, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import Eye from "lucide-solid/icons/eye";
import EyeOff from "lucide-solid/icons/eye-off";
import { errorKind, errorText, type Raw } from "../../lib/api";
import { loginKookComplete, session } from "../../stores/session";

const phoneMethods = [
  ["sms", "验证码登录"], ["password", "密码登录"],
] as const;
type Method = "qr" | typeof phoneMethods[number][0];
let retryAt = 0; // Preserve the cooldown when returning to the login page, never the number.
const remaining = () => Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));

export default function KookLogin(props: {
  onConfirming: (active: boolean) => void;
  onSuccess: () => void;
  // The caller supplies the optional QR tab and owns its polling lifecycle.
  scan?: { label: string; busy: () => boolean; render: () => JSX.Element };
}) {
  const methods: readonly (readonly [Method, string])[] = props.scan
    ? [["qr", props.scan.label], ...phoneMethods] : phoneMethods;
  const [method, setMethod] = createSignal<Method>(methods[0][0]);
  const [number, setNumber] = createSignal("");
  const [prefix, setPrefix] = createSignal("86");
  const [code, setCode] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [visible, setVisible] = createSignal(false);
  const [agreed, setAgreed] = createSignal(false);
  const [error, setError] = createSignal("");
  const [seconds, setSeconds] = createSignal(remaining());
  const [busy, setBusy] = createSignal<"verify" | "submit" | null>(null);
  const sms = () => method() === "sms";
  const locked = () => !!busy() || !!props.scan?.busy();
  let mounted = true;
  let timer: number | undefined;
  let phoneInput: HTMLInputElement | undefined;
  let codeInput: HTMLInputElement | undefined;
  let passInput: HTMLInputElement | undefined;
  let consent: HTMLInputElement | undefined;

  function pending(state: ReturnType<typeof busy>) {
    setBusy(state);
    props.onConfirming(!!state);
  }
  function countdown() {
    window.clearTimeout(timer);
    setSeconds(remaining());
    if (seconds() > 0) timer = window.setTimeout(countdown, 1000);
  }
  onMount(countdown);
  onCleanup(() => {
    mounted = false;
    window.clearTimeout(timer);
    props.onConfirming(false);
    setPassword("");
    setNumber("");
    setCode("");
  });

  function choose(next: Method) {
    if (locked() || method() === next) return;
    setError("");
    setVisible(false);
    setPassword("");
    setCode("");
    setMethod(next);
  }
  function navigate(e: KeyboardEvent, index: number) {
    if (locked()) return;
    const count = methods.length;
    const next = e.key === "ArrowRight" ? (index + 1) % count
      : e.key === "ArrowLeft" ? (index + count - 1) % count
      : e.key === "Home" ? 0 : e.key === "End" ? count - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    choose(methods[next][0]);
    document.getElementById("kook-tab-" + methods[next][0])?.focus();
  }
  function reject(message: string, input?: HTMLInputElement) {
    setError(message);
    input?.focus();
  }
  function validNumber() {
    if (!/^[1-9]\d{0,2}$/.test(prefix())) return false;
    return prefix() === "86" ? /^1\d{10}$/.test(number()) : /^\d{5,15}$/.test(number());
  }
  async function request(sendCode: boolean) {
    if (method() === "qr" || locked() || (sendCode && (!sms() || remaining() > 0))) return;
    if (!validNumber()) return reject("请输入正确的区号和手机号", phoneInput);
    if (!sendCode && sms() && !/^\d{6}$/.test(code())) return reject("请输入 6 位短信验证码", codeInput);
    if (!sendCode && !sms() && Array.from(password()).length < 6) return reject("请输入至少 6 位的 KOOK 密码", passInput);
    if (!agreed()) return reject("请先阅读并同意 KOOK 用户协议与隐私政策", consent);
    const base = { number: number(), countryCode: "+" + prefix(), agreed: agreed() };
    setError("");
    setVisible(false);
    pending(sendCode ? "verify" : "submit");
    try {
      if (sendCode) {
        await invoke<void>("kook_send_sms", base);
        retryAt = Date.now() + 60_000;
        if (mounted) {
          countdown();
          queueMicrotask(() => { if (mounted && sms()) codeInput?.focus(); });
        }
        return;
      }
      const me = sms()
        ? await invoke<Raw>("kook_login_sms", { ...base, code: code() })
        : await invoke<Raw>("kook_login_password", { ...base, password: password() });
      if (!mounted) return;
      setCode("");
      setPassword("");
      if (await loginKookComplete(me)) {
        if (mounted) props.onSuccess();
      } else if (mounted) setError(session.notice ?? "KOOK 登录失败，请重试");
    } catch (e) {
      if (!mounted || (errorKind(e) === "local" && errorText(e) === "已取消")) return;
      setError(errorText(e));
    } finally {
      if (mounted) pending(null);
    }
  }
  async function openPolicy(policy: "privacy" | "terms") {
    if (busy()) return;
    try { await invoke<void>("kook_open_policy", { policy }); }
    catch { if (mounted) setError("请前往 KOOK 官网查看用户协议和隐私政策"); }
  }
  return <div class="kook-login">
    <div class="sub-tabs" role="tablist" aria-label="KOOK 登录方式">
      <For each={methods}>{([id, label], index) =>
        <button id={"kook-tab-" + id} type="button" role="tab" class="sub-tab"
          aria-selected={method() === id} aria-controls="kook-panel"
          tabIndex={method() === id ? 0 : -1} onKeyDown={e => navigate(e, index())}
          disabled={locked()} onClick={() => choose(id)}>{label}</button>
      }</For>
    </div>
    <Show when={method() === "qr" && props.scan}>{scan =>
      <div id="kook-panel" role="tabpanel" aria-labelledby="kook-tab-qr">{scan().render()}</div>
    }</Show>
    <Show when={method() !== "qr"}>
      <form id="kook-panel" role="tabpanel" aria-labelledby={"kook-tab-" + method()} class="kook-form"
        onSubmit={e => { e.preventDefault(); void request(false); }} noValidate>
        <label class="field-label" for="kook-phone">手机号</label>
        <div class="phone-group">
          <label class="prefix">+
            <input type="tel" inputmode="numeric" aria-label="国家或地区区号" autocomplete="tel-country-code"
              value={prefix()} disabled={!!busy()} maxLength={4} onFocus={e => e.currentTarget.select()}
              onInput={e => {
                setPrefix(e.currentTarget.value = e.currentTarget.value.replace(/\D/g, "").slice(0, 3));
                setCode("");
                setError("");
              }} />
          </label>
          <input class="text-input" id="kook-phone" ref={phoneInput} type="tel" autocomplete="tel-national" inputmode="numeric"
            disabled={!!busy()} placeholder="请输入手机号" value={number()}
            onInput={e => {
              const value = e.currentTarget.value.trim().replace(/[()\s-]/g, "");
              const international = value.startsWith("+");
              const hasPrefix = !!prefix() && value.startsWith("+" + prefix());
              const local = hasPrefix ? value.slice(1 + prefix().length) : value;
              setNumber(e.currentTarget.value = local);
              setCode("");
              setError(international && !hasPrefix ? "请先选择匹配的区号，再输入手机号" : "");
            }} />
        </div>
        <Show when={sms()} fallback={
          <>
            <label class="field-label" for="kook-password">密码</label>
            <div class="pw-wrap">
              <input class="text-input" id="kook-password" ref={passInput} type={visible() ? "text" : "password"}
                autocomplete="current-password" placeholder="请输入 KOOK 密码" disabled={!!busy()}
                value={password()} onInput={e => { setPassword(e.currentTarget.value); setError(""); }} />
              <button type="button" class="pw-toggle" aria-label={visible() ? "隐藏密码" : "显示密码"}
                disabled={!!busy()} aria-pressed={visible()} onClick={() => setVisible(v => !v)}>
                {visible() ? <EyeOff /> : <Eye />}
              </button>
            </div>
          </>
        }>
          <label class="field-label" for="kook-code">短信验证码</label>
          <div class="input-row">
            <input class="text-input" id="kook-code" ref={codeInput} type="text" inputmode="numeric"
              autocomplete="one-time-code" placeholder="6 位验证码" disabled={!!busy()} value={code()}
              onInput={e => { setCode(e.currentTarget.value = e.currentTarget.value.replace(/\D/g, "").slice(0, 6)); setError(""); }} />
            <button class="code-btn" type="button" disabled={!!busy() || seconds() > 0} onClick={() => void request(true)}>
              {busy() === "verify" ? "验证中…" : seconds() > 0 ? seconds() + " 秒" : retryAt ? "重新获取" : "获取验证码"}
            </button>
          </div>
        </Show>
        <div class="kook-agreement">
          <label><input ref={consent} type="checkbox" checked={agreed()} disabled={!!busy()}
            onChange={e => { setAgreed(e.currentTarget.checked); setError(""); }} />我已阅读并同意</label>
          <button type="button" onClick={() => void openPolicy("terms")}>《用户协议》</button>
          和<button type="button" onClick={() => void openPolicy("privacy")}>《隐私政策》</button>
        </div>
        <Show when={sms() || props.scan}>
          <p class="signup-note">{sms() ? "未注册的手机号登录后会创建 KOOK 账号。" : "密码仅用于本次登录，cdapp 不会保存密码。"}</p>
        </Show>
        <p class="form-error" role="alert">{error()}</p>
        <button class="btn-primary full-btn" type="submit" disabled={!!busy()}>
          {busy() === "submit" ? "登录中…" : "登录"}
        </button>
      </form>
    </Show>
  </div>;
}
