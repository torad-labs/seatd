import { dlopen, FFIType, ptr } from "bun:ffi";
import type { ProcessFacts } from "../process-facts.port.ts";
import type { InspectPeer, SocketPeer } from "../socket-peer.port.ts";

const CREDENTIAL_WORDS = 3;
const PIDFD_WORDS = 16;
const POLLIN = 1;
const POLLHUP = 8;
const API = {
  getsockopt: {
    args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
  poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
} as const;
const SO_PEERCRED = 17;
const SO_PEERPIDFD = 77;
// _IOWR(0xff, 11, struct pidfd_info), version 0 (64 bytes); PIDFD_INFO_PID is mask bit zero.
const PIDFD_GET_INFO = 0xc0_40_ff_0b;

function matchesPid(details: Uint32Array, pid: number): boolean {
  return (details[0] ?? 0) % 2 === 1 && details[4] === pid;
}
export function linuxPeerInspector(facts: ProcessFacts): InspectPeer {
  const { symbols } = dlopen("libc.so.6", API);
  return (fd: number): SocketPeer => {
    const cred = new Int32Array(CREDENTIAL_WORDS);
    const length = new Uint32Array([cred.byteLength]);
    if (
      symbols.getsockopt(fd, 1, SO_PEERCRED, ptr(cred), ptr(length)) !== 0 ||
      length[0] !== cred.byteLength
    ) {
      return { kind: "unknown" };
    }
    const pid = cred[0] ?? 0;
    if (pid <= 0) {
      return { kind: "unknown" };
    }
    const pinned = new Int32Array(1);
    length[0] = pinned.byteLength;
    if (
      symbols.getsockopt(fd, 1, SO_PEERPIDFD, ptr(pinned), ptr(length)) !== 0 ||
      length[0] !== pinned.byteLength
    ) {
      const task = facts.identity(pid);
      if (task.kind === "known") {
        return { kind: "numeric", pid, observedStart: task.value.start };
      }
      return { kind: "numeric", pid };
    }
    const life = pinned[0] ?? -1;
    try {
      return inspectPinned(life, pid);
    } finally {
      symbols.close(life);
    }
  };
  function inspectPinned(life: number, pid: number): SocketPeer {
    const identity = facts.identity(pid);
    const details = new Uint32Array(PIDFD_WORDS);
    details[0] = 1;
    const answered = symbols.ioctl(life, PIDFD_GET_INFO, ptr(details)) === 0;
    // Check after /proc. A readable pidfd names a dead life even when its number was already reused.
    const poll = new Int32Array([life, POLLIN]);
    const events = new Int16Array(poll.buffer, poll.byteLength - Int16Array.BYTES_PER_ELEMENT, 1);
    const ready = symbols.poll(ptr(poll), 1, 0);
    if (ready > 0 && ((events[0] ?? 0) % 2 === POLLIN || events[0] === POLLHUP)) {
      return { kind: "exited", pid };
    }
    if (ready !== 0 || identity.kind !== "known" || (answered && !matchesPid(details, pid))) {
      return { kind: "numeric", pid };
    }
    return { kind: "live", identity: identity.value };
  }
}
