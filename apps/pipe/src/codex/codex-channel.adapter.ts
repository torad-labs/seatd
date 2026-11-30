import type { AcpAnswer, AcpConnection, JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { bytesOfReadable, linesOfBytes } from "../acp/acp-files.adapter.ts";
import { isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";

interface CodexChannelEdges {
  readonly stdin: Pick<Bun.FileSink, "write" | "flush">;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  close(): void;
  onError?(line: string): void;
}

const STDERR_TAIL_LIMIT = 4096;
const CLOSED_PIPE_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ECONNRESET",
  "EBADF",
]);

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isClosedPipeError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    CLOSED_PIPE_CODES.has(error.code)
  );
}

function appendStderrTail(channel: CodexChannel, line: string): void {
  channel.stderrTail = `${channel.stderrTail}${line}\n`.slice(-STDERR_TAIL_LIMIT);
}

function reportChannelError(channel: CodexChannel, label: string, error: unknown): void {
  const message = `seatd-pipe --codex: ${label} failed: ${describeError(error)}`;
  appendStderrTail(channel, message);
  channel.edges.onError?.(message);
}

function reportWriteError(channel: CodexChannel, label: string, error: unknown): void {
  if (channel.isEnded || isClosedPipeError(error)) {
    return;
  }
  reportChannelError(channel, label, error);
}

interface CodexChannel {
  readonly edges: CodexChannelEdges;
  readonly encoder: TextEncoder;
  readonly pending: Map<number, PromiseWithResolvers<AcpAnswer>>;
  readonly queue: JsonRecord[];
  waiter: PromiseWithResolvers<IteratorResult<JsonRecord>> | undefined;
  isEnded: boolean;
  nextId: number;
  stderrTail: string;
}

function pushIncoming(channel: CodexChannel, message: JsonRecord): void {
  if (channel.waiter !== undefined) {
    const target = channel.waiter;
    channel.waiter = undefined;
    target.resolve({ value: message, done: false });
    return;
  }
  channel.queue.push(message);
}

function finishChannel(channel: CodexChannel): void {
  channel.isEnded = true;
  for (const deferred of channel.pending.values()) {
    deferred.resolve({ kind: "ended" });
  }
  channel.pending.clear();
  if (channel.waiter !== undefined) {
    const target = channel.waiter;
    channel.waiter = undefined;
    target.resolve({ value: undefined, done: true });
  }
}

function writeChannelJson(channel: CodexChannel, payload: JsonRecord): boolean {
  if (channel.isEnded) {
    return false;
  }
  try {
    // A child that exits between our isEnded check and its stdout EOF fails the write asynchronously (EPIPE);
    // the drain's EOF settles every pending request, while any unexpected write failure is reported.
    void Promise.resolve(
      channel.edges.stdin.write(channel.encoder.encode(`${JSON.stringify(payload)}\n`)),
    ).catch((error: unknown) => {
      reportWriteError(channel, "stdin write", error);
    });
    void Promise.resolve(channel.edges.stdin.flush()).catch((error: unknown) => {
      reportWriteError(channel, "stdin flush", error);
    });
    return true;
  } catch (error: unknown) {
    reportWriteError(channel, "stdin write", error);
    return false;
  }
}

function handleCodexLine(channel: CodexChannel, line: string): void {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return;
    }
    throw error;
  }
  if (!isJsonRecord(parsed)) {
    return;
  }
  const id = numberField(parsed, "id");
  const method = stringField(parsed, "method");
  if (id !== undefined && method === undefined) {
    const deferred = channel.pending.get(id);
    if (deferred !== undefined) {
      channel.pending.delete(id);
      const result = recordField(parsed, "result");
      const errorRecord = recordField(parsed, "error");
      if (result === undefined) {
        deferred.resolve({
          kind: "refused",
          code: numberField(errorRecord, "code") ?? 0,
          message: stringField(errorRecord, "message") ?? "unknown error",
        });
      } else {
        deferred.resolve({ kind: "result", result });
      }
    }
    return;
  }
  pushIncoming(channel, parsed);
}

function startDrains(channel: CodexChannel): void {
  void (async (): Promise<void> => {
    try {
      for await (const line of linesOfBytes(bytesOfReadable(channel.edges.stdout))) {
        handleCodexLine(channel, line);
      }
    } catch (error: unknown) {
      reportChannelError(channel, "stdout read", error);
    } finally {
      finishChannel(channel);
    }
  })().catch((error: unknown) => {
    reportChannelError(channel, "stdout drain", error);
    finishChannel(channel);
  });
  void (async (): Promise<void> => {
    try {
      for await (const line of linesOfBytes(bytesOfReadable(channel.edges.stderr))) {
        appendStderrTail(channel, line);
      }
    } catch (error: unknown) {
      reportChannelError(channel, "stderr read", error);
    }
  })().catch((error: unknown) => {
    reportChannelError(channel, "stderr drain", error);
  });
}

function requestChannel(
  channel: CodexChannel,
  request: { readonly method: string; readonly params: JsonRecord },
): Promise<AcpAnswer> {
  if (channel.isEnded) {
    return Promise.resolve({ kind: "ended" });
  }
  const id = channel.nextId;
  channel.nextId += 1;
  const deferred = Promise.withResolvers<AcpAnswer>();
  channel.pending.set(id, deferred);
  if (!writeChannelJson(channel, { jsonrpc: "2.0", id, ...request })) {
    channel.pending.delete(id);
    return Promise.resolve({ kind: "ended" });
  }
  return deferred.promise;
}

function connectionOfChannel(channel: CodexChannel): AcpConnection {
  return {
    request: (method: string, params: JsonRecord): Promise<AcpAnswer> =>
      requestChannel(channel, { method, params }),
    post: (method: string, params: JsonRecord): number | undefined => {
      const id = channel.nextId;
      channel.nextId += 1;
      if (!writeChannelJson(channel, { jsonrpc: "2.0", id, method, params })) {
        return undefined;
      }
      return id;
    },
    notify: (method: string, params: JsonRecord): boolean =>
      writeChannelJson(channel, { jsonrpc: "2.0", method, params }),
    respond: (id: JsonValue, result: JsonRecord): boolean =>
      writeChannelJson(channel, { jsonrpc: "2.0", id, result }),
    refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean =>
      writeChannelJson(channel, {
        jsonrpc: "2.0",
        id,
        error: { code: failure.code, message: failure.message },
      }),
    incoming: (): AsyncIterable<JsonRecord> => ({
      [Symbol.asyncIterator]: (): AsyncIterator<JsonRecord> => ({
        next: (): Promise<IteratorResult<JsonRecord>> => {
          const buffered = channel.queue.shift();
          if (buffered !== undefined) {
            return Promise.resolve({ value: buffered, done: false });
          }
          if (channel.isEnded) {
            return Promise.resolve({ value: undefined, done: true });
          }
          const nextWaiter = Promise.withResolvers<IteratorResult<JsonRecord>>();
          channel.waiter = nextWaiter;
          return nextWaiter.promise;
        },
      }),
    }),
    lastWords: (): string => channel.stderrTail,
    close: (): void => channel.edges.close(),
  };
}

function createCodexChannel(edges: CodexChannelEdges): AcpConnection {
  const channel: CodexChannel = {
    edges,
    encoder: new TextEncoder(),
    pending: new Map(),
    queue: [],
    waiter: undefined,
    isEnded: false,
    nextId: 1,
    stderrTail: "",
  };
  startDrains(channel);
  return connectionOfChannel(channel);
}

export { createCodexChannel, describeError, isClosedPipeError };
