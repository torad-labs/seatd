import type { ProcessFacts } from "../process-facts.port.ts";
import type { InspectPeer, SocketPeer } from "../socket-peer.port.ts";
import { peerToken, peerVersionStatus, procPidInfo } from "./libsystem.ts";

const UNIQUE_BYTES = 56;
const ESRCH = 3;
const PROC_PIDUNIQIDENTIFIERINFO = 17;

function liveTask(facts: ProcessFacts, pid: number, version: number, token: Uint32Array): SocketPeer {
  const identity = facts.identity(pid);
  const task = facts.fact(pid);
  if (identity.kind === "absent" || task.kind === "absent") {
    return { kind: "exited", pid };
  }
  const bytes = new Uint8Array(UNIQUE_BYTES);
  const read = procPidInfo({ pid, flavor: PROC_PIDUNIQIDENTIFIERINFO }, bytes);
  if (!read.ok) {
    if (read.error === ESRCH) {
      return { kind: "exited", pid };
    }
    return { kind: "numeric", pid };
  }
  const kind = peerVersionStatus(token, bytes.subarray(0, read.value));
  if (kind !== "live") {
    return { kind, pid };
  }
  if (identity.kind !== "known" || task.kind !== "known" || identity.value.start !== task.value.start) {
    return { kind: "numeric", pid };
  }
  return { kind: "live", identity: identity.value, version };
}

export function darwinPeerInspector(facts: ProcessFacts): InspectPeer {
  return (fd: number, original?: SocketPeer): SocketPeer => {
    const token = peerToken(fd);
    const pid = token?.[5];
    const version = token?.[7];
    if (token === undefined || pid === undefined || pid === 0 || version === undefined) {
      return { kind: "unknown" };
    }
    if (original?.kind === "live" && (original.identity.pid !== pid || original.version !== version)) {
      return { kind: "exited", pid: original.identity.pid };
    }
    return liveTask(facts, pid, version, token);
  };
}
