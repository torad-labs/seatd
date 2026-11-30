import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { INBOX_PROTOCOL_VERSION } from "@seatd/protocol/inbox";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, type Result } from "@seatd/protocol/protocol-result";

/*
 * Unix socket line-exchange driver for `@seatd/client/inbox` (`<root>/inbox/<seat>.sock`, 34-seat-inbox.md).
 */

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
 * daemon keeps the socket open after a refusal (34-seat-inbox.md section 4), so waiting for the close could wait
 * forever. `onClosed` speaks only for a socket that closed before any answer settled the exchange.
 */
interface InboxExchangeHandlers<Outcome> {
  onOpen(): void;
  onLine(answer: JsonObject): Result<Outcome, InboxExchangeFailure> | undefined;
  onClosed(): Result<Outcome, InboxExchangeFailure>;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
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

function createChunkConsumer<Outcome>(
  onAnswer: (answer: JsonObject) => Result<Outcome, InboxExchangeFailure> | undefined,
  finish: (outcome: Result<Outcome, InboxExchangeFailure>) => void,
): (bytes: Uint8Array) => void {
  const decoder = new TextDecoder();
  let carry = "";
  return (bytes: Uint8Array): void => {
    carry += decoder.decode(bytes, { stream: true });
    let newline = carry.indexOf("\n");
    while (newline >= 0) {
      const rawLine = carry.slice(0, newline).trim();
      carry = carry.slice(newline + 1);
      if (rawLine.length > 0) {
        const parsed = parseAnswerLine(rawLine);
        if (parsed === undefined) {
          finish(err({ code: "PROTOCOL", reason: `inbox returned non-JSON line: ${rawLine}` }));
          return;
        }
        const settled = onAnswer(parsed);
        if (settled !== undefined) {
          finish(settled);
          return;
        }
      }
      newline = carry.indexOf("\n");
    }
  };
}

async function runInboxExchange<Outcome>(
  socketPath: string,
  drive: (io: InboxIo) => InboxExchangeHandlers<Outcome>,
): Promise<Result<Outcome, InboxExchangeFailure>> {
  const deferred = Promise.withResolvers<Result<Outcome, InboxExchangeFailure>>();
  const encoder = new TextEncoder();
  let isSettled = false;
  let socketRef: Bun.Socket<undefined> | undefined;

  // Once settled nothing more is read, so the socket is closed outright rather than half-closed: a daemon that
  // keeps its side open must not keep this one, and this process, alive.
  const finish = (outcome: Result<Outcome, InboxExchangeFailure>): void => {
    if (!isSettled) {
      isSettled = true;
      socketRef?.terminate();
      deferred.resolve(outcome);
    }
  };
  const handlers = drive({
    writeRequest: (payload: JsonObject): void => {
      socketRef?.write(encoder.encode(`${JSON.stringify({ v: INBOX_PROTOCOL_VERSION, ...payload })}\n`));
    },
  });
  const consumeChunk = createChunkConsumer((answer) => handlers.onLine(answer), finish);

  try {
    await Bun.connect({
      unix: socketPath,
      socket: {
        binaryType: "uint8array",
        open(opened: Bun.Socket<undefined>): void {
          socketRef = opened;
          handlers.onOpen();
        },
        data(_opened: Bun.Socket<undefined>, chunk: Uint8Array): void {
          consumeChunk(chunk);
        },
        close(): void {
          finish(handlers.onClosed());
        },
        error(_opened: Bun.Socket<undefined>, cause: Error): void {
          finish(err({ code: "UNREACHABLE", reason: cause.message }));
        },
      },
    });
  } catch (error) {
    return err({ code: "UNREACHABLE", reason: `no turn inbox at ${socketPath} (${errorMessageOf(error)})` });
  }
  return await deferred.promise;
}

export type { InboxExchangeFailure, InboxExchangeHandlers, InboxIo };
export { runInboxExchange };
