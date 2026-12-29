// Loaded only by the isolated browser smoke test before the production bundle.
// All inputs are synthetic. Unknown IPC (including desktop-only calls) fails the test.
(() => {
  let seq = 0;
  const handlers = new Map();
  const listeners = new Map();
  const calls = [];
  const unsupported = [];
  const users = {
    kook: { id: "me-k", username: "海盐", avatar: "" },
    oopz: { uid: "me-o", pid: "42", name: "青柠", avatar: "" },
  };
  const peer = p => ({
    id: "peer-" + p, username: p === "oopz" ? "叶青" : "小舟",
    avatar: "", nickname: "", identifyNum: "0", online: true, system: false,
  });
  const cfg = window.testConfig ?? {};
  const restores = cfg.restore ?? [];
  const result = p => {
    if (cfg.failRestore) throw { kind: "not_sent", message: "无法连接网络" };
    return restores.includes(p) ? { status: "ready", me: users[p] } : { status: "none" };
  };
  const emit = (event, payload) => {
    const callback = handlers.get(listeners.get(event));
    if (!callback) throw new Error("Missing listener for " + event);
    callback({ event, payload });
  };
  const history = (platform, dm, before) => ({
    items: Array.from({length: before ? 5 : (cfg.many ? 26 : 2)}, (_, i) => ({
      platform, author: peer(platform), type: platform === "oopz" ? 1 : 9,
      content: (before ? "更早" : dm ? "私信" : "频道") + "消息 " + (i + 1),
      msg_id: [platform, dm, !!before, i].join("-"),
      msg_timestamp: Date.now() - (before ? 172800000 : 600000) + i * 1000,
    })),
    end: !!before,
  });
  const gateway = (p, text, dm = false, id = "event-" + ++seq) => {
    emit("gateway://event", {
      platform: p, channelType: dm ? "PERSON" : "GROUP", fromUserId: peer(p).id, msgId: id,
      toUserId: dm ? "me" : "channel-" + p, msgTimestamp: Date.now(),
      content: JSON.stringify({ content: text, type: 1, extra: {
        type: 1, guild_id: "guild-" + p, code: "chat-" + p, author: peer(p),
      } }),
    });
  };
  window.test = { cfg, calls, emit, gateway, unsupported };
  let generation = 0;
  let room = "";
  const inputs = { kook:{gain:150,denoise:true}, oopz:{gain:100,denoise:true} };
  const voiceEvent = (event, gen = generation) => emit("voice://event", { channelId:room, generation:gen, event });
  window.test.voiceEvent = voiceEvent;
  window.isTauri = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (event) => listeners.delete(event) };
  window.__TAURI_INTERNALS__ = {
    transformCallback(fn) {
      const id = ++seq;
      handlers.set(id, fn);
      return id;
    },
    async invoke(cmd, args = {}, options = {}) {
      const p = args.platform ?? "kook";
      calls.push({ cmd, args, headers: options.headers });
      switch (cmd) {
        case "plugin:event|listen":
          listeners.set(args.event, args.handler);
          return args.handler;
        case "plugin:event|unlisten": handlers.delete(args.eventId); return;
        case "restore_session": return result("kook");
        case "oopz_restore_session": return result("oopz");
        case "kook_open_policy": return;
        case "kook_send_sms":
          if (cfg.cancelChallenge) throw { kind: "local", message: "已取消" };
          if (cfg.holdChallenge) await new Promise(resolve => { window.test.finishChallenge = resolve; });
          return;
        case "kook_login_password":
        case "kook_login_sms":
          if (cfg.rejectLogin) throw { kind: "rejected", message: "登录信息无效" };
          return users.kook;
        case "oopz_login_sms":
        case "oopz_login_password":
          if (cfg.rejectLogin) throw { kind: "rejected", message: "登录信息无效" };
          return users.oopz;
        case "oopz_send_sms":
          if (cfg.cancelChallenge) throw { kind: "local", message: "已取消" };
          return;
        case "logout":
        case "oopz_logout":
        case "activate_guild":
        case "subscribe_members":
        case "mark_read":
        case "mark_dm_read":
        case "set_active_platform":
        case "gateway_stop":
        case "gateway_reconnect":
        case "voice_wake":
        case "voice_leave":
        case "set_account_state":
        case "set_rail_order":
        case "client_log": return;
        case "account_state": return {};
        case "voice_check": return { playback:true, codec:true, webrtc:true, agora:true };
        case "voice_input": {
          if (args.settings) inputs[p] = { ...args.settings };
          return { ...inputs[p] };
        }
        case "voice_mic_test": {
          const levels = {request:args.request, input:54, output:61};
          emit("voice://sample", levels);
          if (cfg.holdMicTest) await new Promise(resolve => { window.test.finishMicTest = resolve; });
          return levels;
        }
        case "voice_mic_test_stop":
          window.test.finishMicTest?.();
          return;
        case "voice_join": {
          room = args.channelId;
          const gen = ++generation;
          voiceEvent({ type:"state", phase:"connecting" });
          if (cfg.holdVoice) await new Promise(resolve => { window.test.completeJoin = resolve; });
          if (cfg.requirePassword && args.password !== "1234") {
            voiceEvent({ type:"state", phase:"disconnected", reason:"password" }, gen);
            return gen;
          }
          const client = {
            avatar:"", device:"android", micOff:true, headsetOff:false, serverMute:false, permissionSay:true,
          };
          voiceEvent({ type:"state", phase:"connected" }, gen);
          voiceEvent({ type:"joined", me:{ ...client, id:"self", name:"海盐" },
            peers:[{...client, id:"guest", name:"小舟", micOff:false}] }, gen);
          voiceEvent({ type:"mic", status:"muted", muted:true }, gen);
          voiceEvent({ type:"output", active:true, deafened:false }, gen);
          return gen;
        }
        case "voice_set_mic":
          if (!args.paused && cfg.denyMic) throw { kind:"local", message:"未授予麦克风权限" };
          voiceEvent({ type:"mic", status:args.paused ? "muted" : "active", muted:args.paused }, args.generation);
          return;
        case "rail_order": return [];
        case "gateway_start":
          setTimeout(() => emit("gateway://status", { platform: p, state: "ready", kind: "new" }), 10);
          return;
        case "guilds": return [{ id: "guild-" + p, name: p === "kook" ? "湖畔工作室" : "山海小组" }];
        case "guild_folders": return [];
        case "guild_access":
          return { guildId: args.guildId, ownerId: "test", master: p === "kook", roles: [], myRoles: [] };
        case "channels": return [
          { id: "cat-" + p, name: "交流", kind: "category", level: 0 },
          { id: "channel-" + p, name: "日常讨论", kind: "text", parentId: "cat-" + p,
            level: 1, preview: "今晚在这里见", rawType: 1 },
          { id: "info-" + p, name: "公告", kind: "text", parentId: "cat-" + p,
            level: 2, rawType: 1, oopzAccess: { textControlEnabled: true, textRoles: [] } },
          ...(cfg.voice ? [{
            id: "room-" + p, name: "语音小屋", kind: "voice", parentId: "cat-" + p, level: 3,
            rawType: 2, password: !!cfg.password, users: [],
          }] : []),
        ];
        case "members": return { items: [{ ...peer(p), roles: [], color: 0 }], total: 1, online: 1, offline: 0, page: 1, pageTotal: 1 };
        case "open_dm": return {
          code: "new-chat-" + p, platform: p, target: peer(p), preview: "", unread: 0, latestAt: 0, readAt: 0,
        };
        case "unread": return [{ guildId: "guild-" + p, channelId: "channel-" + p, unread: true, mentions: 1, readAt: 0 }];
        case "conversations": return {};
        case "dm_chats": return { items: cfg.emptyDms ? [] : [{
          code: "chat-" + p, platform: p, target: peer(p), preview: "你好", unread: 1, latestAt: Date.now(), readAt: 0,
        }], total: 1, page: 1, pageTotal: 1 };
        case "messages":
        case "dm_messages":
          if (cfg.rejectHistory) throw { kind: "not_sent", message: "加载暂时失败" };
          return history(p, cmd === "dm_messages", args.before);
        case "messages_after": return { items: [], end: true };
        case "send_message":
        case "send_direct": {
          if (cfg.rejectSend) throw { kind: cfg.rejectSend, message: "网络异常" };
          const id = "sent-" + ++seq;
          if (cfg.hold) await new Promise(resolve => { window.test.complete = resolve; });
          return { msg_id: id, id, msg_timestamp: Date.now(), createAt: Date.now(), code: "chat-" + p };
        }
        case "upload": return { url: "https://example.invalid/fake.png" };
        default: unsupported.push(cmd); throw new Error("Unexpected IPC " + cmd);
      }
    },
  };
})();
