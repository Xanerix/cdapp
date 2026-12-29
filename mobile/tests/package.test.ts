import { expect, test } from "bun:test";

const native = (file: string) => Bun.file(new URL("../src-tauri/" + file, import.meta.url));

test("only the mobile chat command list is exposed to the Android main view", async () => {
  const registration = await native("src/lib.rs").text();
  const handler = registration.split("tauri::generate_handler![")[1].split("]")[0];
  const commands = Array.from(handler.matchAll(/(?:commands|voice_commands|login)::([a-z_]+)/g), m => m[1]).sort();
  const permission = (await native("permissions/chat.json").json()).permission;
  const view = await native("capabilities/main.json").json();
  expect(permission).toHaveLength(1);
  expect(commands).toEqual([...permission[0].commands.allow].sort());
  expect(view.platforms).toEqual(["android"]);
  expect(view.windows).toEqual(["main"]);
  expect(view.remote).toBeUndefined();
  expect(view.permissions.sort()).toEqual([
    "core:event:allow-listen", "core:event:allow-unlisten", "mobile-chat",
  ]);
  expect(commands.filter(c => c.startsWith("voice_"))).toEqual([
    "voice_check", "voice_input", "voice_join", "voice_leave", "voice_mic_test",
    "voice_mic_test_stop", "voice_set_mic", "voice_wake",
  ]);
  const internal = /^(credentials|captcha|clear_token|load_token|save_token|login_qr_|share_|mic_|hotkey_|activity_|rtc|microphone|prepareVoice|releaseVoice|probeRtc)/;
  expect(commands.filter(c => internal.test(c))).toEqual([]);
});

test("debug app identity, Android permissions and CSP stay isolated", async () => {
  const config = await native("tauri.conf.json").json();
  expect(config.identifier + config.bundle.android.debugApplicationIdSuffix)
    .toBe("io.github.mistyry.cdapp.mobile.debug");
  const manifest = await native("gen/android/app/src/main/AndroidManifest.xml").text();
  expect(manifest).toContain('android:allowBackup="false"');
  const perms = Array.from(manifest.matchAll(/<uses-permission android:name="([^"]+)"/g), m => m[1]);
  expect(perms).toEqual(["INTERNET", "ACCESS_NETWORK_STATE", "MODIFY_AUDIO_SETTINGS", "RECORD_AUDIO",
    "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK", "FOREGROUND_SERVICE_MICROPHONE", "POST_NOTIFICATIONS"]
    .map(name => "android.permission." + name));
  expect(manifest).toMatch(/<service\s+android:name="\.VoiceService"\s+android:exported="false"\s+android:foregroundServiceType="mediaPlayback\|microphone"/);
  expect(manifest).toContain('android:name="android.hardware.microphone" android:required="false"');
  const csp: string = config.app.security.csp;
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("frame-src 'none'");
  expect(csp).toContain("form-action 'none'");
  expect(csp).not.toContain("unsafe-eval");
});
