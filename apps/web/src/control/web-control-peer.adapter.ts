import { connectToDaemon } from "@seatd/client/fleet-connection";
import { managed } from "@seatd/client/seatd-client";
import type { ProcessIdentity } from "@seatd/host/process-facts.port";
import type { InspectPeer } from "@seatd/host/socket-peer.port";
import type { FrameDecoder } from "@seatd/protocol/frame-codec";

interface ManagementPeer {
  identity(): ProcessIdentity;
  readonly decoder: FrameDecoder;
  deadline: ReturnType<typeof setTimeout> | undefined;
  pendingReply: Uint8Array | undefined;
  hasAnswered: boolean;
}

function capturePeer(socket: Bun.Socket<ManagementPeer>, inspect: InspectPeer): () => ProcessIdentity {
  if (!("fd" in socket) || typeof socket.fd !== "number") {
    return () => {
      throw new Error("Cannot identify the control socket peer");
    };
  }
  const { fd } = socket;
  const original = inspect(fd);
  return () => {
    const current = inspect(fd, original);
    if (
      original.kind !== "live" ||
      current.kind !== "live" ||
      current.identity.pid !== original.identity.pid ||
      current.identity.start !== original.identity.start ||
      current.version !== original.version
    ) {
      throw new Error("Control requires a live, identifiable socket peer");
    }
    return current.identity;
  };
}

async function requireManagementPeer(root: string, identity: () => ProcessIdentity): Promise<void> {
  const { pid, start } = identity();
  const link = await connectToDaemon({ rootFlag: root, env: {} });
  if (!link.ok) {
    throw new Error("Cannot verify web management peer with the daemon");
  }
  try {
    const result = await managed(link.value, { op: "peerAuthority", pid, start });
    if (!(result.ok && result.value.isAllowed)) {
      throw new Error("Web management requires an unscoped caller; ask the owner to manage invitations");
    }
    identity();
  } finally {
    link.value.close();
  }
}

export type { ManagementPeer };
export { capturePeer, requireManagementPeer };
