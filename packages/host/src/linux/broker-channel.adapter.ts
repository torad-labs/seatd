import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { read as fsRead } from "node:fs";
import {
  type BrokerPair,
  type BrokerSocketCalls,
  createBrokerPair,
  type SocketRead,
} from "../posix/broker-channel.ts";

const AF_UNIX = 1;
/** SOCK_STREAM (1) | SOCK_CLOEXEC (0x80000) on Linux. */
const SOCK_STREAM_CLOEXEC = 524_289;
const MSG_DONTWAIT = 0x40;
const MSG_NOSIGNAL = 0x40_00;
const SEND_FLAGS: number = MSG_NOSIGNAL + MSG_DONTWAIT;
const EAGAIN = 11;
const ERRNO_LOCATION = "__errno_location";

const LIBC_API = {
  [ERRNO_LOCATION]: { args: [], returns: FFIType.ptr },
  socketpair: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  send: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
  shutdown: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
} as const;

let libc: ReturnType<typeof dlopen<typeof LIBC_API>> | undefined;

function symbols(): ReturnType<typeof dlopen<typeof LIBC_API>>["symbols"] {
  libc ??= dlopen("libc.so.6", LIBC_API);
  return libc.symbols;
}

function errno(): number {
  const location = symbols()[ERRNO_LOCATION]();
  if (location === null) {
    return 0;
  }
  return read.i32(location);
}

function openPair(): readonly [number, number] {
  const pair = new Int32Array(2);
  if (symbols().socketpair(AF_UNIX, SOCK_STREAM_CLOEXEC, 0, ptr(pair)) !== 0) {
    throw new Error(`socketpair failed with errno ${errno()}`);
  }
  const [hostFd = -1, childFd = -1] = pair;
  return [hostFd, childFd];
}

const SOCKET_CALLS: BrokerSocketCalls = {
  wouldBlock: EAGAIN,
  send: (fd: number, bytes: Uint8Array): number =>
    Number(symbols().send(fd, ptr(bytes), bytes.byteLength, SEND_FLAGS)),
  errno,
  read: (fd: number, { buffer, onRead }: SocketRead): void => {
    fsRead(fd, buffer, 0, buffer.byteLength, null, onRead);
  },
  shutdown: (fd: number, how: number): void => {
    symbols().shutdown(fd, how);
  },
  close: (fd: number): void => {
    symbols().close(fd);
  },
};

/** A private AF_UNIX SOCK_STREAM socketpair with SOCK_CLOEXEC on both ends. */
function createLinuxBrokerPair(): BrokerPair {
  return createBrokerPair(openPair(), SOCKET_CALLS);
}

export { createLinuxBrokerPair };
