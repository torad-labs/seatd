import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { bytesOfReadable, linesOfBytes } from "./acp-files.adapter.ts";
import { isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Subprocess stdio lifecycle helpers for `acp-channel.adapter.ts`: stdout/stderr drains, JSON-RPC line dispatch,
 * exit watching with drain grace, broken-pipe settlement, and SIGTERM-to-SIGKILL close escalation.
 */

const STDERR_TAIL_LIMIT = 4096;
/** How long a channel still reads its child's stdout after the child exits; the Codex channel waits the same. */
const EXIT_DRAIN_GRACE_MS = 250;
const CLOSE_KILL_GRACE_MS = 3000;
const EXPECTED_PIPE_CLOSE = new Set(["EPIPE", "EBADF", "ERR_STREAM_DESTROYED"]);

interface PendingRequest {
  readonly deferred: PromiseWithResolvers<AcpAnswer>;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;
type AgyProcess = Pick<Child, "stdout" | "stderr" | "exited" | "exitCode" | "signalCode" | "kill"> & {
  readonly stdin: Pick<Child["stdin"], "write" | "flush" | "end">;
};

interface AgyChannel {
  readonly proc: AgyProcess;
  readonly encoder: TextEncoder;
  readonly pending: Map<number, PendingRequest>;
  readonly queue: JsonRecord[];
  /** Settled when the channel ends: a write still waiting on a child that reads nothing waits no longer. */
  readonly ended: PromiseWithResolvers<false>;
  readonly controlTimeoutMs: number;
  waiter: PromiseWithResolvers<IteratorResult<JsonRecord>> | undefined;
  exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
  killTimer: ReturnType<typeof setTimeout> | undefined;
  isEnded: boolean;
  isClosing: boolean;
  nextId: number;
  stderrTail: string;
}

function hasProcessExited(proc: AgyProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function clearExitGrace(channel: AgyChannel): void {
  if (channel.exitGraceTimer !== undefined) {
    clearTimeout(channel.exitGraceTimer);
    channel.exitGraceTimer = undefined;
  }
}

function finishChannel(channel: AgyChannel): void {
  if (channel.isEnded) {
    return;
  }
  channel.isEnded = true;
  channel.ended.resolve(false);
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

function scheduleExitGrace(channel: AgyChannel): void {
  if (channel.isEnded || channel.exitGraceTimer !== undefined) {
    return;
  }
  channel.exitGraceTimer = setTimeout(() => {
    channel.exitGraceTimer = undefined;
    finishChannel(channel);
  }, EXIT_DRAIN_GRACE_MS);
  channel.exitGraceTimer.unref();
}

function noteWriteFailure(channel: AgyChannel, error: unknown): void {
  const code = errorCode(error);
  const isPipeClose = code !== undefined && EXPECTED_PIPE_CLOSE.has(code);
  if (!(channel.isEnded || isPipeClose)) {
    process.stderr.write(`seatd-pipe: ACP stdin write failed: ${describeError(error)}\n`);
  }
  // What the child said before it closed its input is still read.
  if (isPipeClose) {
    scheduleExitGrace(channel);
  }
}

function closeChannel(channel: AgyChannel): void {
  finishChannel(channel);
  if (channel.isClosing) {
    return;
  }
  channel.isClosing = true;
  try {
    void Promise.resolve(channel.proc.stdin.end()).catch((error: unknown) =>
      noteWriteFailure(channel, error),
    );
  } catch (error: unknown) {
    noteWriteFailure(channel, error);
  }
  if (!hasProcessExited(channel.proc)) {
    channel.proc.kill("SIGTERM");
    channel.killTimer = setTimeout(() => {
      channel.killTimer = undefined;
      if (!hasProcessExited(channel.proc)) {
        channel.proc.kill("SIGKILL");
      }
    }, CLOSE_KILL_GRACE_MS);
    channel.killTimer.unref();
  }
}

/** Synchronous senders observe immediate refusal; delivery-sensitive callers await both sink operations. */
function sendChannelJson(channel: AgyChannel, payload: JsonRecord): boolean | Promise<boolean> {
  // Once Bun has seen the child exit, it takes what is written as written.
  if (channel.isEnded || hasProcessExited(channel.proc)) {
    return false;
  }
  try {
    const { stdin } = channel.proc;
    const written = stdin.write(channel.encoder.encode(`${JSON.stringify(payload)}\n`));
    let flushed: number | Promise<number>;
    if (typeof written === "number") {
      flushed = stdin.flush();
    } else {
      flushed = written.then(() => stdin.flush());
    }
    if (typeof flushed === "number") {
      return true;
    }
    const delivered = flushed.then(
      () => true,
      (error: unknown) => {
        noteWriteFailure(channel, error);
        return false;
      },
    );
    // A child that reads nothing never takes the write: the wait ends with the channel, as a request's does.
    return Promise.race([delivered, channel.ended.promise]);
  } catch (error: unknown) {
    noteWriteFailure(channel, error);
    return false;
  }
}

function writeChannelJson(channel: AgyChannel, payload: JsonRecord): boolean {
  return sendChannelJson(channel, payload) !== false;
}

function resolvePending(channel: AgyChannel, id: number, parsed: JsonRecord): void {
  const entry = channel.pending.get(id);
  if (entry === undefined) {
    return;
  }
  channel.pending.delete(id);
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer);
  }
  const errorRecord = recordField(parsed, "error");
  // JSON-RPC's success carries any result, null included, as an agent whose handler returns nothing sends it.
  if (errorRecord === undefined && "result" in parsed) {
    entry.deferred.resolve({ kind: "result", result: recordField(parsed, "result") ?? {} });
    return;
  }
  entry.deferred.resolve({
    kind: "refused",
    code: numberField(errorRecord, "code") ?? 0,
    message: stringField(errorRecord, "message") ?? "unknown error",
  });
}

function handleAgyLine(channel: AgyChannel, line: string): void {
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
    resolvePending(channel, id, parsed);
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

function startChannelDrains(channel: AgyChannel): void {
  void channel.proc.exited.then(
    () => {
      if (channel.killTimer !== undefined) {
        clearTimeout(channel.killTimer);
        channel.killTimer = undefined;
      }
      // An earlier write that was refused may have begun one already: what is left to say has all of it from here.
      clearExitGrace(channel);
      scheduleExitGrace(channel);
    },
    (error: unknown) => {
      if (channel.killTimer !== undefined) {
        clearTimeout(channel.killTimer);
        channel.killTimer = undefined;
      }
      process.stderr.write(`seatd-pipe: ACP child exit watch failed: ${describeError(error)}\n`);
      finishChannel(channel);
    },
  );
  void (async (): Promise<void> => {
    try {
      for await (const line of linesOfBytes(bytesOfReadable(channel.proc.stdout))) {
        if (channel.isEnded) {
          break;
        }
        handleAgyLine(channel, line);
      }
    } catch (error: unknown) {
      channel.stderrTail = `${channel.stderrTail}[stdout drain error: ${describeError(error)}]\n`.slice(
        -STDERR_TAIL_LIMIT,
      );
    } finally {
      finishChannel(channel);
    }
  })().catch((error: unknown) => {
    process.stderr.write(`seatd-pipe: ACP stdout drain failed: ${describeError(error)}\n`);
    finishChannel(channel);
  });
  void (async (): Promise<void> => {
    try {
      for await (const line of linesOfBytes(bytesOfReadable(channel.proc.stderr))) {
        channel.stderrTail = `${channel.stderrTail}${line}\n`.slice(-STDERR_TAIL_LIMIT);
      }
    } catch (error: unknown) {
      channel.stderrTail = `${channel.stderrTail}[stderr drain error: ${describeError(error)}]\n`.slice(
        -STDERR_TAIL_LIMIT,
      );
    }
  })().catch((error: unknown) => {
    process.stderr.write(`seatd-pipe: ACP stderr drain failed: ${describeError(error)}\n`);
  });
}

export type { AgyChannel };
export { closeChannel, EXIT_DRAIN_GRACE_MS, sendChannelJson, startChannelDrains, writeChannelJson };
