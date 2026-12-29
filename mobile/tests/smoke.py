"""Exercise the built mobile UI against synthetic IPC, never against a live account."""

from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
MOCK = (ROOT / "tests/bridge.js").read_text(encoding="utf-8")
CAPABILITY = json.loads((ROOT / "src-tauri/permissions/chat.json").read_text(encoding="utf-8"))
ALLOWED = set(CAPABILITY["permission"][0]["commands"]["allow"]) | {
    "plugin:event|listen", "plugin:event|unlisten",
}


class LocalFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def tap(page, name):
    page.get_by_role("button", name=name, exact=True).first.tap()


def command(page, name):
    return page.evaluate("name => test.calls.filter(c => c.cmd === name).map(c => c.args)", name)


def click_tab(page, tab):
    page.locator(".bottomnav button").nth(tab).tap()


def send(page, text):
    page.locator("textarea").fill(text)
    tap(page, "发送")
    expect(page.locator("textarea")).to_have_value("")


def back(page):
    page.go_back()
    page.wait_for_timeout(80)


def phone_only(page):
    expect(page.get_by_role("tab")).to_have_text(["验证码登录", "密码登录"])
    expect(page.get_by_role("tab").first).to_have_attribute("aria-selected", "true")
    expect(page.locator(".login")).not_to_contain_text("扫码")


def check_width(page):
    overflow = page.evaluate("""() => [...document.querySelectorAll(
        'main,.topbar,.scroll,.channel,.feed,.composer,.sheet,.bottomnav,.signin,.setting,.info,.voice-row,.voice-panel,.voice-dock'
    )].filter(el=>el.scrollWidth > el.clientWidth+1).map(el=>el.className)""")
    assert not overflow, overflow


@contextmanager
def scenario(browser, url, title, config, size=(411, 864), theme="light"):
    issues = []
    page = browser.new_page(
        viewport={"width": size[0], "height": size[1]}, has_touch=True,
        is_mobile=True, color_scheme=theme, locale="zh-CN", service_workers="block",
    )
    page.set_default_timeout(4500)
    page.on("pageerror", lambda exc: issues.append(str(exc)))

    def block_external(route):
        if route.request.url.startswith(url):
            route.continue_()
        else:
            issues.append("Unexpected external resource")
            route.abort()

    page.route("**/*", block_external)
    page.add_init_script("window.testConfig = " + json.dumps(config) + ";\n" + MOCK)
    try:
        page.goto(url)
        page.locator("main").wait_for()
        yield page
        check_width(page)
        assert not page.evaluate("test.unsupported"), page.evaluate("test.unsupported")
        unexpected = set(page.evaluate("test.calls.map(x => x.cmd)")) - ALLOWED
        assert not unexpected, unexpected
        assert not issues, issues
        print("PASS", title)
    finally:
        page.close()


def login_checks(browser, url):
    with scenario(browser, url, "KOOK SMS consent, cancellation, cooldown and login", {}, (411, 529)) as p:
        p.locator(".provider").first.tap()
        phone_only(p)
        expect(p.locator("#kook-code")).to_be_visible()
        tap(p, "获取验证码")
        expect(p.get_by_role("alert")).to_contain_text("手机号")
        p.locator("#kook-phone").fill("+1 123 456 7890")
        tap(p, "获取验证码")
        expect(p.get_by_role("alert")).to_contain_text("区号")
        assert not command(p, "kook_send_sms")
        p.locator("#kook-phone").fill("+86 100 0000 0000")
        expect(p.locator("#kook-phone")).to_have_value("10000000000")
        tap(p, "获取验证码")
        expect(p.get_by_role("alert")).to_contain_text("同意")
        assert not command(p, "kook_send_sms")
        tap(p, "《用户协议》")
        tap(p, "《隐私政策》")
        assert command(p, "kook_open_policy") == [{"policy": "terms"}, {"policy": "privacy"}]
        p.get_by_role("checkbox").check()
        p.evaluate("test.cfg.cancelChallenge=true")
        tap(p, "获取验证码")
        expect(p.get_by_role("alert")).to_be_empty()
        expect(p.locator(".code-btn")).to_be_enabled()
        p.evaluate("test.cfg.cancelChallenge=false; test.cfg.holdChallenge=true")
        tap(p, "获取验证码")
        expect(p.locator("#kook-tab-password")).to_be_disabled()
        expect(p.locator(".code-btn")).to_be_disabled()
        p.evaluate("test.finishChallenge()")
        expect(p.locator(".code-btn")).to_contain_text("秒")
        assert len(command(p, "kook_send_sms")) == 2
        check_width(p)
        p.locator("#kook-code").fill("0002")
        tap(p, "登录")
        assert not command(p, "kook_login_sms")
        p.locator("#kook-code").fill("000234")
        tap(p, "登录")
        expect(p.locator(".hero")).to_contain_text("KOOK")
        assert command(p, "kook_login_sms") == [
            {"number": "10000000000", "code": "000234", "countryCode": "+86", "agreed": True}
        ]
        assert not command(p, "oopz_send_sms")
        p.locator(".channel").first.tap()
        send(p, "短信登录测试")
        assert command(p, "send_message")[0]["channelId"] == "channel-kook"

    with scenario(browser, url, "KOOK password, SMS switching and dual account entry",
                  {"restore": ["oopz"]}, (320, 568), "dark") as p:
        p.locator(".server").first.wait_for()
        click_tab(p, 2)
        p.locator(".setting button").first.tap()
        phone_only(p)
        p.locator("#kook-tab-password").tap()
        p.locator("#kook-phone").fill("10000000000")
        p.locator("#kook-password").fill("first-input")
        tap(p, "显示密码")
        expect(p.locator("#kook-password")).to_have_attribute("type", "text")
        p.locator("#kook-tab-sms").tap()
        expect(p.locator("#kook-code")).to_be_visible()
        expect(p.locator("#kook-phone")).to_have_value("10000000000")
        p.locator("#kook-tab-password").tap()
        expect(p.locator("#kook-password")).to_have_value("")
        expect(p.locator("#kook-password")).to_have_attribute("type", "password")
        p.locator("#kook-password").fill("short")
        p.get_by_role("checkbox").check()
        tap(p, "登录")
        assert not command(p, "kook_login_password")
        p.locator("#kook-password").fill("  test pass  ")
        p.evaluate("test.cfg.rejectLogin=true")
        tap(p, "登录")
        expect(p.get_by_role("alert")).to_contain_text("登录信息无效")
        check_width(p)
        p.evaluate("test.cfg.rejectLogin=false")
        tap(p, "登录")
        expect(p.locator(".profile")).to_contain_text("海盐")
        expect(p.locator(".profile")).to_contain_text("青柠")
        assert command(p, "kook_login_password")[-1]["password"] == "  test pass  "
        assert not command(p, "kook_send_sms")
        assert not p.evaluate("JSON.stringify([localStorage, sessionStorage]).includes('test pass')")

    with scenario(browser, url, "login error, password, add KOOK, logout", {}, (320, 568)) as p:
        expect(p.locator(".provider")).to_have_count(2)
        expect(p.locator(".provider p")).to_have_text(["手机号验证码或密码", "手机号验证码或密码"])
        p.locator(".provider").last.tap()
        phone_only(p)
        tap(p, "获取验证码")
        expect(p.get_by_role("alert")).to_contain_text("正确手机号")
        assert not command(p, "oopz_send_sms")
        p.locator("#oopz-tab-pwd").tap()
        p.locator("#oopz-phone").fill("10000000000")
        p.locator("#oopz-password").fill("local-fixture-only")
        p.evaluate("test.cfg.rejectLogin = true")
        tap(p, "登录")
        expect(p.get_by_role("alert")).to_contain_text("登录信息无效")
        check_width(p)
        p.evaluate("test.cfg.rejectLogin = false")
        tap(p, "登录")
        expect(p.locator(".hero h2")).to_have_text("山海小组")
        assert len(command(p, "oopz_login_password")) == 2
        click_tab(p, 2)
        p.locator(".setting button").first.tap()
        phone_only(p)
        p.locator("#kook-phone").fill("10000000000")
        p.get_by_role("checkbox").check()
        tap(p, "获取验证码")
        p.locator("#kook-code").fill("000234")
        tap(p, "登录")
        expect(p.locator(".profile")).to_contain_text("海盐")
        expect(p.locator(".profile")).to_contain_text("青柠")
        p.locator(".setting button").first.tap()
        tap(p, "退出 KOOK 登录")
        expect(p.locator(".profile")).not_to_contain_text("海盐")
        assert len(command(p, "logout")) == 1 and not command(p, "oopz_logout")
        click_tab(p, 0)
        expect(p.locator(".hero h2")).to_have_text("山海小组")
        click_tab(p, 2)
        p.locator(".setting button").nth(1).tap()
        tap(p, "退出 OOPZ 登录")
        expect(p.locator(".provider")).to_have_count(2)
        p.wait_for_function("()=>history.state?.tab==='channels'")
        p.locator(".provider").first.tap()
        phone_only(p)
        p.locator("#kook-tab-password").tap()
        p.locator("#kook-phone").fill("10000000000")
        p.locator("#kook-password").fill("local-fixture-only")
        p.get_by_role("checkbox").check()
        tap(p, "登录")
        expect(p.locator(".hero h2")).to_have_text("湖畔工作室")
        expect(p.locator(".server")).to_have_count(1)

    with scenario(browser, url, "cancel login, SMS cancel, cooldown and confirmation", {}, (411, 529), "dark") as p:
        p.locator(".provider").first.tap()
        phone_only(p)
        back(p)
        assert not command(p, "kook_send_sms")
        p.locator(".provider").last.tap()
        phone_only(p)
        p.locator("#oopz-phone").fill("10000000000")
        p.evaluate("test.cfg.cancelChallenge=true")
        tap(p, "获取验证码")
        expect(p.locator(".form-error")).to_be_empty()
        p.evaluate("test.cfg.cancelChallenge=false")
        tap(p, "获取验证码")
        expect(p.locator(".code-btn")).to_be_disabled()
        assert len(command(p, "oopz_send_sms")) == 2
        p.locator("#oopz-code").fill("123456")
        check_width(p)
        tap(p, "登录")
        expect(p.locator(".channel").first).to_be_visible()
        assert len(command(p, "oopz_login_sms")) == 1
        p.locator(".channel").last.tap()
        expect(p.locator(".readonly")).to_contain_text("只读")
        expect(p.locator("textarea")).to_have_count(0)

    with scenario(browser, url, "retry failed restore", {"restore": ["kook"], "failRestore": True}) as p:
        expect(p.locator(".center")).to_contain_text("无法恢复登录")
        p.evaluate("test.cfg.failRestore=false")
        tap(p, "重新连接")
        expect(p.locator(".hero")).to_contain_text("KOOK")
        assert len(command(p, "restore_session")) == 2

def messaging_checks(browser, url):
    both = {"restore": ["kook", "oopz"]}
    with scenario(browser, url, "four routes, quote, unread, duplicate event, pagination", both) as p:
        expect(p.locator(".server")).to_have_count(2)
        assert not command(p, "messages") and not command(p, "mark_read")
        for index, provider in enumerate(("kook", "oopz")):
            p.locator(".server").nth(index).tap()
            expect(p.locator(".hero")).to_contain_text(provider.upper())
            p.locator(".channel").first.tap()
            expect(p.locator(".post")).to_have_count(2)
            tap(p, "加载更早的消息")
            expect(p.locator(".post")).to_have_count(7)
            tap(p, "频道成员")
            expect(p.locator("dialog")).to_contain_text("1 名成员")
            tap(p, "关闭")
            tap(p, "回复")
            send(p, "引用回复")
            expect(p.locator(".post").last).to_contain_text("引用回复")
            post = command(p, "send_message")[-1]
            assert post["quote"] and post["platform"] == provider
            assert post["channelId"] == "channel-" + provider
            assert post["guildId"] == "guild-" + provider
            assert post["kind"] == (9 if provider == "kook" else 1)
            for _ in range(2):
                p.evaluate("x => test.gateway(x, '实时消息', false, 'evt-'+x)", provider)
            expect(p.get_by_text("实时消息", exact=True)).to_have_count(1)
            p.wait_for_function("x=>test.calls.some(c=>c.cmd==='mark_read' && c.args.platform===x)", arg=provider)
            p.locator("textarea").fill("草稿" + provider)
            check_width(p)
            back(p)
            expect(p.locator(".channel").first).to_contain_text("草稿" + provider)
        click_tab(p, 1)
        for provider in ("kook", "oopz"):
            tap(p, provider.upper())
            expect(p.locator(".conversation")).to_have_count(1)
            p.locator(".conversation").tap()
            expect(p.locator(".post")).to_have_count(2)
            send(p, "私信发出")
            expect(p.locator(".post").last).to_contain_text("私信发出")
            sent = command(p, "send_direct")[-1]
            assert sent["userId"] == "peer-" + provider
            assert sent["chatCode"] == "chat-" + provider
            assert sent["platform"] == provider
            p.evaluate("x=>test.gateway(x, '私信送达', true)", provider)
            expect(p.get_by_text("私信送达", exact=True)).to_have_count(1)
            p.wait_for_function("x=>test.calls.some(c=>c.cmd==='mark_dm_read' && c.args.platform===x)", arg=provider)
            back(p)
        assert len(command(p, "send_message")) == 2
        assert len(command(p, "send_direct")) == 2

    with scenario(browser, url, "open a new conversation from members and return to draft", {**both, "emptyDms": True}) as p:
        p.locator(".server").last.tap()
        p.locator(".channel").first.tap()
        p.locator("textarea").fill("频道草稿")
        tap(p, "频道成员")
        tap(p, "发私信")
        expect(p.locator(".chatbar h2")).to_have_text("叶青")
        expect(p.locator("textarea")).to_have_value("")
        assert not command(p, "send_direct")
        assert command(p, "open_dm") == [{"userId": "peer-oopz", "platform": "oopz"}]
        back(p)
        expect(p.locator(".chatbar h2")).to_have_text("# 日常讨论")
        expect(p.locator("textarea")).to_have_value("频道草稿")
        back(p)
        expect(p.locator(".hero")).to_contain_text("山海小组")

    with scenario(browser, url, "retry and reconcile without duplicate posts", both, (360, 640), "dark") as p:
        p.locator(".channel").first.tap()
        p.evaluate("test.cfg.rejectSend='not_sent'")
        send(p, "草稿恢复")
        tap(p, "恢复草稿")
        expect(p.locator("textarea")).to_have_value("草稿恢复")
        tap(p, "发送")
        p.evaluate("test.cfg.rejectSend=null")
        tap(p, "重试")
        expect(p.locator(".post").last).to_contain_text("草稿恢复")
        p.evaluate("test.cfg.rejectSend='uncertain'")
        send(p, "等候确认")
        expect(p.get_by_role("button", name="重试", exact=True)).to_have_count(0)
        assert len(command(p, "send_message")) == 4
        tap(p, "核实结果")
        expect(p.locator(".outgoing")).to_contain_text("无法确认发送结果")
        assert len(command(p, "send_message")) == 4
        tap(p, "移除")
        expect(p.locator(".outgoing")).to_have_count(0)

    with scenario(browser, url, "scrolled-up reading, disconnect and expiry", {**both, "many": True}) as p:
        p.locator(".server").last.tap()
        p.locator(".channel").first.tap()
        expect(p.locator(".post")).to_have_count(26)
        p.wait_for_function("()=>test.calls.some(c=>c.cmd==='mark_read')")
        p.locator(".feed").evaluate("el=>el.scrollTop=10")
        expect(p.locator(".latest")).to_be_visible()
        count = len(command(p, "mark_read"))
        p.evaluate("test.gateway('oopz','后来的消息')")
        p.wait_for_timeout(110)
        assert len(command(p, "mark_read")) == count
        tap(p, "回到最新消息")
        p.wait_for_function("n=>test.calls.filter(c=>c.cmd==='mark_read').length>n", arg=count)
        p.evaluate("""test.emit('gateway://status', {state:'disconnected', platform:'oopz',
                    retry_in_ms:5000, reason:'offline'})""")
        p.locator("button.warning").filter(has_text="点此重连").tap()
        assert command(p, "gateway_reconnect")[-1]["platform"] == "oopz"
        p.evaluate("test.emit('gateway://status',{platform:'oopz',state:'ready',kind:'resumed'})")
        expect(p.locator("button.warning")).to_have_count(0)
        p.evaluate("test.emit('session://expired',{platform:'oopz',message:'登录已失效'})")
        expect(p.locator(".server")).to_have_count(1)
        expect(p.locator(".hero")).to_contain_text("KOOK")
        expect(p.locator("textarea")).to_have_count(0)


def exercise_voice(p):
    """No real service calls. Only run with the isolated synthetic test bridge."""
    assert p.evaluate("!!window.test?.cfg?.voice")
    panel = p.locator("dialog .voice-panel")
    dock = p.locator(".voice-dock")
    expect(p.locator(".server")).to_have_count(2)
    p.locator(".server").first.tap()
    tap(p, "加入语音 语音小屋")
    assert not command(p, "voice_join")
    tap(p, "静音加入")
    expect(panel).to_contain_text("收听中")
    assert not command(p, "voice_set_mic")
    expect(panel).to_contain_text("切到后台会保持当前开麦状态")
    expect(panel.get_by_label("麦克风增益")).to_have_value("150")
    panel.get_by_role("switch").tap()
    expect(panel.get_by_role("switch")).to_have_attribute("aria-checked", "false")
    panel.get_by_label("麦克风增益").evaluate("""el => {
        el.value = '180'
        for (const name of ['input', 'change']) el.dispatchEvent(new Event(name, {bubbles:true}))
    }""")
    expect(panel.get_by_label("麦克风增益")).to_have_value("180")
    assert command(p, "voice_input")[-1]["settings"] == {"gain":180, "denoise":False}
    first = command(p, "voice_join")[-1]
    assert first["audio"]["muted"] and first["platform"] == "kook"
    p.evaluate("test.cfg.denyMic = true")
    panel.get_by_role("button", name="开麦", exact=True).tap()
    expect(panel).to_contain_text("未授予麦克风权限")
    expect(panel.locator(".voice-mic")).to_have_attribute("aria-pressed", "false")
    p.evaluate("test.cfg.denyMic = false")
    panel.locator(".voice-mic").tap()
    expect(panel).to_contain_text("麦克风已开启")
    p.evaluate("test.voiceEvent({type:'speaking', ids:['guest']})")
    expect(panel.locator(".talking")).to_contain_text("小舟")
    check_width(p)
    back(p)
    expect(dock).to_contain_text("小舟")
    click_tab(p, 1)
    dock.locator(".voice-mic").tap()
    expect(dock.locator(".voice-mic")).to_have_attribute("aria-pressed", "false")
    click_tab(p, 0)
    p.locator(".server").nth(1).tap()
    expect(p.locator(".hero")).to_contain_text("OOPZ")
    p.locator(".voice-row .channel").tap()
    expect(p.locator(".chatbar")).to_contain_text("语音小屋")
    expect(dock).to_be_visible()
    back(p)
    tap(p, "加入语音 语音小屋")
    tap(p, "切换并静音加入")
    expect(panel).to_contain_text("收听中")
    second = command(p, "voice_join")[-1]
    assert second["platform"] == "oopz" and second["audio"]["muted"]
    expect(panel.get_by_label("麦克风增益")).to_have_value("100")
    expect(panel.get_by_role("switch")).to_have_count(0)
    p.evaluate("test.voiceEvent({type:'state', phase:'disconnected',reason:'kicked'},1)")
    expect(panel).to_contain_text("收听中")
    p.evaluate("test.voiceEvent({type:'peer_changed',patch:{id:'self',permissionSay:false,serverMute:true}})")
    expect(panel.locator(".voice-mic")).to_be_disabled()
    p.evaluate("test.voiceEvent({type:'peer_changed',patch:{id:'self',permissionSay:true,serverMute:false}})")
    panel.locator(".voice-mic").tap()
    expect(panel).to_contain_text("麦克风已开启")
    p.evaluate("test.voiceEvent({type:'mic',status:'muted',muted:true})")
    expect(panel).to_contain_text("收听中")
    panel.locator(".voice-end").tap()
    expect(dock).to_have_count(0)
    assert command(p, "voice_leave")
    expect(p.locator("dialog")).to_have_count(0)
    p.evaluate("test.cfg.requirePassword = true")
    tap(p, "加入语音 语音小屋")
    tap(p, "静音加入")
    password = p.get_by_label("频道密码")
    password.fill("9999")
    tap(p, "静音加入")
    expect(panel).to_contain_text("密码错误")
    expect(password).to_have_value("")
    password.fill("1234")
    tap(p, "静音加入")
    expect(panel).to_contain_text("收听中")
    p.evaluate("test.voiceEvent({type:'state',phase:'reconnecting',attempt:1,max:3})")
    expect(panel).to_contain_text("正在重连")
    p.evaluate("test.voiceEvent({type:'state',phase:'disconnected',reason:'kicked'})")
    expect(panel).to_contain_text("移出语音频道")
    back(p)
    tap(p, "关闭语音提示")
    expect(dock).to_have_count(0)
    p.evaluate("Object.assign(test.cfg,{requirePassword:false,holdVoice:true})")
    tap(p, "加入语音 语音小屋")
    tap(p, "静音加入")
    p.wait_for_function("!!test.completeJoin")
    panel.locator(".voice-end").tap()
    p.evaluate("test.completeJoin()")
    expect(dock).to_have_count(0)
    expect(p.locator("dialog")).to_have_count(0)
    assert len(command(p, "voice_set_mic")) == 4
    assert not command(p, "send_message") and not command(p, "send_direct")
    click_tab(p, 2)
    tap(p, "语音检测")
    expect(panel.get_by_label("麦克风增益")).to_have_value("180")
    assert not command(p, "voice_mic_test")
    tap(p, "恢复 100%")
    expect(panel.get_by_label("麦克风增益")).to_have_value("100")
    tap(p, "测试麦克风")
    expect(panel.get_by_role("meter", name="处理输出")).to_have_attribute("aria-valuenow", "61")
    expect(panel).to_contain_text("本次峰值")
    p.evaluate("test.cfg.holdMicTest = true")
    tap(p, "再测一次")
    expect(panel).to_contain_text("停止检测")
    back(p)
    p.wait_for_function("test.calls.some(c => c.cmd==='voice_mic_test_stop')")
    assert len(command(p,"voice_mic_test_stop")) == 1
    assert len(command(p,"voice_set_mic")) == 4
    check_width(p)


def voice_checks(browser, url):
    both = {"restore": ["kook", "oopz"], "voice": True}
    with scenario(browser, url, "voice controls, permission denial, chat, password, stale events and cancellation",
                  both, size=(360, 740), theme="dark") as p:
        exercise_voice(p)


def main():
    assert (ROOT / "dist/index.html").exists(), "Run bun run build first"
    for asset in (ROOT / "dist/assets").iterdir():
        if asset.suffix in (".js", ".css"):
            text = asset.read_text(encoding="utf-8")
            for forbidden in ("login_qr_", "loginQrCode", "扫码登录", "二维码登录", ".qr-pane"):
                assert forbidden not in text, f"Desktop-only login code in {asset.name}: {forbidden}"
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(LocalFiles, directory=ROOT / "dist"))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/"
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                headless=True, executable_path=os.getenv("CHROMIUM_EXECUTABLE_PATH") or None,
            )
            try:
                login_checks(browser, url)
                messaging_checks(browser, url)
                voice_checks(browser, url)
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
