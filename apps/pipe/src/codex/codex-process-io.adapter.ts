import { messageOf } from "@seatd/protocol/thrown-error";
import { isClosedPipeError } from "../acp/acp-error.policy.ts";
import { bytesOfReader, linesOfBytes } from "../acp/acp-files.adapter.ts";

/*
 * Subprocess stdio and stdin-reader disposal helpers for `codex-process.adapter.ts`.
 */

type CodexProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

const CLOSE_KILL_GRACE_MS = 3000;
const closingProcesses = new WeakSet<CodexProcess>();

function writeCodexStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

function logCodexStreamError(label: string, error: unknown): void {
  if (!isClosedPipeError(error)) {
    writeCodexStderr(`seatd-pipe --codex: ${label}: ${messageOf(error)}`);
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
    lines: linesOfBytes(bytesOfReader(reader)),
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

export type { CodexProcess };
export { closeCodexProcess, openCodexInput, writeCodexStderr };
