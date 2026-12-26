import { connectToDaemon } from "@seatd/client/fleet-connection";
import { managed } from "@seatd/client/seatd-client";
import type { ControlPeer } from "@seatd/host/control-peer";
import type { FrameDecoder } from "@seatd/protocol/frame-codec";

interface ManagementPeer {
  identity(): ControlPeer;
  readonly decoder: FrameDecoder;
  deadline: ReturnType<typeof setTimeout> | undefined;
  pendingReply: Uint8Array | undefined;
  hasAnswered: boolean;
}

async function requireManagementPeer(root: string, identity: () => ControlPeer): Promise<void> {
  const peer = identity();
  const link = await connectToDaemon({ rootFlag: root, env: {} });
  if (!link.ok) {
    throw new Error("Cannot verify web management peer with the daemon");
  }
  try {
    const result = await managed(link.value, { op: "peerAuthority", ...peer });
    if (!(result.ok && result.value.isAllowed)) {
      let suffix = "";
      if (result.ok && result.value.realmRefusal !== undefined) {
        suffix = ` ${result.value.realmRefusal.howToGrant}`;
      }
      throw new Error(
        `Web management requires an unscoped caller; ask the owner to manage invitations.${suffix}`,
      );
    }
    identity();
  } finally {
    link.value.close();
  }
}

export type { ManagementPeer };
export { requireManagementPeer };
