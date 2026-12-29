import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { read as fsRead } from "node:fs";
import {
  type BrokerPair,
  type BrokerSocketCalls,
  createBrokerPair,
  type SocketRead,
} from "../posix/broker-channel.ts";
import { LIBSYSTEM_PATH } from "./libsystem.ts";

const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOL_SOCKET = 0xff_ff;
const SO_NOSIGPIPE = 0x10_22;
const MSG_DONTWAIT = 0x80;
const EAGAIN = 35;

const SOCKET_API = {
  __error: { args: [], returns: FFIType.ptr },
  socketpair: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  setsockopt: {
    args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32],
    returns: FFIType.i32,
  },
  send: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
  shutdown: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
} as const;

let opened: ReturnType<typeof dlopen<typeof SOCKET_API>> | undefined;

function symbols(): ReturnType<typeof dlopen<typeof SOCKET_API>>["symbols"] {
  opened ??= dlopen(LIBSYSTEM_PATH, SOCKET_API);
  return opened.symbols;
}

/** Read through this table, open since the call that failed: opening another one first could change errno. */
function errno(): number {
  const location = symbols().__error();
  if (location === null) {
    return 0;
  }
  return read.i32(location);
}

function openPair(): readonly [number, number] {
  const pair = new Int32Array(2);
  if (symbols().socketpair(AF_UNIX, SOCK_STREAM, 0, ptr(pair)) !== 0) {
    throw new Error(`socketpair failed with errno ${errno()}`);
  }
  const [hostFd = -1, childFd = -1] = pair;
  const one = new Int32Array([1]);
  symbols().setsockopt(hostFd, SOL_SOCKET, SO_NOSIGPIPE, ptr(one), one.byteLength);
  return [hostFd, childFd];
}

const SOCKET_CALLS: BrokerSocketCalls = {
  wouldBlock: EAGAIN,
  send: (fd: number, bytes: Uint8Array): number =>
    Number(symbols().send(fd, ptr(bytes), bytes.byteLength, MSG_DONTWAIT)),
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

/**
 * A private AF_UNIX SOCK_STREAM socketpair from libSystem. Its ends carry no close-on-exec flag: Bun.spawn's
 * POSIX_SPAWN_CLOEXEC_DEFAULT closes the host's in the child.
 */
function createDarwinBrokerPair(): BrokerPair {
  return createBrokerPair(openPair(), SOCKET_CALLS);
}

export { createDarwinBrokerPair };
