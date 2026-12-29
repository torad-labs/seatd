import type { BrokerChannel } from "../confinement.port.ts";

/*
 * The broker channel of a confined child, over a socketpair the platform opened: the send loop with its deadline, the
 * reads, and the host end's close, which waits for what is still in flight. The file names no library: linux/ and
 * darwin/ each open their own pair and give it their calls.
 */

const SHUT_RDWR = 2;
const EINTR = 4;
const WRITE_RETRY_MS = 1;
const WRITE_TIMEOUT_MS = 5000;
const READ_BYTES = 65_536;

const encoder = new TextEncoder();

/** The host's descriptor, then the child's. */
type SocketPair = readonly [number, number];

/** One read into `buffer`, whose end `onRead` hears. */
interface SocketRead {
  readonly buffer: Uint8Array;
  onRead(error: Error | null, bytesRead: number): void;
}

/** The platform's calls on a socket. */
interface BrokerSocketCalls {
  /** The `errno` of a send that would have to wait: EAGAIN, whose number differs by platform. */
  readonly wouldBlock: number;
  /** One `send(2)` that neither blocks nor raises SIGPIPE: the bytes it took, or -1 with the reason in `errno`. */
  send(fd: number, bytes: Uint8Array): number;
  /** The last failed call's `errno`. Any call in between may change it, so it is read right after the failure. */
  errno(): number;
  read(fd: number, request: SocketRead): void;
  shutdown(fd: number, how: number): void;
  close(fd: number): void;
}

interface BrokerPair {
  readonly channel: BrokerChannel;
  readonly childFd: number;
  closeChildFd(): void;
}

/** The host's end, and what it counts: the descriptor closes only once no read or write is in flight. */
interface HostEnd {
  readonly hostFd: number;
  readonly calls: BrokerSocketCalls;
  isClosed(): boolean;
  onStart(): void;
  onEnd(): void;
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

function trySendSlice({ hostFd, calls }: HostEnd, slice: Uint8Array): SendOutcome {
  const sent = calls.send(hostFd, slice);
  if (sent > 0) {
    return { kind: "sent", count: sent };
  }
  if (sent === 0) {
    throw new Error("Broker channel send returned zero bytes");
  }
  const code = calls.errno();
  if (code === EINTR) {
    return { kind: "retry" };
  }
  if (code === calls.wouldBlock) {
    return { kind: "wait" };
  }
  throw new Error(`Broker channel send failed with errno ${code}`);
}

function drainSend(
  host: HostEnd,
  bytes: Uint8Array,
  startOffset: number,
): { readonly nextOffset: number; readonly shouldWait: boolean } {
  let offset = startOffset;
  while (offset < bytes.byteLength) {
    if (host.isClosed()) {
      throw new Error("Broker channel is closed");
    }
    const outcome = trySendSlice(host, bytes.subarray(offset));
    if (outcome.kind === "sent") {
      offset += outcome.count;
    } else if (outcome.kind === "wait") {
      return { nextOffset: offset, shouldWait: true };
    }
  }
  return { nextOffset: offset, shouldWait: false };
}

function sendAll(host: HostEnd, bytes: Uint8Array): Promise<void> {
  const deadline = Date.now() + WRITE_TIMEOUT_MS;
  let offset = 0;

  const step = (): Promise<void> => {
    try {
      const { nextOffset, shouldWait } = drainSend(host, bytes, offset);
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

function readHostEnd(host: HostEnd): Promise<Uint8Array | null> {
  if (host.isClosed()) {
    return Promise.resolve(null);
  }
  const buffer = new Uint8Array(READ_BYTES);
  host.onStart();
  const deferred = Promise.withResolvers<Uint8Array | null>();
  const onRead = (error: Error | null, bytesRead: number): void => {
    host.onEnd();
    if (error !== null) {
      if (host.isClosed()) {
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
  };
  host.calls.read(host.hostFd, { buffer, onRead });
  return deferred.promise;
}

/**
 * The channel over an open socketpair. Pass `childFd` in Bun.spawn's stdio[3] so the child receives it as fd 3, then
 * call `closeChildFd()` in the parent immediately after spawn.
 */
function createBrokerPair([hostFd, childFd]: SocketPair, calls: BrokerSocketCalls): BrokerPair {
  let hostClosed = false;
  let hostFdClosed = false;
  let inFlight = 0;

  const closeHostFdIfIdle = (): void => {
    if (hostClosed && !hostFdClosed && inFlight === 0) {
      hostFdClosed = true;
      calls.close(hostFd);
    }
  };
  const closeHost = (): void => {
    if (!hostClosed) {
      hostClosed = true;
      calls.shutdown(hostFd, SHUT_RDWR);
      closeHostFdIfIdle();
    }
  };
  const host: HostEnd = {
    hostFd,
    calls,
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
    get isClosed(): boolean {
      return hostClosed;
    },
    read: (): Promise<Uint8Array | null> => readHostEnd(host),
    write(chunk: Uint8Array | string): Promise<void> {
      if (hostClosed) {
        return Promise.reject(new Error("Broker channel is closed"));
      }
      host.onStart();
      return sendAll(host, toBytes(chunk)).finally(() => {
        host.onEnd();
      });
    },
    close: closeHost,
  };

  return {
    channel,
    childFd,
    closeChildFd: (): void => {
      calls.close(childFd);
    },
  };
}

export type { BrokerPair, BrokerSocketCalls, SocketRead };
export { createBrokerPair };
