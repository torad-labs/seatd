import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { INBOX_MAX_LINE_BYTES, INBOX_PROTOCOL_VERSION } from "@seatd/protocol/inbox";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, type Result } from "@seatd/protocol/protocol-result";

/*
 * Unix socket line-exchange driver for `@seatd/client/inbox` (`<root>/inbox/<seat>.sock`, docs/harness-profiles.md).
 */

const LINE_FEED = 0x0a;
const NEWLINE_BYTES = 1;
const EMPTY_BYTES = new Uint8Array(0);

interface InboxExchangeFailure {
  readonly code: "UNREACHABLE" | "REFUSED" | "PROTOCOL";
  readonly reason: string;
  readonly answer?: JsonObject | undefined;
}

interface InboxIo {
  writeRequest(payload: JsonObject): void;
}

/**
 * `onLine` settles the exchange by returning a `Result`, ok or refused, the moment an answer decides it: a live
 * daemon keeps the socket open after a refusal (docs/harness-profiles.md section 4), so waiting for the close could wait
 * forever. `onClosed` speaks only for a socket that closed before any answer settled the exchange.
 */
interface InboxExchangeHandlers<Outcome> {
  onOpen(): void;
  onLine(answer: JsonObject): Result<Outcome, InboxExchangeFailure> | undefined;
  onClosed(): Result<Outcome, InboxExchangeFailure>;
}

/** Minimal socket surface the exchange needs: write bytes and terminate on settle. */
interface InboxSocket {
  write(bytes: Uint8Array): number;
  terminate(): void;
}

/** Callbacks the socket edge delivers to an exchange. */
interface InboxSocketCallbacks {
  open(socket: InboxSocket): void;
  chunk(socket: InboxSocket, bytes: Uint8Array): void;
  drain(socket: InboxSocket): void;
  close(): void;
  error(socket: InboxSocket, cause: Error): void;
}

type InboxSocketConnect = (socketPath: string, callbacks: InboxSocketCallbacks) => Promise<void>;

interface InboxExchangeOptions {
  readonly connect?: InboxSocketConnect | undefined;
}

interface ExchangeBridge<Outcome> {
  readonly handlers: InboxExchangeHandlers<Outcome>;
  setSocket(socket: InboxSocket): void;
  flush(): void;
  isSettled(): boolean;
  finish(outcome: Result<Outcome, InboxExchangeFailure>): void;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) {
    return right;
  }
  if (right.byteLength === 0) {
    return left;
  }
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left);
  joined.set(right, left.byteLength);
  return joined;
}

function parseAnswerLine(line: string): JsonObject | undefined {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!isJsonObjectValue(parsed)) {
    return undefined;
  }
  return parsed;
}

function lineTooLongFailure(): Result<never, InboxExchangeFailure> {
  return err({ code: "PROTOCOL", reason: `inbox answer line exceeds ${INBOX_MAX_LINE_BYTES} bytes` });
}

function doesFirstLineExceedLimit(carryBytes: number, chunk: Uint8Array): boolean {
  const firstNewline = chunk.indexOf(LINE_FEED);
  if (firstNewline === -1) {
    return carryBytes + chunk.byteLength > INBOX_MAX_LINE_BYTES;
  }
  return carryBytes + firstNewline > INBOX_MAX_LINE_BYTES;
}

function writeSocketChunk(socket: InboxSocket, bytes: Uint8Array): number | string {
  try {
    return socket.write(bytes);
  } catch (error) {
    return errorMessageOf(error);
  }
}

/**
 * Writes queued outbound chunks until the socket stops accepting or fails, keeping any unwritten tail at the
 * head of the queue for the next `drain` event.
 */
function drainOutbound(
  outbound: Uint8Array[],
  socket: InboxSocket,
  onFailed: (reason: string) => void,
): void {
  while (outbound.length > 0) {
    const [head] = outbound;
    if (head === undefined) {
      outbound.shift();
    } else {
      const written = writeSocketChunk(socket, head);
      if (typeof written === "string") {
        onFailed(written);
        return;
      }
      if (written < 0) {
        onFailed("inbox socket write failed");
        return;
      }
      if (written < head.byteLength) {
        outbound[0] = head.subarray(written);
        return;
      }
      outbound.shift();
    }
  }
}

function handleDecodedLine<Outcome>(
  rawLine: string,
  handlers: InboxExchangeHandlers<Outcome>,
): Result<Outcome, InboxExchangeFailure> | undefined {
  if (rawLine.length === 0) {
    return undefined;
  }
  const parsed = parseAnswerLine(rawLine);
  if (parsed === undefined) {
    return err({ code: "PROTOCOL", reason: `inbox returned non-JSON line: ${rawLine}` });
  }
  return handlers.onLine(parsed);
}

function drainCombinedLines<Outcome>(
  combined: Uint8Array,
  decoder: TextDecoder,
  bridge: ExchangeBridge<Outcome>,
): Uint8Array {
  let offset = 0;
  while (!bridge.isSettled()) {
    const newline = combined.indexOf(LINE_FEED, offset);
    if (newline === -1) {
      if (combined.byteLength - offset > INBOX_MAX_LINE_BYTES) {
        bridge.finish(lineTooLongFailure());
        return EMPTY_BYTES;
      }
      return combined.slice(offset);
    }
    if (newline - offset > INBOX_MAX_LINE_BYTES) {
      bridge.finish(lineTooLongFailure());
      return EMPTY_BYTES;
    }
    const rawLine = decoder.decode(combined.subarray(offset, newline)).trim();
    offset = newline + NEWLINE_BYTES;
    const settled = handleDecodedLine(rawLine, bridge.handlers);
    if (settled !== undefined) {
      bridge.finish(settled);
      return EMPTY_BYTES;
    }
  }
  return EMPTY_BYTES;
}

async function connectUnixSocket(socketPath: string, callbacks: InboxSocketCallbacks): Promise<void> {
  await Bun.connect({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      open: (opened: Bun.Socket<undefined>): void => callbacks.open(opened),
      data: (opened: Bun.Socket<undefined>, received: Uint8Array): void => callbacks.chunk(opened, received),
      drain: (opened: Bun.Socket<undefined>): void => callbacks.drain(opened),
      close: (): void => callbacks.close(),
      error: (opened: Bun.Socket<undefined>, cause: Error): void => callbacks.error(opened, cause),
    },
  });
}

function createExchangeCallbacks<Outcome>(bridge: ExchangeBridge<Outcome>): InboxSocketCallbacks {
  const decoder = new TextDecoder();
  let carry: Uint8Array = EMPTY_BYTES;
  return {
    open(opened: InboxSocket): void {
      bridge.setSocket(opened);
      bridge.flush();
      if (!bridge.isSettled()) {
        bridge.handlers.onOpen();
      }
    },
    chunk(_opened: InboxSocket, received: Uint8Array): void {
      if (bridge.isSettled() || received.byteLength === 0) {
        return;
      }
      if (doesFirstLineExceedLimit(carry.byteLength, received)) {
        carry = EMPTY_BYTES;
        bridge.finish(lineTooLongFailure());
        return;
      }
      carry = drainCombinedLines(concatBytes(carry, received), decoder, bridge);
    },
    drain: (): void => bridge.flush(),
    close: (): void => {
      if (!bridge.isSettled()) {
        bridge.finish(bridge.handlers.onClosed());
      }
    },
    error: (_opened: InboxSocket, cause: Error): void =>
      bridge.finish(err({ code: "UNREACHABLE", reason: cause.message })),
  };
}

async function runInboxExchange<Outcome>(
  socketPath: string,
  drive: (io: InboxIo) => InboxExchangeHandlers<Outcome>,
  options?: InboxExchangeOptions,
): Promise<Result<Outcome, InboxExchangeFailure>> {
  const deferred = Promise.withResolvers<Result<Outcome, InboxExchangeFailure>>();
  const encoder = new TextEncoder();
  const outbound: Uint8Array[] = [];
  let isSettled = false;
  let socketRef: InboxSocket | undefined;
  const finish = (outcome: Result<Outcome, InboxExchangeFailure>): void => {
    if (!isSettled) {
      isSettled = true;
      outbound.length = 0;
      socketRef?.terminate();
      deferred.resolve(outcome);
    }
  };
  const flush = (): void => {
    if (!isSettled && socketRef !== undefined) {
      drainOutbound(outbound, socketRef, (reason: string) => finish(err({ code: "UNREACHABLE", reason })));
    }
  };
  const handlers = drive({
    writeRequest: (payload: JsonObject): void => {
      if (isSettled) {
        return;
      }
      const encoded = encoder.encode(`${JSON.stringify({ v: INBOX_PROTOCOL_VERSION, ...payload })}\n`);
      if (encoded.byteLength - NEWLINE_BYTES > INBOX_MAX_LINE_BYTES) {
        finish(err({ code: "PROTOCOL", reason: `inbox request exceeds ${INBOX_MAX_LINE_BYTES} bytes` }));
        return;
      }
      outbound.push(encoded);
      flush();
    },
  });
  const setSocket = (opened: InboxSocket): void => {
    socketRef = opened;
  };
  const callbacks = createExchangeCallbacks({
    handlers,
    setSocket,
    flush,
    isSettled: (): boolean => isSettled,
    finish,
  });
  try {
    await (options?.connect ?? connectUnixSocket)(socketPath, callbacks);
  } catch (error) {
    finish(err({ code: "UNREACHABLE", reason: `no turn inbox at ${socketPath} (${errorMessageOf(error)})` }));
  }
  return await deferred.promise;
}

export type {
  InboxExchangeFailure,
  InboxExchangeHandlers,
  InboxExchangeOptions,
  InboxIo,
  InboxSocket,
  InboxSocketCallbacks,
  InboxSocketConnect,
};
export { runInboxExchange };
