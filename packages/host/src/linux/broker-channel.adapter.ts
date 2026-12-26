import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { read as fsRead } from "node:fs";
import type { BrokerChannel } from "../confinement.port.ts";

const AF_UNIX = 1;
/** SOCK_STREAM (1) | SOCK_CLOEXEC (0x80000) on Linux. */
const SOCK_STREAM_CLOEXEC = 524_289;
const SHUT_RDWR = 2;
const MSG_DONTWAIT = 0x40;
const MSG_NOSIGNAL = 0x40_00;
const SEND_FLAGS: number = MSG_NOSIGNAL + MSG_DONTWAIT;
const EINTR = 4;
const EAGAIN = 11;
const WRITE_RETRY_MS = 1;
const WRITE_TIMEOUT_MS = 5000;
const CHILD_BROKER_FD = 3;
const DEFAULT_READ_BYTES = 65_536;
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

const encoder = new TextEncoder();

interface LinuxBrokerPair {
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

type SendOutcome =
  | { readonly kind: "sent"; readonly count: number }
  | { readonly kind: "retry" }
  | { readonly kind: "wait" };

function trySendSlice(hostFd: number, slice: Uint8Array): SendOutcome {
  const sent = Number(symbols().send(hostFd, ptr(slice), slice.byteLength, SEND_FLAGS));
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

function openPair(): readonly [number, number] {
  const pair = new Int32Array(2);
  if (symbols().socketpair(AF_UNIX, SOCK_STREAM_CLOEXEC, 0, ptr(pair)) !== 0) {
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
  return [hostFd, childFd];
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
 * Creates a private AF_UNIX SOCK_STREAM socketpair with SOCK_CLOEXEC on both ends.
 * Pass `childFd` in Bun.spawn's stdio[3] so the child receives it as fd 3,
 * then call `closeChildFd()` in the parent immediately after spawn.
 */
function createLinuxBrokerPair(): LinuxBrokerPair {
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

export type { LinuxBrokerPair };
export { createLinuxBrokerPair };
