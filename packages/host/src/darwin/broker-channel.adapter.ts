import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { read as fsRead } from "node:fs";
import type { BrokerChannel } from "../confinement.port.ts";

const LIBSYSTEM_PATH = "/usr/lib/libSystem.B.dylib";
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SHUT_RDWR = 2;
const SOL_SOCKET = 0xff_ff;
const SO_NOSIGPIPE = 0x10_22;
const MSG_DONTWAIT = 0x80;
const EINTR = 4;
const EAGAIN = 35;
const WRITE_RETRY_MS = 1;
const WRITE_TIMEOUT_MS = 5000;
const CHILD_BROKER_FD = 3;
const DEFAULT_READ_BYTES = 65_536;
const encoder = new TextEncoder();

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

function errno(): number {
  const location = symbols().__error();
  if (location === null) {
    return 0;
  }
  return read.i32(location);
}

interface DarwinBrokerPair {
  readonly channel: BrokerChannel;
  readonly childFd: number;
  closeChildFd(): void;
}

function toBytes(chunk: Uint8Array | string): Uint8Array {
  if (typeof chunk === "string") {
    return encoder.encode(chunk);
  }
  return chunk;
}

function openPair(): readonly [number, number] {
  const pair = new Int32Array(2);
  if (symbols().socketpair(AF_UNIX, SOCK_STREAM, 0, ptr(pair)) !== 0) {
    throw new Error(`socketpair failed with errno ${errno()}`);
  }
  const hostFd = pair[0] ?? -1;
  const childFd = pair[1] ?? -1;
  if (hostFd < 0 || childFd < 0) {
    if (hostFd >= 0) {
      symbols().close(hostFd);
    }
    if (childFd >= 0) {
      symbols().close(childFd);
    }
    throw new Error("socketpair returned invalid file descriptors");
  }
  const one = new Int32Array([1]);
  symbols().setsockopt(hostFd, SOL_SOCKET, SO_NOSIGPIPE, ptr(one), one.byteLength);
  return [hostFd, childFd];
}

type SendOutcome =
  | { readonly kind: "sent"; readonly count: number }
  | { readonly kind: "retry" }
  | { readonly kind: "wait" };

function trySendSlice(hostFd: number, slice: Uint8Array): SendOutcome {
  const sent = Number(symbols().send(hostFd, ptr(slice), slice.byteLength, MSG_DONTWAIT));
  if (sent > 0) {
    return { kind: "sent", count: sent };
  }
  if (sent === 0) {
    throw new Error("Broker channel send returned zero bytes");
  }
  const code = errno();
  if (code === EINTR) {
    return { kind: "retry" };
  }
  if (code === EAGAIN) {
    return { kind: "wait" };
  }
  throw new Error(`Broker channel send failed with errno ${code}`);
}

function drainSend(
  hostFd: number,
  bytes: Uint8Array,
  startOffset: number,
  isClosed: () => boolean,
): { readonly nextOffset: number; readonly shouldWait: boolean } {
  let offset = startOffset;
  while (offset < bytes.byteLength) {
    if (isClosed()) {
      throw new Error("Broker channel is closed");
    }
    const outcome = trySendSlice(hostFd, bytes.subarray(offset));
    if (outcome.kind === "sent") {
      offset += outcome.count;
    } else if (outcome.kind === "wait") {
      return { nextOffset: offset, shouldWait: true };
    }
  }
  return { nextOffset: offset, shouldWait: false };
}

function sendAll(hostFd: number, bytes: Uint8Array, isClosed: () => boolean): Promise<void> {
  const deadline = Date.now() + WRITE_TIMEOUT_MS;
  let offset = 0;

  const step = (): Promise<void> => {
    try {
      const { nextOffset, shouldWait } = drainSend(hostFd, bytes, offset, isClosed);
      offset = nextOffset;
      if (!shouldWait) {
        return Promise.resolve();
      }
      if (Date.now() >= deadline) {
        return Promise.reject(new Error("Broker channel write timed out"));
      }
      return Bun.sleep(WRITE_RETRY_MS).then(step);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  return step();
}

function readHostFd(
  hostFd: number,
  maxBytes: number,
  hooks: {
    isClosed(): boolean;
    onStart(): void;
    onEnd(): void;
  },
): Promise<Uint8Array | null> {
  if (hooks.isClosed()) {
    return Promise.resolve(null);
  }
  const buffer = new Uint8Array(Math.max(1, maxBytes));
  hooks.onStart();
  const deferred = Promise.withResolvers<Uint8Array | null>();
  fsRead(hostFd, buffer, 0, buffer.byteLength, null, (error, bytesRead) => {
    hooks.onEnd();
    if (error !== null) {
      if (hooks.isClosed()) {
        deferred.resolve(null);
      } else {
        deferred.reject(error);
      }
      return;
    }
    if (bytesRead <= 0) {
      deferred.resolve(null);
      return;
    }
    deferred.resolve(buffer.subarray(0, bytesRead));
  });
  return deferred.promise;
}

/**
 * Creates a private AF_UNIX SOCK_STREAM socketpair on macOS via libSystem.
 * Pass `childFd` in Bun.spawn's stdio[3] (POSIX_SPAWN_CLOEXEC_DEFAULT closes hostFd in the child),
 * then call `closeChildFd()` in the parent immediately after spawn.
 */
function createDarwinBrokerPair(): DarwinBrokerPair {
  const [hostFd, childFd] = openPair();
  let childClosed = false;
  let hostClosed = false;
  let hostFdClosed = false;
  let inFlight = 0;

  const closeHostFdIfIdle = (): void => {
    if (hostClosed && !hostFdClosed && inFlight === 0) {
      hostFdClosed = true;
      symbols().close(hostFd);
    }
  };
  const closeChildFd = (): void => {
    if (!childClosed) {
      childClosed = true;
      symbols().close(childFd);
    }
  };
  const closeHost = (): void => {
    if (!hostClosed) {
      hostClosed = true;
      symbols().shutdown(hostFd, SHUT_RDWR);
      closeHostFdIfIdle();
    }
  };
  const hooks = {
    isClosed: (): boolean => hostClosed,
    onStart: (): void => {
      inFlight += 1;
    },
    onEnd: (): void => {
      inFlight -= 1;
      closeHostFdIfIdle();
    },
  };

  const channel: BrokerChannel = {
    hostFd,
    childFd: CHILD_BROKER_FD,
    get isClosed(): boolean {
      return hostClosed;
    },
    read: (maxBytes = DEFAULT_READ_BYTES): Promise<Uint8Array | null> => readHostFd(hostFd, maxBytes, hooks),
    write(chunk: Uint8Array | string): Promise<void> {
      if (hostClosed) {
        return Promise.reject(new Error("Broker channel is closed"));
      }
      hooks.onStart();
      return sendAll(hostFd, toBytes(chunk), hooks.isClosed).finally(() => {
        hooks.onEnd();
      });
    },
    close: closeHost,
  };

  return { channel, childFd, closeChildFd };
}

export type { DarwinBrokerPair };
export { createDarwinBrokerPair };
