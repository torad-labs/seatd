import type { ProcessFacts } from "../process-facts.port.ts";
import type { InspectPeer, SocketPeer } from "../socket-peer.port.ts";
import { peerToken, procPidInfo } from "./libsystem.ts";

const UNIQUE_BYTES = 56;
const VERSION_OFFSET = 32;
const ESRCH = 3;
const PROC_PIDUNIQIDENTIFIERINFO = 17;

export function darwinPeerInspector(facts: ProcessFacts): InspectPeer {
  return (fd: number): SocketPeer => {
    const token = peerToken(fd);
    const pid = token?.[5];
    const version = token?.[7];
    if (pid === undefined || pid === 0 || version === undefined) {
      return { kind: "unknown" };
    }
    const identity = facts.identity(pid);
    // proc_uniqidentifierinfo: 16-byte UUID, two uint64 identifiers, then p_idversion.
    const bytes = new Uint8Array(UNIQUE_BYTES);
    const read = procPidInfo({ pid, flavor: PROC_PIDUNIQIDENTIFIERINFO }, bytes);
    if (!read.ok) {
      if (read.error === ESRCH) {
        return { kind: "exited", pid };
      }
      return { kind: "numeric", pid };
    }
    if (read.value < VERSION_OFFSET + Uint32Array.BYTES_PER_ELEMENT || identity.kind !== "known") {
      return { kind: "numeric", pid };
    }
    if (new DataView(bytes.buffer).getUint32(VERSION_OFFSET, true) !== version) {
      return { kind: "exited", pid };
    }
    return { kind: "live", identity: identity.value, version };
  };
}
