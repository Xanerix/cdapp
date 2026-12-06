import { createStore } from "solid-js/store";
import type { Platform } from "../lib/api";
import type { InviteChannelKind } from "../lib/content";
import { resetInviteCache } from "./inviteCache";
import { closeUserCard } from "./userCard";

export type InviteCreateSpec = {
  platform: Platform;
  guildId: string;
  guildName: string;
  channelId?: string;
  channelName?: string;
  channelType?: InviteChannelKind;
  isArticle?: boolean;
};

export type InviteManageSpec = {
  guildId: string;
  guildName: string;
};

export type InvitePreviewSpec = {
  platform: Platform;
  code: string;
  url: string;
};

type InviteStoreState = {
  createModal: InviteCreateSpec | null;
  manageModal: InviteManageSpec | null;
  previewModal: InvitePreviewSpec | null;
};

const [inviteStore, setInviteStore] = createStore<InviteStoreState>({
  createModal: null,
  manageModal: null,
  previewModal: null,
});

export { inviteStore };

export function hasInviteOverlayOpen(): boolean {
  return Boolean(
    inviteStore.createModal || inviteStore.manageModal || inviteStore.previewModal,
  );
}

export function openInviteModal(spec: InviteCreateSpec) {
  closeUserCard(false);
  setInviteStore({
    createModal: spec,
    manageModal: null,
    previewModal: null,
  });
}

export function closeInviteModal() {
  setInviteStore("createModal", null);
}

export function openInviteManageModal(spec: InviteManageSpec) {
  closeUserCard(false);
  setInviteStore({
    createModal: null,
    manageModal: spec,
    previewModal: null,
  });
}

export function closeInviteManageModal() {
  setInviteStore("manageModal", null);
}

export function openInvitePreviewModal(spec: InvitePreviewSpec) {
  closeUserCard(false);
  setInviteStore({
    createModal: null,
    manageModal: null,
    previewModal: spec,
  });
}

export function closeInvitePreviewModal() {
  setInviteStore("previewModal", null);
}

export function closeInviteModals(platform?: Platform) {
  if (!platform) {
    setInviteStore({ createModal: null, manageModal: null, previewModal: null });
    return;
  }
  if (inviteStore.createModal?.platform === platform) setInviteStore("createModal", null);
  if (platform === "kook" && inviteStore.manageModal) setInviteStore("manageModal", null);
  if (inviteStore.previewModal?.platform === platform) setInviteStore("previewModal", null);
}

export function resetInviteModals(platform?: Platform) {
  resetInviteCache(platform);
  closeInviteModals(platform);
}
