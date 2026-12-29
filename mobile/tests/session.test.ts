import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  auto, calls, chat, hold, installSessionMocks, listeners, pending, pm, release,
  SEND, settle, setupOopzAuto, VIEW,
} from "../../src/stores/__tests__/helpers/sessionFixture";

Object.defineProperty(globalThis, "__CDAPP_MOBILE__", { value: true, configurable: true });
installSessionMocks();
const { mobileShell, mobileUploadBody } = await import("../../src/lib/shell");
const {
  boot, canSend, dmKey, logoutAll, logoutKook, logoutOopz, onEvent, readCurrent, retry,
  selectChannel, selectDm, selectGuild, send, session, setSession, stageFiles, submit,
} = await import("../../src/stores/session");
const { fileBodies } = await import("../../src/stores/session/outbox");
const { currentKey, setUi, ui } = await import("../../src/stores/ui");
const { chatIdentity, displayText, photos } = await import("../src/session");

const manifest = await Bun.file(new URL("../src-tauri/permissions/chat.json", import.meta.url)).json();
const allowed = new Set<string>(manifest.permission[0].commands.allow);
const callsFor = (name: string) => calls.filter(c => c.cmd === name);

beforeEach(async () => {
  calls.length = 0;
  hold.clear();
  pending.length = 0;
  setupOopzAuto(VIEW | SEND, {
    restore_session: () => ({ status: "ready", me: { id: "km", username: "K" } }),
    oopz_restore_session: () => ({ status: "ready", me: { uid: "om", name: "O", pid: "1", avatar: "" } }),
    dm_chats: ({ platform }) => {
      const p = platform ?? "kook";
      return { items: [{ ...chat("dm-" + p, "peer-" + p, 1, 1), platform: p }], page: 1, pageTotal: 1, total: 1 };
    },
    send_message: () => ({ msg_id: "posted", msg_timestamp: 123 }),
    send_direct: () => ({ id: "direct", createAt: 200 }),
    account_state: () => ({}),
    rail_order: () => [],
    guild_folders: () => [],
  });
  await boot();
  await settle();
});

afterEach(async () => {
  hold.clear();
  await logoutAll();
  await settle();
  expect([...new Set(calls.map(c => c.cmd).filter(name => !allowed.has(name)))]).toEqual([]);
});

test("mobile boot restores both accounts and never reads an unopened conversation", async () => {
  expect(mobileShell).toBe(true);
  expect(session.phase).toBe("ready");
  expect(session.me?.id).toBe("km");
  expect(session.oopz?.uid).toBe("om");
  expect(session.guilds.map(g => g.id)).toEqual(["kg1", "og1"]);
  expect(callsFor("gateway_start").map(c => c.args.platform)).toEqual(["kook", "oopz"]);
  expect([...listeners.keys()].sort()).toEqual(["gateway://event", "gateway://status", "session://expired"]);
  await selectGuild("og1");
  expect(ui.target.kind).toBe("none");
  expect(ui.atBottom).toBe(false);
  expect(callsFor("messages")).toHaveLength(0);
  expect(callsFor("mark_read")).toHaveLength(0);
  expect(callsFor("mark_dm_read")).toHaveLength(0);
});

for (const [p, gid, cid, kind] of [["kook", "kg1", "kt1", 9], ["oopz", "og1", "ot1", 1]] as const) {
  test(p + " channel sends the right type and quote, deduplicates events, marks only while reading", async () => {
    await selectGuild(gid);
    await selectChannel(cid);
    expect(chatIdentity()).toContain(p);
    expect(canSend()).toBe(true);
    expect(send(ui.target, "  ")).toBe(false);
    onEvent({ msgId: "early-" + p, channelType: "GROUP", platform: p, toUserId: cid,
      fromUserId: "peer", content: "收到", msgTimestamp: 50 });
    expect(callsFor("mark_read")).toHaveLength(0);
    setUi("atBottom", true);
    readCurrent();
    await settle();
    expect(callsFor("mark_read")[0]?.args).toMatchObject({ platform: p, channelId: cid, guildId: gid });
    expect(send(ui.target, "答复", { id: "early-" + p, author: "peer", text: "收到" })).toBe(true);
    await settle();
    expect(callsFor("send_message")[0].args).toMatchObject({
      platform: p, guildId: gid, channelId: cid, quote: "early-" + p, content: "答复", kind,
    });
    const payload = { platform: p, channelType: "GROUP", toUserId: cid, fromUserId: "peer", msgId: "late-" + p, content: "收到", msgTimestamp: 300 };
    listeners.get("gateway://event")!({ payload });
    listeners.get("gateway://event")!({ payload });
    expect(session.messages[cid].filter(m => m.id === payload.msgId)).toHaveLength(1);
    expect(session.outbox[cid] ?? []).toHaveLength(0);
  });

  test(p + " direct message is scoped to the selected peer", async () => {
    const code = "dm-" + p;
    await selectDm(code);
    expect(send(ui.target, "收到")).toBe(true);
    await settle();
    expect(callsFor("send_direct")[0]?.args).toMatchObject({ platform: p, chatCode: code, userId: "peer-" + p, kind });
    onEvent({ ...pm(code, "incoming-" + p, 500, "peer-" + p), platform: p });
    expect(session.messages[dmKey(code)].some(m => m.content === "incoming-" + p)).toBe(true);
    expect(callsFor("mark_dm_read")).toHaveLength(0);
    expect(callsFor("send_message")).toHaveLength(0);
  });

  test(p + " logout removes only that account's drafts, replies and file bodies", async () => {
    const ids = new Map<string, string>();
    for (const code of ["dm-kook", "dm-oopz"]) {
      await selectDm(code);
      const key = currentKey();
      setUi("drafts", key, "draft-" + code);
      setUi("replies", key, { id: code, author: "u", text: "q" });
      expect(stageFiles(ui.target, [new File(["a"], "sample.png", { type: "image/png" })])).toEqual([]);
      ids.set(key, ui.staged[key][0].id);
    }
    await (p === "kook" ? logoutKook() : logoutOopz());
    await settle();
    expect(session.phase).toBe("ready");
    for (const [key, id] of ids) {
      const keep = !key.endsWith(p);
      expect(Boolean(ui.drafts[key])).toBe(keep);
      expect(Boolean(ui.replies[key])).toBe(keep);
      expect(Boolean(ui.staged[key]?.length)).toBe(keep);
      expect(fileBodies.has(id)).toBe(keep);
    }
  });
}

test("an ambiguous delivery never automatically resends, even after a retry click", async () => {
  await selectChannel("kt1");
  auto.send_message = () => Promise.reject({ kind: "uncertain", message: "无回执" });
  send(ui.target, "只发一次");
  await settle();
  const o = session.outbox.kt1[0];
  expect(o.status).toBe("uncertain");
  retry("kt1", o.localId);
  await settle();
  expect(callsFor("send_message")).toHaveLength(1);
});

test("expiring one platform invalidates late send results while the other stays online", async () => {
  await selectGuild("og1");
  await selectChannel("ot1");
  hold.add("send_message");
  send(ui.target, "late");
  listeners.get("session://expired")!({ payload: { platform: "oopz", message: "请重新登录" } });
  release("send_message", { msg_id: "stale" });
  await settle();
  expect(session.me?.id).toBe("km");
  expect(session.oopz).toBeNull();
  expect(session.messages.ot1).toBeUndefined();
  expect(session.outbox.ot1).toBeUndefined();
  expect(chatIdentity()).toBe("");
});

test("mobile IPC transports binary content without a JSON array and scopes the upload", async () => {
  const data = Uint8Array.from({ length: 52_017 }, (_, i) => i & 255);
  expect(mobileUploadBody(data).base64).toBe(Buffer.from(data).toString("base64"));
  await selectGuild("og1");
  await selectChannel("ot1");
  auto.upload = () => ({ url: "https://example.invalid/fixture.png" });
  expect(stageFiles(ui.target, [new File([data], "图.png", { type: "image/png" })])).toEqual([]);
  expect(submit(ui.target, "")).toBe(true);
  await settle();
  expect(callsFor("upload")[0].options.headers["x-platform"]).toBe("oopz");
  expect(callsFor("upload")[0].args.base64).toBe(Buffer.from(data).toString("base64"));
  expect(callsFor("send_message")[0].args.kind).toBe(2);
});

test("untrusted message text remains plain and non-HTTPS images are rejected", async () => {
  await selectChannel("kt1");
  const content = "<script>test</script>";
  onEvent({ msgId: "raw", channelType: "GROUP", toUserId: "kt1", content, fromUserId: "peer" });
  const m = session.messages.kt1[0];
  expect(displayText(m)).toContain("test");
  expect(photos({ ...m, type: 2, content: "javascript:alert(1)" })).toEqual([]);
  expect(photos({ ...m, type: 2, content: "http://untrusted.invalid/" })).toEqual([]);
  setSession("access", "kg1", { status: "failed" });
  expect(send(ui.target, "blocked")).toBe(false);
  expect(callsFor("send_message")).toHaveLength(0);
});
