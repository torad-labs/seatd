import { createProcessEndAdapter, type ProcessEndPort } from "../adapters/process-end/process-end.adapter.ts";
import { createTtyAdapter, type TtyPort } from "../adapters/tty/tty.adapter.ts";
import type { Output } from "../cli/cli-environment.types.ts";
import { terminalSafeOutput } from "../cli/terminal-safe.policy.ts";
import { type AttachEnd, attachLost, detailOf, teardownLine } from "../session/attach-end.policy.ts";
import { reconnectToSeat } from "../session/attach-reconnect.service.ts";
import { restoreTerminal, runAttachSession } from "../session/attach-session.service.ts";
import type { OpenedStream } from "../session/attach-stream.service.ts";
import { resolveDetachPrefix } from "../session/detach-gate.policy.ts";
import { TERMINAL_RESTORE } from "../session/terminal-restore.policy.ts";
import { launchLine } from "../views/launch-view.policy.ts";
import {
  type AttachRun,
  openRunStream,
  reattach,
  settleSetup,
  streamFailureLine,
} from "./attach-setup.service.ts";

/** Attach's exit code for a detach or a seat that exited. */
const ATTACH_EXIT_ENDED = 0;
const EXPECTED_TEARDOWN_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "ENOTTY",
  "EIO",
  "EPIPE",
  "ENXIO",
  "ENODEV",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
  "ERR_SOCKET_CLOSED",
]);
const TEARDOWN_CODE_PREFIX = /^(?:EPIPE|EIO|EBADF|ENOTTY|ENXIO|ENODEV|ECONNRESET)\b/u;

function isExpectedTeardownError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return EXPECTED_TEARDOWN_CODES.has(error.code);
  }
  return error instanceof Error && TEARDOWN_CODE_PREFIX.test(error.message);
}

/** The exit code of an attach that ended as `end` says. */
function exitCodeOf(end: AttachEnd): AttachExitCode {
  if (end.cause === "detached" || end.cause === "seat-exited") {
    return ATTACH_EXIT_ENDED;
  }
  return ATTACH_EXIT_LOST;
}

/** What every connection of one attach shares: the run, its terminal, its lines and its detach prefix. */
interface GuardedAttach {
  readonly run: AttachRun;
  readonly tty: TtyPort;
  readonly output: Output;
  readonly prefixChar: string;
  /** Whether the attach's credential can open a stream again, so a daemon that went away is waited for. */
  readonly canReconnect: boolean;
}

/** Runs the session on one opened stream, and closes the stream however it ends. A session that threw is a lost attach. */
async function runOneSession(attach: GuardedAttach, opened: OpenedStream): Promise<AttachEnd> {
  const { run, tty } = attach;
  const { client, ack } = opened;
  try {
    return await runAttachSession({
      seat: run.seat,
      client,
      tty,
      prefixChar: attach.prefixChar,
      isViewport: ack.viewport !== undefined,
      writeEncodings: ack.writeEncodings,
      isSafeRender: run.attach.isSafeRender,
      isReadOnly: run.attach.isReadOnly === true,
      initialSize: opened.initialSize,
      launch: opened.launch,
    });
  } catch (error) {
    // The session puts the terminal back at each of its own endings. One it threw past never got there.
    await restoreTerminal(tty);
    return attachLost(detailOf(error));
  } finally {
    try {
      client.close();
    } catch (error: unknown) {
      if (!isExpectedTeardownError(error)) {
        attach.output.err(`attach: failed to close daemon connection: ${detailOf(error)}`);
      }
    }
  }
}

/**
 * Runs the session on `opened`, and when the daemon goes away under it, waits for the daemon in the same
 * terminal and runs it again on the stream the reconnect opens, with the same flags, as often as that happens.
 * An attach whose credential was spent opening its stream cannot open another, so a daemon that goes away
 * ends it as a lost attach.
 */
async function runUntilEnded(attach: GuardedAttach, opened: OpenedStream): Promise<AttachEnd> {
  const { run, tty } = attach;
  const end = await runOneSession(attach, opened);
  if (end.cause !== "disconnected" || !attach.canReconnect) {
    return end;
  }
  const back = await reconnectToSeat({
    seat: run.seat,
    tty,
    prefixChar: attach.prefixChar,
    detail: end.detail,
    timing: run.reconnectTiming,
    attempt: () => reattach(run, tty),
    discard: (stream: OpenedStream): void => stream.client.close(),
  });
  if (back.kind === "ended") {
    return back.end;
  }
  return runUntilEnded(attach, back.value);
}

/**
 * Runs the attach with the terminal guard installed, from its first stream to its end, across every
 * reconnect. Raw mode is left once, at the very end.
 */
async function runGuardedAttach(attach: GuardedAttach, first: OpenedStream): Promise<AttachEnd> {
  const { run, tty } = attach;
  const removeGuard = installTerminalGuard({
    seat: run.seat,
    tty,
    output: attach.output,
    processEnd: createProcessEndAdapter(),
  });
  try {
    return await runUntilEnded(attach, first);
  } finally {
    try {
      tty.exitRawMode();
    } catch (error: unknown) {
      if (!isExpectedTeardownError(error)) {
        attach.output.err(`attach: failed to exit raw mode: ${detailOf(error)}`);
      }
    }
    removeGuard();
  }
}

/**
 * Attach's own exit codes: 0 detached or the seat exited, 1 the connection was lost or never made, or the
 * daemon came back without the seat, 2 bad invocation. The line printed on the way out tells a detach from
 * an exited seat, as tmux's do. A daemon that goes away is no ending: the attach reconnects.
 */
export const ATTACH_EXIT_LOST = 1;
export const ATTACH_EXIT_BAD_INVOCATION = 2;

/** An attach's exit code: 0 when it ended, 1 when the connection was lost or never made. */
export type AttachExitCode = typeof ATTACH_EXIT_ENDED | typeof ATTACH_EXIT_LOST;

/**
 * Puts the terminal back however the process ends while an attach runs: an exit nothing planned, or an
 * error nothing caught. It restores through the adapter that entered raw mode, because only that one knows
 * the mode to go back to. Raw mode left on would leave the person's shell unusable. It writes the terminal
 * restore too, before the line that says why, and at once, because the process is ending and a write
 * still under way would end with it. It puts the terminal back once, however many of those fire. It
 * hears of those ends, and ends the process after a fatal one, through `processEnd`.
 * Returns the remover.
 */
export function installTerminalGuard(guarded: {
  readonly seat: string;
  readonly tty: TtyPort;
  readonly output: Output;
  readonly processEnd: ProcessEndPort;
}): () => void {
  let isRestored = false;
  const restore = (): void => {
    if (isRestored) {
      return;
    }
    isRestored = true;
    try {
      guarded.tty.exitRawMode();
    } catch (error: unknown) {
      if (!isExpectedTeardownError(error)) {
        guarded.output.err(`attach: failed to exit raw mode: ${detailOf(error)}`);
      }
    }
    try {
      guarded.tty.writeBeforeExit(TERMINAL_RESTORE);
    } catch (error: unknown) {
      if (!isExpectedTeardownError(error)) {
        guarded.output.err(`attach: failed to restore terminal: ${detailOf(error)}`);
      }
    }
  };
  const onFatal = (error: unknown): void => {
    restore();
    guarded.output.err(teardownLine(guarded.seat, attachLost(detailOf(error))));
    guarded.processEnd.exit(ATTACH_EXIT_LOST);
  };
  return guarded.processEnd.onEnd({ onExit: restore, onFatal });
}

/**
 * Takes the seat's terminal. The credential is a minted attach token, else the seat's, else the host
 * token beside the socket, in that order; `seatd attach` and `seatd-attach` both come here.
 */
export async function runAttach(run: AttachRun): Promise<AttachExitCode> {
  // Every line has its control characters escaped, as every line `seatd` prints does, so the
  // `seatd-attach` bin holds it too: a seat name, a root path and a loss's detail can each hold one
  // (19-contracts.md section 9). The seat's screen goes to the terminal, never through these lines. A
  // second escape, under `seatd attach`, changes nothing, since an escaped line holds no control.
  const output = terminalSafeOutput(run.environment.output);
  const setup = await settleSetup(run);
  if (!setup.ok) {
    output.err(setup.error);
    return ATTACH_EXIT_LOST;
  }
  const tty = run.tty ?? createTtyAdapter({ sizeFile: setup.value.settings.sizeFile });
  const first = await openRunStream(run, { setup: setup.value, tty });
  if (!first.ok) {
    output.err(streamFailureLine(first.error));
    return ATTACH_EXIT_LOST;
  }
  // Before the terminal is taken: what the seat runs, where and who started it, for a seat whose program draws
  // nothing to tell it by. The seat's first paint may clear the screen it is on; it stays in the terminal's history.
  if (first.value.launch !== undefined) {
    output.err(`attach: ${launchLine(run.seat, { launch: first.value.launch, now: Date.now() })}`);
  }
  const prefixChar = resolveDetachPrefix(setup.value.settings.prefix);
  const canReconnect = setup.value.canShowAgain;
  const end = await runGuardedAttach({ run, tty, output, prefixChar, canReconnect }, first.value);
  // Strictly after the terminal is back: a line printed in raw mode lands wherever the seat left the cursor.
  output.err(teardownLine(run.seat, end));
  return exitCodeOf(end);
}
