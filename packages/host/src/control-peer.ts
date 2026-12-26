import type { InspectPeer, SocketPeer } from "./socket-peer.port.ts";

function observed(original: SocketPeer, current: SocketPeer): ControlPeer {
  if (
    original.kind === "live" &&
    current.kind === "live" &&
    current.identity.pid === original.identity.pid &&
    current.identity.start === original.identity.start &&
    current.version === original.version
  ) {
    const { pid, start } = current.identity;
    return { pid, start };
  }
  // The daemon must explicitly confirm that this root cannot run scoped launches.
  // A /proc observation is never evidence of the original connector.
  if (
    original.kind === "numeric" &&
    current.kind === "numeric" &&
    original.isUnsupported === true &&
    current.isUnsupported === true &&
    current.pid === original.pid &&
    current.observedStart !== undefined &&
    current.observedStart === original.observedStart
  ) {
    return { pid: current.pid, start: current.observedStart, numeric: true };
  }
  throw new Error("Control requires an identifiable socket peer");
}

export interface ControlPeer {
  readonly pid: number;
  readonly start: string;
  readonly numeric?: true;
}

export function capturePeer(socket: object, inspect: InspectPeer): () => ControlPeer {
  if (!("fd" in socket) || typeof socket.fd !== "number") {
    return () => {
      throw new Error("Cannot identify the control socket peer");
    };
  }
  const { fd } = socket;
  const original = inspect(fd);
  return () => observed(original, inspect(fd, original));
}
