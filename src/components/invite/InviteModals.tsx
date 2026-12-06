import { Show, createEffect } from "solid-js";
import {
  closeInviteManageModal,
  closeInviteModal,
  closeInvitePreviewModal,
  inviteStore,
  resetInviteModals,
} from "../../stores/invite";
import { session } from "../../stores/session";
import InviteModal from "./InviteModal";
import InvitePreviewModal from "./InvitePreviewModal";
import KookInviteManageModal from "./KookInviteManageModal";

export default function InviteModals() {
  createEffect(() => {
    if (!session.me?.id) resetInviteModals("kook");
  });
  createEffect(() => {
    if (!session.oopz?.uid) resetInviteModals("oopz");
  });

  return (
    <>
      <Show when={inviteStore.createModal} keyed>
        {(spec) => <InviteModal spec={spec} onClose={closeInviteModal} />}
      </Show>
      <Show when={inviteStore.manageModal} keyed>
        {(spec) => (
          <KookInviteManageModal
            guildId={spec.guildId}
            guildName={spec.guildName}
            onClose={closeInviteManageModal}
          />
        )}
      </Show>
      <Show when={inviteStore.previewModal} keyed>
        {(spec) => <InvitePreviewModal spec={spec} onClose={closeInvitePreviewModal} />}
      </Show>
    </>
  );
}
