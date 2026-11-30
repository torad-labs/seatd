import type { AcpAnswer, AcpConnection, JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { describeError, errorCode } from "../acp/acp-error.policy.ts";
import { bytesOfReadable, linesOfBytes } from "../acp/acp-files.adapter.ts";
import { isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";

interface CodexChannelEdges {
  readonly stdin: Pick<Bun.FileSink, "write" | "flush">;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly requestTimeoutMs?: number | undefined;
  close(): void;
  onError?(line: string): void;
}

interface PendingRequest {
  readonly deferred: PromiseWithResolvers<AcpAnswer>;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

const STDERR_TAIL_LIMIT = 4096;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const CLOSED_PIPE_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ECONNRESET",
  "EBADF",
]);

function isClosedPipeError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && CLOSED_PIPE_CODES.has(code);
}

function appendStderrTail(channel: CodexChannel, line: string): void {
  channel.stderrTail = `${channel.stderrTail}${line}\n`.slice(-STDERR_TAIL_LIMIT);
}

function reportChannelMessage(channel: CodexChannel, message: string): void {
  appendStderrTail(channel, message);
  channel.edges.onError?.(message);
}

function failWrite(channel: CodexChannel, label: string, error: unknown): void {
  if (!(channel.isEnded || isClosedPipeError(error))) {
    reportChannelMessage(channel, `seatd-pipe --codex: ${label} failed: ${describeError(error)}`);
  }
  finishChannel(channel);
}

interface CodexChannel {
  readonly edges: CodexChannelEdges;
  readonly encoder: TextEncoder;
  readonly pending: Map<number, PendingRequest>;
  readonly queue: JsonRecord[];
  readonly requestTimeoutMs: number;
  writeChain: Promise<void>;
  waiter: PromiseWithResolvers<IteratorResult<JsonRecord>> | undefined;
  isEnded: boolean;
  isClosed: boolean;
  nextId: number;
  stderrTail: string;
}

function finishChannel(channel: CodexChannel): void {
  if (channel.isEnded) {
    return;
  }
  channel.isEnded = true;
  for (const entry of channel.pending.values()) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    entry.deferred.resolve({ kind: "ended" });
  }
  channel.pending.clear();
  if (channel.waiter !== undefined) {
    const target = channel.waiter;
    channel.waiter = undefined;
    target.resolve({ value: undefined, done: true });
  }
}

function closeCodexChannel(channel: CodexChannel): void {
  finishChannel(channel);
  if (channel.isClosed) {
    return;
  }
  channel.isClosed = true;
  channel.edges.close();
}

function writeChannelJson(channel: CodexChannel, payload: JsonRecord): boolean {
  if (channel.isEnded) {
    return false;
  }
  let bytes: Uint8Array;
  try {
    bytes = channel.encoder.encode(`${JSON.stringify(payload)}\n`);
  } catch (error: unknown) {
    failWrite(channel, "stdin encode", error);
    return false;
  }
  // Serialize write + flush so concurrent RPCs/notifications never interleave, and settle pending on error.
  const nextWrite = channel.writeChain.then(async (): Promise<void> => {
    if (channel.isEnded) {
      return;
    }
    await channel.edges.stdin.write(bytes);
    await channel.edges.stdin.flush();
  });
  channel.writeChain = nextWrite.catch((error: unknown): void => {
    failWrite(channel, "stdin write", error);
  });
  return true;
}

function resolvePendingResponse(channel: CodexChannel, id: number, parsed: JsonRecord): void {
  const entry = channel.pending.get(id);
  if (entry === undefined) {
    return;
  }
  channel.pending.delete(id);
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer);
  }
  const errorRecord = recordField(parsed, "error");
  if (errorRecord !== undefined) {
    entry.deferred.resolve({
      kind: "refused",
      code: numberField(errorRecord, "code") ?? 0,
      message: stringField(errorRecord, "message") ?? "unknown error",
    });
    return;
  }
  if ("result" in parsed) {
    entry.deferred.resolve({ kind: "result", result: recordField(parsed, "result") ?? {} });
    return;
  }
  entry.deferred.resolve({ kind: "refused", code: 0, message: "unknown error" });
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
  if (id !== undefined && stringField(parsed, "method") === undefined) {
    resolvePendingResponse(channel, id, parsed);
    return;
  }
  if (channel.waiter !== undefined) {
    const target = channel.waiter;
    channel.waiter = undefined;
    target.resolve({ value: parsed, done: false });
    return;
  }
  channel.queue.push(parsed);
}

function startDrains(channel: CodexChannel): void {
  void (async (): Promise<void> => {
    try {
      for await (const line of linesOfBytes(bytesOfReadable(channel.edges.stdout))) {
        if (channel.isEnded) {
          break;
        }
        handleCodexLine(channel, line);
      }
    } finally {
      finishChannel(channel);
    }
  })().catch((error: unknown) => {
    reportChannelMessage(channel, `seatd-pipe --codex: stdout read failed: ${describeError(error)}`);
    finishChannel(channel);
  });
  void (async (): Promise<void> => {
    for await (const line of linesOfBytes(bytesOfReadable(channel.edges.stderr))) {
      appendStderrTail(channel, line);
    }
  })().catch((error: unknown) => {
    reportChannelMessage(channel, `seatd-pipe --codex: stderr read failed: ${describeError(error)}`);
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (channel.requestTimeoutMs > 0) {
    timer = setTimeout(() => {
      const entry = channel.pending.get(id);
      if (entry === undefined) {
        return;
      }
      channel.pending.delete(id);
      reportChannelMessage(
        channel,
        `seatd-pipe --codex: RPC "${request.method}" timed out after ${channel.requestTimeoutMs}ms`,
      );
      entry.deferred.resolve({ kind: "ended" });
      closeCodexChannel(channel);
    }, channel.requestTimeoutMs);
    timer.unref();
  }
  channel.pending.set(id, { deferred, timer });
  if (!writeChannelJson(channel, { jsonrpc: "2.0", id, ...request })) {
    channel.pending.delete(id);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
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
    close: (): void => closeCodexChannel(channel),
  };
}

function createCodexChannel(edges: CodexChannelEdges): AcpConnection {
  const channel: CodexChannel = {
    edges,
    encoder: new TextEncoder(),
    pending: new Map(),
    queue: [],
    requestTimeoutMs: edges.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    writeChain: Promise.resolve(),
    waiter: undefined,
    isEnded: false,
    isClosed: false,
    nextId: 1,
    stderrTail: "",
  };
  startDrains(channel);
  return connectionOfChannel(channel);
}

export { createCodexChannel, isClosedPipeError };
