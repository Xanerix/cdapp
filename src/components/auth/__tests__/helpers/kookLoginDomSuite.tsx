import { expect } from "bun:test";
import { render } from "solid-js/web";
import { calls, hold, pending, release, setAuto, settle } from "../../../../stores/__tests__/helpers/sessionFixture";
import { session, setSession } from "../../../../stores/session";
import Login from "../../Login";

// Runs in the same isolated Solid DOM process as qrLoginDomSuite.
export async function runKookLoginDomSuite() {
  hold.clear();
  pending.length = 0;
  calls.length = 0;
  setAuto({});
  for (const cmd of ["login_qr_code", "login_qr_poll", "kook_send_sms", "kook_login_sms", "kook_login_password"]) {
    hold.add(cmd);
  }
  const host = document.createElement("div");
  document.body.append(host);
  const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
  const input = (selector: string) => host.querySelector<HTMLInputElement>(selector)!;
  const text = (selector: string) => host.querySelector(selector)?.textContent;
  const enter = (selector: string, value: string) => {
    const el = input(selector);
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const args = (cmd: string) => calls.filter((c) => c.cmd === cmd).map((c) => c.args);
  const fail = (cmd: string, message: string) =>
    release(cmd, Promise.reject(JSON.stringify({ kind: "local", message })));
  const reset = () => setSession({
    phase: "login", loginTarget: "kook", me: null,
    oopz: { uid: "o1", pid: "1001", name: "other", avatar: "" }, notice: null, error: null,
  });
  reset();
  const dispose = render(() => <Login />, host);
  try {
    await settle();
    expect([...host.querySelectorAll('[role="tab"]')].map((el) => el.textContent)).toEqual([
      "扫码登录", "验证码登录", "密码登录",
    ]);
    expect(button("#kook-tab-qr").getAttribute("aria-selected")).toBe("true");
    release("login_qr_code", "test-qr");
    for (let i = 0; i < 30 && !pending.some((p) => p.cmd === "login_qr_poll"); i++) await settle();
    button("#kook-tab-qr").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement?.id).toBe("kook-tab-sms");
    expect(host.querySelector(".qr-pane")).toBeNull();
    expect(args("login_qr_cancel")).toEqual([{ content: "test-qr" }]);
    release("login_qr_poll", { status: "confirmed", me: { id: "stale" } });
    await settle();
    expect(session.me).toBeNull();
    expect(args("login_qr_confirm")).toHaveLength(0);

    enter("#kook-phone", "+86 100-0000-0000");
    expect(input("#kook-phone").value).toBe("10000000000");
    button(".code-btn").click();
    expect(text('[role="alert"]')).toContain("同意");
    expect(args("kook_send_sms")).toHaveLength(0);
    input(".kook-agreement input").click();
    button(".code-btn").click();
    expect(args("kook_send_sms")).toEqual([{ number: "10000000000", countryCode: "+86", agreed: true }]);
    expect(button(".back-btn").disabled).toBe(true);
    expect(button("#kook-tab-password").disabled).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(host.querySelector("#kook-phone")).not.toBeNull();
    fail("kook_send_sms", "已取消");
    await settle();
    expect(text('[role="alert"]')).toBe("");
    expect(button(".back-btn").disabled).toBe(false);
    expect(button(".code-btn").disabled).toBe(false);
    button(".code-btn").click();
    button(".code-btn").click();
    expect(args("kook_send_sms")).toHaveLength(2);
    release("kook_send_sms", null);
    await settle();
    expect(button(".code-btn").disabled).toBe(true);
    expect(text(".code-btn")).toContain("秒");
    enter("#kook-code", "123");
    button('[type="submit"]').click();
    expect(args("kook_login_sms")).toHaveLength(0);
    button("#kook-tab-password").click();
    expect(input("#kook-phone").value).toBe("10000000000");
    enter("#kook-password", "  fake pass  ");
    button(".pw-toggle").click();
    expect(input("#kook-password").type).toBe("text");
    button("#kook-tab-sms").click();
    expect(input("#kook-code").value).toBe("");
    expect(button(".code-btn").disabled).toBe(true);
    button("#kook-tab-password").click();
    expect(input("#kook-password").type).toBe("password");
    expect(input("#kook-password").value).toBe("");
    enter("#kook-password", "  fake pass  ");
    button(".pw-toggle").click();
    button('[type="submit"]').click();
    expect(args("kook_login_password")).toEqual([{
      number: "10000000000", countryCode: "+86", agreed: true, password: "  fake pass  ",
    }]);
    expect(input("#kook-password").type).toBe("password");
    fail("kook_login_password", "手机号或密码错误");
    await settle();
    expect(session.me).toBeNull();
    expect(session.oopz?.uid).toBe("o1");
    expect(text('[role="alert"]')).toBe("手机号或密码错误");
    enter("#kook-password", "corrected");
    expect(text('[role="alert"]')).toBe("");
    button('[type="submit"]').click();
    expect(args("kook_login_password").pop()?.password).toBe("corrected");
    release("kook_login_password", { id: "k1", username: "user1", identify_num: "01" });
    await settle();
    expect(session.me?.id).toBe("k1");
    expect(session.oopz?.uid).toBe("o1");
    expect(host.querySelector(".hub-card-list")).not.toBeNull();
    expect(host.querySelector("#kook-password")).toBeNull();
  } finally {
    dispose();
  }

  reset();
  const disposeSms = render(() => <Login />, host);
  try {
    await settle();
    button("#kook-tab-sms").click();
    release("login_qr_code", "late-qr");
    await settle();
    expect(args("login_qr_cancel").pop()).toEqual({ content: "late-qr" });
    expect(button(".code-btn").disabled).toBe(true);
    expect(input("#kook-phone").value).toBe("");
    expect(input(".kook-agreement input").checked).toBe(false);
    enter("#kook-phone", "10000000000");
    enter("#kook-code", "00 1234");
    input(".kook-agreement input").click();
    button('[type="submit"]').click();
    expect(args("kook_login_sms")).toEqual([
      { number: "10000000000", countryCode: "+86", code: "001234", agreed: true },
    ]);
    release("kook_login_sms", { id: "k2", username: "user2" });
    await settle();
    expect(session.me?.id).toBe("k2");
    expect(session.oopz?.uid).toBe("o1");
    expect(args("me")).toHaveLength(0);
  } finally {
    disposeSms();
    host.remove();
    hold.clear();
    pending.length = 0;
    setAuto({});
  }
}
