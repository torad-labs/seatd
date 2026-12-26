import type { JsonRecord } from "../acp/acp.types.ts";
import { describeError, errorCode } from "../acp/acp-error.policy.ts";
import { bytesOfReadable, linesOfBytes } from "../acp/acp-files.adapter.ts";
import { isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";
import { noticeDecisionOf } from "./codex-notifications.policy.ts";

/*
 * Subprocess stdio lifecycle for `codex-channel.adapter.ts`: the serialized stdin writes, the stdout and stderr
 * drains, JSON-RPC line dispatch, and how the channel ends.
 */

/** How long the channel still reads its child's stdout after the child exits. */
const EXIT_DRAIN_GRACE_MS = 250;

interface CodexChannelEdges {
  readonly stdin: Pick<Bun.FileSink, "write" | "flush">;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /**
   * Settles when the child exits. Its stdout may outlive it, held open by something it started, so the channel ends a
   * short grace after the exit, by which time a reply the child printed before it went has been read.
   */
  readonly exited: Promise<unknown>;
  readonly requestTimeoutMs?: number | undefined;
  close(): void;
  onError?(line: string): void;
}

interface PendingRequest {
  readonly deferred: PromiseWithResolvers<CodexAnswer>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const STDERR_TAIL_LIMIT = 4096;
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
  if (isClosedPipeError(error)) {
    // What Codex said before it closed its input is still read.
    scheduleExitGrace(channel);
    return;
  }
  if (!channel.isEnded) {
    reportChannelMessage(channel, `seatd-pipe --codex: ${label} failed: ${describeError(error)}`);
  }
  finishChannel(channel);
}

interface CodexChannel {
  readonly edges: CodexChannelEdges;
  readonly encoder: TextEncoder;
  readonly pending: Map<number, PendingRequest>;
  /** The ids of Codex's own requests that nobody has answered yet, nor Codex said are resolved. */
  readonly openAsks: Set<unknown>;
  readonly queue: JsonRecord[];
  readonly requestTimeoutMs: number;
  writeChain: Promise<void>;
  exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
  waiter: PromiseWithResolvers<IteratorResult<JsonRecord>> | undefined;
  isEnded: boolean;
  isClosed: boolean;
  nextId: number;
  stderrTail: string;
}

function clearExitGrace(channel: CodexChannel): void {
  if (channel.exitGraceTimer !== undefined) {
    clearTimeout(channel.exitGraceTimer);
    channel.exitGraceTimer = undefined;
  }
}

function finishChannel(channel: CodexChannel): void {
  if (channel.isEnded) {
    return;
  }
  channel.isEnded = true;
  clearExitGrace(channel);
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

function scheduleExitGrace(channel: CodexChannel): void {
  if (channel.isEnded || channel.exitGraceTimer !== undefined) {
    return;
  }
  channel.exitGraceTimer = setTimeout(() => {
    channel.exitGraceTimer = undefined;
    finishChannel(channel);
  }, EXIT_DRAIN_GRACE_MS);
  channel.exitGraceTimer.unref();
}

function closeCodexChannel(channel: CodexChannel): void {
  finishChannel(channel);
  if (channel.isClosed) {
    return;
  }
  channel.isClosed = true;
  // Lines read but not yet taken belong to a Codex the session let go: none reaches whoever reads next.
  channel.queue.length = 0;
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
  // A channel the session closed hands nothing out, including what its child writes after.
  if (trimmed.length === 0 || channel.isClosed) {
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
  if (noticeDecisionOf(stringField(parsed, "method") ?? "").kind === "request-resolved") {
    channel.openAsks.delete(recordField(parsed, "params")?.requestId);
  } else if (parsed.id !== undefined) {
    channel.openAsks.add(parsed.id);
  }
  if (channel.waiter !== undefined) {
    const target = channel.waiter;
    channel.waiter = undefined;
    target.resolve({ value: parsed, done: false });
    return;
  }
  channel.queue.push(parsed);
}

function watchExit(channel: CodexChannel): void {
  void channel.edges.exited.then(
    () => {
      // An earlier write that was refused may have begun one already: what is left to say has all of it from here.
      clearExitGrace(channel);
      scheduleExitGrace(channel);
    },
    (error: unknown) => {
      reportChannelMessage(channel, `seatd-pipe --codex: child exit watch failed: ${describeError(error)}`);
      finishChannel(channel);
    },
  );
}

function startDrains(channel: CodexChannel): void {
  watchExit(channel);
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

export type { CodexChannel, CodexChannelEdges, PendingRequest };
export { closeCodexChannel, isClosedPipeError, reportChannelMessage, startDrains, writeChannelJson };
