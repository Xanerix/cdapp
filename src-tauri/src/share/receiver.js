(() => {
  "use strict";
  for (const key of ["log", "info", "debug", "warn", "error", "trace", "table", "group", "groupCollapsed", "groupEnd"]) {
    console[key] = () => {};
  }
  Object.defineProperty(window, "indexedDB", { value: undefined });
  for (const name of ["localStorage", "sessionStorage"]) {
    const values = new Map();
    Object.defineProperty(window, name, { value: {
      get length() { return values.size; },
      clear() { values.clear(); },
      key(index) { return Array.from(values.keys())[index] ?? null; },
      getItem(k) { return values.get(String(k)) ?? null; },
      setItem(k, v) { values.set(String(k), String(v)); },
      removeItem(k) { values.delete(String(k)); },
    } });
  }

  let api, rtc, port, reader, context, last;
  let publisher, volume, subscription, paused = false, closed = false;
  let pip = 0, pending = false, failed = false;
  let width = 0, height = 0, lastFrame = 0;
  const post = (kind, fields) => port.postMessage({ kind, ...fields });
  function fail() {
    if (!closed && !failed) {
      failed = true;
      post("failed");
    }
  }
  async function close() {
    if (closed) return;
    closed = true;
    last?.close();
    last = context = null;
    try { await reader?.cancel(); } catch {}
    try { await rtc?.leaveRoom(); } catch {}
    try { if (rtc) api.destroyEngine(rtc); } catch {}
    post("closed");
    port.close();
  }

  function paint() {
    if (!last || closed) return;
    if (context) {
      if (context.canvas.width !== width || context.canvas.height !== height) {
        context.canvas.width = width;
        context.canvas.height = height;
      }
      context.drawImage(last, 0, 0, width, height);
    }
    if (pip && !pending) {
      pending = true;
      const seq = pip;
      createImageBitmap(last).then(bitmap => {
        if (seq !== pip || closed) return bitmap.close();
        port.postMessage({ kind: "pip", bitmap, seq }, [bitmap]);
      }).catch(fail);
    }
  }

  function unpublish() {
    subscription = null;
    lastFrame = 0;
    reader?.cancel().catch(() => {});
    reader = null;
    post("waiting");
  }

  async function subscribe(current) {
    const active = () => !closed && subscription === current;
    await rtc.subscribeScreen(publisher, 3);
    if (!active()) return;
    rtc.setPlaybackVolume(publisher, 1, volume);
    let track;
    for (let i = 0; active() && i < 40; i++) {
      track = rtc.getRemoteStreamTrack(publisher, 1, "video");
      if (track?.readyState === "live") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!active()) return;
    if (track?.readyState !== "live") return fail();
    reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
    while (active()) {
      const { value, done } = await reader.read();
      if (!active()) return value?.close();
      if (done) return unpublish();
      last?.close();
      last = value;
      const first = !lastFrame;
      lastFrame = performance.now();
      if (width !== value.displayWidth || height !== value.displayHeight) {
        width = value.displayWidth;
        height = value.displayHeight;
        post("size", { width, height });
      }
      paint();
      if (first) post("playing");
    }
  }

  async function join(info) {
    publisher = info.liver;
    volume = info.volume;
    rtc = api.createEngine(info.appId);
    rtc.setLogConfig?.({ logLevel: "none" });
    const on = (name, action) => rtc.on(api.events[name], event => {
      if (!closed) action(event);
    });
    on("onError", fail);
    on("onAutoplayFailed", fail);
    on("onTokenWillExpire", () => post("expiring"));
    on("onUserJoined", e => post("peer", { uid: e.userInfo.userId, joined: true }));
    on("onUserLeave", e => post("peer", { uid: e.userInfo.userId, joined: false }));
    on("onConnectionStateChanged", e => {
      if (e.state === 6) fail();
    });
    const message = e => {
      if (e.userId !== publisher || !["mute-video", "unmute-video"].includes(e.message)) return;
      paused = e.message === "mute-video";
      post("paused", { paused });
    };
    on("onRoomMessageReceived", message);
    on("onUserMessageReceived", message);
    on("onUserPublishScreen", e => {
      if (e.userId !== publisher || !(e.mediaType & 2) || subscription) return;
      const current = subscription = {};
      void subscribe(current).catch(() => {
        if (subscription === current) fail();
      });
    });
    on("onUserUnpublishScreen", e => {
      if (e.userId === publisher && (e.mediaType & 2) && subscription) unpublish();
    });
    on("onRemoteStreamStats", e => {
      if (e.userId !== publisher || !e.isScreen || !e.videoStats) return;
      const v = e.videoStats;
      const kbps = Math.round(v.receivedKBitrate || 0);
      post("stats", { width, height, kbps, stalls: Math.round(v.stallDuration || 0) });
      if (!paused && lastFrame && kbps > 0 && performance.now() - lastFrame > 3500) fail();
    });
    rtc.setPlaybackVolume(publisher, 1, volume);
    rtc.setRemoteStreamRenderSync(true);
    await rtc.joinRoom(info.token, info.room, { userId: info.uid }, {
      isAutoPublish: false, isAutoSubscribeVideo: false, isAutoSubscribeAudio: false,
    });
    if (!closed) post("joined");
  }

  async function receive(data) {
    if (closed) return;
    switch (data.kind) {
      case "open":
        if (!rtc) await join(data);
        break;
      case "surface":
        context = data.canvas?.getContext("2d", { alpha: false, desynchronized: true });
        if (data.canvas && !context) return fail();
        paint();
        break;
      case "pip":
        pip = data.seq;
        pending = false;
        paint();
        break;
      case "presented":
        if (data.seq === pip) pending = false;
        break;
      case "token":
        await rtc.updateToken(data.token);
        break;
      case "volume":
        volume = data.volume;
        rtc.setPlaybackVolume(publisher, 1, volume);
        break;
      case "close":
        await close();
    }
  }

  addEventListener("message", e => {
    if (port || parent === window || e.source !== parent || !e.ports[0]) return;
    if (e.origin !== "http://tauri.localhost" && e.origin !== "http://localhost:1420") return;
    port = e.ports[0];
    port.onmessage = ({ data }) => void receive(data).catch(fail);
    port.onmessageerror = fail;
    api = globalThis.VERTC?.default ?? globalThis.VERTC;
    if (!api?.createEngine || !globalThis.MediaStreamTrackProcessor || !globalThis.RTCPeerConnection) return fail();
    api.setLogConfig({ logLevel: "none" });
    api.setParameter("DISABLE_COMPUTE_PRESSURE", true);
    post("ready");
  });
})();
