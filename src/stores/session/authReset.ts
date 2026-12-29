import { produce } from "solid-js/store";
import type { OopzProfile, Raw } from "../../lib/api";
import { forgetAccountCache } from "../../lib/accountState";
import { clearActivityStatus } from "../activity";
import { resetInviteModals } from "../inviteState";
import { closeViewer, pauseActiveAudio } from "../mediaViewer";
import { loadShareAudio, resetShareAudio } from "../share";
import { mobileShell } from "../../lib/shell";
import { DM_VIEW, loadStageCollapsed, NONE, resetUi, setUi, ui } from "../ui";
import { resetUserCard } from "../userCard";
import { loadPeerVolumes, resetVoice, voice } from "../voice";
import { resetAccess } from "./access";
import { remember } from "./convert";
import { dmOf, resetDm } from "./dm";
import { resetEdit } from "./edit";
import { resetFolderState } from "./folders";
import { resetGateway, resetPlatformGateway, stopListeners } from "./gateway";
import { resetHistory } from "./history";
import { closeMembers, dropSubscription } from "./members";
import { resetNav, selectGuild, syncActivePlatform } from "./nav";
import { cancelUpload, fileBodies, resetOutbox } from "./outbox";
import { DM_LIST0, dmKey, emptyGateways, session, setSession, st } from "./state";
import { loadUnread, resetUnread } from "./unread";

export const authRuntime = {
  kookEnteredAccount: -1,
  oopzEnteredAccount: -1,
  pendingKookRaw: null as Raw | null,
  kookLoginPending: null as Promise<boolean> | null,
  workspacePending: null as Promise<void> | null,
};

export function rememberOopz(profile: OopzProfile) {
  remember({
    id: profile.uid,
    name: profile.name || profile.uid,
    tag: profile.pid || undefined,
    avatar: profile.avatar || undefined,
    online: true,
    pid: profile.pid || undefined,
  });
}

function keepRecords<T>(src: Record<string, T>, keep: Set<string>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(src)) if (keep.has(k)) out[k] = v;
  return out;
}

function dropRecords<T>(src: Record<string, T>, drop: Set<string>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(src)) if (!drop.has(k)) out[k] = v;
  return out;
}

// On a phone either account can be removed without closing the other workspace.
// Keep only composition data for conversations still owned by that other account.
function remainingComposer(keys: Set<string>) {
  const targets = new Set([...keys].map(k => k.startsWith("dm:") ? k : "channel:" + k));
  const staged = keepRecords(ui.staged, targets);
  const bodies = new Set(Object.values(staged).flatMap(files => files.map(f => f.id)));
  for (const [key, items] of Object.entries(session.outbox)) {
    for (const item of items) {
      if (!item.file) continue;
      if (keys.has(key)) bodies.add(item.localId);
      else if (item.status === "uploading") cancelUpload(key, item.localId);
    }
  }
  for (const id of fileBodies.keys()) if (!bodies.has(id)) fileBodies.delete(id);
  return {
    staged,
    drafts: keepRecords(ui.drafts, targets),
    replies: keepRecords(ui.replies, targets),
  };
}

export function expiredNotice(message: string, prefix = "登录已失效") {
  const trimmed = message.trim().replace(/^(?:KOOK\s*)?登录已失效[：:]\s*/, "");
  if (!trimmed || trimmed === "登录已失效" || trimmed === prefix) return prefix;
  return `${prefix}：${trimmed}`;
}

export function resetAllSessionStores(keepSettings = false) {
  resetInviteModals();
  resetUserCard();
  forgetAccountCache();
  dropSubscription();
  stopListeners();
  resetHistory();
  resetAccess();
  resetNav();
  resetOutbox();
  resetDm();
  resetUnread();
  resetGateway();
  resetEdit();
  resetFolderState();
  resetUi(keepSettings);
  resetVoice();
  if (!mobileShell) resetShareAudio();
  clearActivityStatus();
  setSession({
    loadFailed: false,
    oopzLoadFailed: false,
    users: {},
    guilds: [],
    folders: null,
    oopzFolders: null,
    foldersFailed: false,
    railOrder: [],
    openFolders: { kook: [], oopz: [] },
    messages: {},
    history: {},
    outbox: {},
    unread: {},
    access: {},
    members: null,
    gateway: "offline",
    gatewayInfo: null,
    gateways: emptyGateways(),
    recovery: null,
    error: null,
    refs: { roles: {}, channels: {} },
    focus: null,
    dms: [],
    dmList: { ...DM_LIST0 },
    dmByUser: {},
  });
}

export function resetKook(
  phase: "login" | "boot" | "ready",
  notice: string | null = null,
  keepSettings = false,
) {
  st.epoch++;
  st.account++;
  authRuntime.kookEnteredAccount = -1;
  authRuntime.pendingKookRaw = null;
  authRuntime.kookLoginPending = null;
  authRuntime.workspacePending = null;
  const keepOopz = phase !== "boot" && session.oopz !== null;
  if (!keepOopz) {
    authRuntime.oopzEnteredAccount = -1;
    st.oopzLoadedUid = "";
    resetAllSessionStores(keepSettings);
    setSession({ phase, notice, me: null });
    return;
  }
  resetInviteModals("kook");
  forgetAccountCache();
  dropSubscription();
  resetNav("kook");
  resetDm("kook");
  clearActivityStatus("kook");
  resetUserCard("kook");

  const oopzGuilds = session.guilds.filter((g) => g.platform === "oopz");
  const oopzIds = new Set(oopzGuilds.map((g) => g.id));
  const oopzChanIds = new Set(
    oopzGuilds.flatMap((g) => g.groups.flatMap((grp) => grp.channels.map((c) => c.id))),
  );
  const oopzDms = session.dms.filter((c) => c.platform === "oopz");
  const keepKeys = new Set<string>([...oopzChanIds, ...oopzDms.map((c) => dmKey(c.code))]);
  const composer = mobileShell ? remainingComposer(keepKeys) : null;
  const keptDmByUser: Record<string, string> = {};
  for (const [k, v] of Object.entries(session.dmByUser)) {
    if (k.startsWith("oopz:") && oopzDms.some((d) => d.code === v)) keptDmByUser[k] = v;
  }
  const keptUnread: typeof session.unread = {};
  for (const [cid, u] of Object.entries(session.unread)) {
    if (oopzIds.has(u.guildId)) keptUnread[cid] = u;
  }
  const viewingOopz =
    oopzIds.has(ui.view) ||
    (ui.view === DM_VIEW && (ui.target.kind !== "dm" || dmOf(ui.target.chatId)?.platform === "oopz"));
  const keptView = viewingOopz ? ui.view : "";
  const keptTarget = viewingOopz ? ui.target : NONE;
  setSession({
    phase,
    notice,
    loadFailed: false,
    me: null,
    guilds: oopzGuilds,
    folders: null,
    foldersFailed: false,
    railOrder: [],
    openFolders: { kook: [], oopz: [...session.openFolders.oopz] },
    messages: keepRecords(session.messages, keepKeys),
    history: keepRecords(session.history, keepKeys),
    outbox: keepRecords(session.outbox, keepKeys),
    unread: keptUnread,
    access: keepRecords(session.access, oopzIds),
    members: session.members && oopzIds.has(session.members.guildId) ? session.members : null,
    error: null,
    focus: session.focus && keepKeys.has(session.focus.channelId) ? session.focus : null,
    dms: oopzDms,
    dmByUser: keptDmByUser,
  });
  resetPlatformGateway("kook");
  resetFolderState("kook");
  resetUi(keepSettings);
  if (composer) setUi(composer);
  if (viewingOopz) setUi({ view: keptView, target: keptTarget });
  else if (oopzGuilds[0]) void selectGuild(oopzGuilds[0].id);
  if (voice.platform === "kook") {
    resetVoice();
    if (!mobileShell) resetShareAudio();
  }
  const oopzUid = session.oopz?.uid;
  if (oopzUid && (phase === "ready" || authRuntime.oopzEnteredAccount === st.oopzAccount)) {
    syncActivePlatform("oopz");
    if (!mobileShell) {
      void loadPeerVolumes(oopzUid);
      void loadShareAudio(oopzUid);
      void loadStageCollapsed(oopzUid);
    }
    void loadUnread("oopz");
  }
}

export function clearOopzData() {
  resetInviteModals("oopz");
  resetUserCard("oopz");
  closeViewer();
  pauseActiveAudio();
  clearActivityStatus(session.me ? "oopz" : undefined);
  resetNav("oopz");
  resetDm("oopz");
  resetPlatformGateway("oopz");
  st.oopzAccount++;
  authRuntime.oopzEnteredAccount = -1;
  st.oopzLoadedUid = "";
  const oopzGuilds = session.guilds.filter((g) => g.platform === "oopz");
  const oopzIds = new Set(oopzGuilds.map((g) => g.id));
  const oopzChanIds = new Set(
    oopzGuilds.flatMap((g) => g.groups.flatMap((grp) => grp.channels.map((c) => c.id))),
  );
  const oopzDms = session.dms.filter((c) => c.platform === "oopz");
  const dropKeys = new Set<string>([...oopzChanIds, ...oopzDms.map((c) => dmKey(c.code))]);
  if (mobileShell) {
    const keep = new Set(session.dms.filter(c => c.platform !== "oopz").map(c => dmKey(c.code)));
    for (const guild of session.guilds) {
      if (guild.platform === "oopz") continue;
      for (const group of guild.groups) for (const channel of group.channels) keep.add(channel.id);
    }
    setUi(remainingComposer(keep));
  }
  if (oopzIds.size) {
    setSession("guilds", session.guilds.filter((g) => g.platform !== "oopz"));
    setSession(
      "access",
      produce((a: Record<string, (typeof session.access)[string]>) => {
        for (const id of oopzIds) delete a[id];
      }),
    );
  }
  if (dropKeys.size) {
    setSession({
      messages: dropRecords(session.messages, dropKeys),
      history: dropRecords(session.history, dropKeys),
      outbox: dropRecords(session.outbox, dropKeys),
    });
    setSession(
      "unread",
      produce((u: Record<string, (typeof session.unread)[string]>) => {
        for (const [cid, entry] of Object.entries(u)) if (oopzIds.has(entry.guildId)) delete u[cid];
      }),
    );
  }
  if (oopzDms.length) {
    const keptDmByUser: Record<string, string> = {};
    for (const [k, v] of Object.entries(session.dmByUser)) {
      if (!k.startsWith("oopz:")) keptDmByUser[k] = v;
    }
    setSession({ dms: session.dms.filter((c) => c.platform !== "oopz"), dmByUser: keptDmByUser });
  }
  if (session.members && oopzIds.has(session.members.guildId)) closeMembers();
  resetFolderState("oopz");
  setSession({
    oopzFolders: null,
    oopzLoadFailed: false,
    railOrder: [],
    openFolders: { kook: [...session.openFolders.kook], oopz: [] },
  });
  if (
    ui.target.kind === "dm" &&
    oopzDms.some((c) => c.code === (ui.target.kind === "dm" ? ui.target.chatId : ""))
  ) {
    st.epoch++;
    setUi({ target: NONE });
  }
  if (oopzIds.has(ui.view)) {
    const firstKook = session.guilds.find((g) => (g.platform ?? "kook") === "kook");
    if (firstKook) void selectGuild(firstKook.id);
    else {
      st.epoch++;
      setUi({ view: "", target: NONE });
    }
  }
  if (voice.platform === "oopz") {
    resetVoice();
    if (!mobileShell) resetShareAudio();
    if (session.me && !mobileShell) {
      void loadPeerVolumes(session.me.id);
      void loadShareAudio(session.me.id);
      void loadStageCollapsed(session.me.id);
    }
  }
  if (session.me) syncActivePlatform("kook");
}

export function teardownWhenNoKook(keepLoginTarget: boolean) {
  st.epoch++;
  st.account++;
  authRuntime.kookEnteredAccount = -1;
  authRuntime.pendingKookRaw = null;
  authRuntime.kookLoginPending = null;
  authRuntime.workspacePending = null;
  resetAllSessionStores(false);
  setSession({ phase: "login", ...(keepLoginTarget ? {} : { loginTarget: null }) });
}

export function reset(phase: "login" | "boot", notice: string | null = null) {
  st.oopzAccount++;
  st.oopzLoggingOutGen = -1;
  authRuntime.oopzEnteredAccount = -1;
  st.oopzLoadedUid = "";
  setSession({
    oopz: null,
    oopzNotice: null,
    loginTarget: null,
    oopzFolders: null,
    oopzLoadFailed: false,
  });
  resetKook(phase, notice);
}
