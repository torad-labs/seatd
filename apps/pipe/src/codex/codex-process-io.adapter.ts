import type { SessionRecordStore, UserSessionTitle } from "../acp/acp.types.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { linesOfBytes } from "../acp/acp-files.adapter.ts";
import type { ByteReader } from "../pipe/pipe-stream.types.ts";
import { isClosedPipeError } from "./codex-channel-io.adapter.ts";

/*
 * Subprocess stdio, stdin-reader disposal, and serialized session-record helpers for `codex-process.adapter.ts`.
 */

type CodexProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

const CLOSE_KILL_GRACE_MS = 3000;
const closingProcesses = new WeakSet<CodexProcess>();

function writeCodexStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

function logCodexStreamError(label: string, error: unknown): void {
  if (!isClosedPipeError(error)) {
    writeCodexStderr(`seatd-pipe --codex: ${label}: ${describeError(error)}`);
  }
}

function isProcessAlive(proc: CodexProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

/** Closes child stdin, sends SIGTERM, and escalates to SIGKILL if the child does not exit in time. */
function closeCodexProcess(
  proc: CodexProcess,
  options?: { readonly killGraceMs?: number | undefined },
): void {
  if (closingProcesses.has(proc)) {
    return;
  }
  closingProcesses.add(proc);
  try {
    void Promise.resolve(proc.stdin.end()).catch((error: unknown) =>
      logCodexStreamError("closing child stdin failed", error),
    );
  } catch (error: unknown) {
    logCodexStreamError("closing child stdin failed", error);
  }
  if (!isProcessAlive(proc)) {
    return;
  }
  proc.kill("SIGTERM");
  const killGraceMs = options?.killGraceMs ?? CLOSE_KILL_GRACE_MS;
  const killTimer = setTimeout(() => {
    if (isProcessAlive(proc)) {
      proc.kill("SIGKILL");
    }
  }, killGraceMs);
  killTimer.unref();
  void proc.exited.then(
    () => {
      clearTimeout(killTimer);
    },
    (error: unknown) => {
      clearTimeout(killTimer);
      logCodexStreamError("child exit watch during close failed", error);
    },
  );
}

function stdinBytes(reader: ByteReader): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        const read = await reader.read();
        if (read.done) {
          return { value: undefined, done: true };
        }
        return { value: read.value, done: false };
      },
    }),
  };
}

/** Reads lines from `stream`, cancelling on abort and tolerating a locked reader during forced shutdown. */
function openCodexInput(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Disposable & { readonly lines: AsyncIterable<string> } {
  const reader = stream.getReader();
  const end = (): void => {
    void reader
      .cancel()
      .catch((error: unknown) => logCodexStreamError("cancelling stdin reader failed", error));
  };
  signal.addEventListener("abort", end, { once: true });
  return {
    lines: linesOfBytes(stdinBytes(reader)),
    [Symbol.dispose](): void {
      signal.removeEventListener("abort", end);
      try {
        reader.releaseLock();
      } catch (error: unknown) {
        if (!signal.aborted) {
          logCodexStreamError("releasing stdin reader lock failed", error);
        }
      }
    },
  };
}

/**
 * Serializes session-record writes without letting one transient write failure poison subsequent writes.
 * Once removal starts, it waits for any in-flight write to settle and never recreates the record.
 */
function ownedRecord(store: SessionRecordStore): SessionRecordStore {
  let written: Promise<void> = Promise.resolve();
  let removed: Promise<void> | undefined;
  const remove = (): Promise<void> => store.remove();
  const enqueue = (change: () => Promise<void>): Promise<void> => {
    if (removed !== undefined) {
      return removed;
    }
    const previous = written;
    const done = Promise.withResolvers<void>();
    written = done.promise;
    return previous.then(async (): Promise<void> => {
      try {
        await change();
      } finally {
        done.resolve();
      }
    });
  };
  return {
    write: (input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> =>
      enqueue(() => store.write(input)),
    rename: (title: UserSessionTitle): Promise<void> =>
      enqueue(() => store.rename?.(title) ?? Promise.resolve()),
    remove(): Promise<void> {
      removed ??= written.then(remove);
      return removed;
    },
  };
}

export type { CodexProcess };
export { closeCodexProcess, openCodexInput, ownedRecord, writeCodexStderr };
