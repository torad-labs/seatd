import type { DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { admitInput } from "./pipe-open-turn-admission.service.ts";
import { settleAccepted, settleUnwritten } from "./pipe-open-turn-exit.service.ts";
import {
  closeOut,
  emitFailedSwitchError,
  endTurn,
  hasQueuedInput,
  isLedgerOpen,
  type Ledger,
  newLedger,
  payOwedOf,
  readOutput,
  settleControls,
} from "./pipe-open-turn-ledger.service.ts";
import {
  type ReplacedBy,
  replacedWords,
  stoppedAtOnceWords,
  unstartedWords,
} from "./pipe-open-turn-words.policy.ts";
import type { PipeChild } from "./pipe-run.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { createDrainTrigger, type DrainTrigger } from "./pipe-stream-drain.service.ts";

/*
 * What a Desktop pipe seat's program has open with Desktop, as its lines in both directions show it: a turn, from the
 * first line a turn draws until the `result` that ends it; the control requests Desktop sent it that it has not
 * answered; and the requests it sent Desktop, such as a permission prompt, that Desktop has not answered. Desktop's
 * model picker can replace the program while any of these is open, and the program that is stopped closes none of
 * them, so Desktop went on waiting and queued every later message behind a turn that no longer existed. When a
 * replacement takes over, the launcher closes what the stopped program left open, once its output has been read to
 * its end (bounded by an idle grace timeout after exit so a lingering grandchild holding stdout cannot deadlock swaps
 * or exit), and only then relays the replacement's output. When no replacement could be started, it closes the same,
 * saying so, before the launcher ends. A turn is open from the moment a user line goes to the program. Lines the
 * launcher owes Desktop on a program's behalf, such as a clear's echo and `result` that wait for the fresh program to
 * answer, are the launcher's debt: paid when that program answers, and otherwise before whatever follows it, once.
 */

/** How a user message line opens, as Desktop and seatd write it. */
const USER_LINE_PREFIX = '{"type":"user"';
/** Idle grace window after a child exits before cancelling a stdout reader held open by a grandchild. */
const DEFAULT_DRAIN_GRACE_MS = 2000;

interface AttachChildOptions {
  readonly failedSwitch?: { readonly line: string; readonly model: string } | undefined;
  /** What replaced the stopped program, to word what Desktop is told of what it left open; a model change if unsaid. */
  readonly replacedBy?: ReplacedBy | undefined;
  /** Lines Desktop is given after what the stopped program left is closed, before the new program's own output. */
  readonly openingLines?: readonly string[] | undefined;
  /** Lines the new program owes Desktop until `payOwed` is called, written before whatever follows it if never. */
  readonly owed?: readonly string[] | undefined;
}

/** How a seat that could start no program after stopping its own ends: why it stopped it, and what `line` is told. */
interface UnstartedEnding {
  readonly model: string;
  readonly by: Exclude<ReplacedBy, "restart">;
  /** Lines that answer `line` once what the stopped program left is closed, when it is no request to answer. */
  readonly answer?: readonly string[] | undefined;
  /** Whether the replacement took over before it stopped, so the change was made: it is then not said undone. */
  readonly hasTakenOver?: boolean | undefined;
}

interface OpenTurnWatch {
  /** One line of the program's output. */
  onChildLine(line: string): void;
  /** One of Desktop's control lines, and whether it went to the running program or the launcher took it. */
  onControlLine(line: string, isPassed: boolean): void;
  /** A user message went to the running program: its text, or as much of it as has gone, when known. */
  onUserLine(text?: string, isTranslated?: boolean): Uint8Array | undefined;
  rejectControl(line: string, reason: string): void;
  onHeldUnwritten(line: string, isTerminal: boolean): void;
  /** Whether a turn is currently open on the active program. */
  isTurnOpen(): boolean;
  /** The current translator acknowledged the in-order queue boundary after writing its results. */
  confirmDrained(): void;
  /** Whether a switch would discard a message queued behind the turn it stops. */
  hasQueuedMessages(): boolean;
  /** Waits until no turn is open: true then, false once `signal` aborts first. */
  waitUntilIdle(options?: { readonly signal?: AbortSignal }): Promise<boolean>;
  /** Clears a program-initiated request (e.g. AskUserQuestion) that was answered out-of-band. */
  clearProgramRequest(requestId: string): void;
  /** Relays `child`'s output once its predecessor's has ended, closing what the predecessor left open. */
  attach(child: PipeChild, options?: AttachChildOptions): void;
  /** What writes what the running program owes Desktop, unless written already; undefined when it owes nothing. */
  payOwed(): (() => void) | undefined;
  /**
   * No program could be started after the running one was stopped: once its output has ended, closes what it left
   * open and answers `line`, the line that asked for the switch, and resolves when Desktop has been told.
   */
  endUnstarted(line: string, ending: UnstartedEnding): Promise<void>;
  /** Waits for the active child's stdout relay (bounded after exit) and all queued writes to drain to Desktop. */
  drain(): Promise<void>;
}

function outputOf(stdout: StdoutRelay, child: PipeChild, drain: DrainTrigger): Promise<void> {
  if (child.output === undefined) {
    return Promise.resolve();
  }
  return stdout.attach(child.output, { drain });
}

function waitForIdle(
  isTurnOpen: () => boolean,
  idleWaiters: Set<() => void>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!isTurnOpen()) {
    return Promise.resolve(true);
  }
  if (signal?.aborted === true) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const giveUp = (): void => {
      if (idleWaiters.delete(wake)) {
        resolve(false);
      }
    };
    const wake = (): void => {
      signal?.removeEventListener("abort", giveUp);
      resolve(true);
    };
    idleWaiters.add(wake);
    signal?.addEventListener("abort", giveUp, { once: true });
  });
}

interface WatchState {
  readonly stdout: StdoutRelay;
  readonly frames: DesktopTurnFrames;
  uuid(): string;
  readonly drainGraceMs: number;
  readonly terminalLines: string[];
  readonly idleWaiters: Set<() => void>;
  running: Ledger;
  reading: Ledger;
  drained: Promise<void> | undefined;
  activeDrain: DrainTrigger | undefined;
}

function isWatchTurnOpen(state: WatchState): boolean {
  return isLedgerOpen(state.running) || isLedgerOpen(state.reading);
}

function notifyWatchIdle(state: WatchState): void {
  if (isWatchTurnOpen(state) || state.idleWaiters.size === 0) {
    return;
  }
  for (const wake of [...state.idleWaiters]) {
    state.idleWaiters.delete(wake);
    wake();
  }
}

function attachWatchChild(state: WatchState, child: PipeChild, attachOptions?: AttachChildOptions): void {
  const nextDrain = createDrainTrigger();
  const previous = state.drained;
  if (previous === undefined) {
    state.activeDrain = nextDrain;
    state.drained = outputOf(state.stdout, child, nextDrain);
    return;
  }
  state.activeDrain?.trigger(state.drainGraceMs);
  state.activeDrain = nextDrain;
  const left = state.running;
  const next = newLedger();
  next.owed.push(...(attachOptions?.owed ?? []));
  state.running = next;
  const words = replacedWords(attachOptions?.replacedBy ?? "modelChange");
  state.drained = previous.then(() => {
    closeOut(state.stdout, left, { frames: state.frames, uuid: state.uuid, words });
    if (attachOptions?.failedSwitch !== undefined) {
      emitFailedSwitchError(state.stdout, state.frames, attachOptions.failedSwitch);
    }
    for (const line of attachOptions?.openingLines ?? []) {
      state.stdout.insertLine(line);
    }
    state.reading = next;
    notifyWatchIdle(state);
    return outputOf(state.stdout, child, nextDrain);
  });
}

/** What writes what the running program owes Desktop, bound to that program's ledger; undefined when it owes nothing. */
function payerOfOwed(state: WatchState): (() => void) | undefined {
  const ledger = state.running;
  if (ledger.owed.length === 0) {
    return undefined;
  }
  return (): void => payOwedOf(state.stdout, ledger);
}

async function endUnstartedIn(state: WatchState, line: string, ending: UnstartedEnding): Promise<void> {
  const asked = seatLineOf(line);
  if (asked.kind === "request") {
    state.running.desktopAsked.set(asked.requestId, asked);
  }
  state.activeDrain?.trigger(state.drainGraceMs);
  await state.drained;
  let words = unstartedWords(ending.model, ending.by);
  if (ending.hasTakenOver === true) {
    words = stoppedAtOnceWords(ending.model, ending.by);
  }
  closeOut(state.stdout, state.running, { frames: state.frames, uuid: state.uuid, words });
  for (const answerLine of ending.answer ?? []) {
    state.stdout.insertLine(answerLine);
  }
  notifyWatchIdle(state);
  await state.stdout.flush();
}

async function drainOnExit(state: WatchState): Promise<void> {
  state.activeDrain?.trigger(state.drainGraceMs);
  await state.drained;
  for (const ledger of new Set([state.reading, state.running])) {
    payOwedOf(state.stdout, ledger);
    settleControls(state.stdout, ledger, state.frames, "The program exited before it answered this request.");
    settleAccepted(state, ledger);
    endTurn(ledger);
  }
  for (const line of state.terminalLines.splice(0)) {
    state.stdout.insertLine(line);
  }
  notifyWatchIdle(state);
  await state.stdout.flush();
}

function createOpenTurnWatch(
  stdout: StdoutRelay,
  options: { readonly frames: DesktopTurnFrames; uuid?(): string; readonly drainGraceMs?: number },
): OpenTurnWatch {
  const initial = newLedger();
  const state: WatchState = {
    stdout,
    frames: options.frames,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    drainGraceMs: options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS,
    terminalLines: [],
    idleWaiters: new Set(),
    running: initial,
    reading: initial,
    drained: undefined,
    activeDrain: undefined,
  };
  return {
    onChildLine: (line: string): void => {
      readOutput(state.reading, line);
      notifyWatchIdle(state);
    },
    onUserLine: (text?: string, isTranslated?: boolean): Uint8Array | undefined =>
      admitInput(state.running, stdout, text, isTranslated),
    rejectControl: (line: string, reason: string): void => {
      const asked = seatLineOf(line);
      if (asked.kind === "request") {
        stdout.insertLine(JSON.stringify(state.frames.controlError(asked.requestId, reason)));
      }
    },
    onHeldUnwritten: (line: string, isTerminal: boolean): void => settleUnwritten(state, line, isTerminal),
    confirmDrained: (): void => {
      endTurn(state.running);
      notifyWatchIdle(state);
    },
    isTurnOpen: (): boolean => isWatchTurnOpen(state),
    hasQueuedMessages: (): boolean => hasQueuedInput(state.running),
    waitUntilIdle: (waitOptions?: { readonly signal?: AbortSignal }): Promise<boolean> =>
      waitForIdle(() => isWatchTurnOpen(state), state.idleWaiters, waitOptions?.signal),
    clearProgramRequest: (requestId: string): void => {
      state.running.programAsked.delete(requestId);
      state.reading.programAsked.delete(requestId);
    },
    onControlLine: (line: string, isPassed: boolean): void => {
      const read = seatLineOf(line);
      if (read.kind === "request" && isPassed) {
        state.running.desktopAsked.set(read.requestId, read);
      } else if (read.kind === "response") {
        state.running.programAsked.delete(read.requestId);
        state.reading.programAsked.delete(read.requestId);
      }
    },
    attach: (child: PipeChild, attachOptions?: AttachChildOptions): void =>
      attachWatchChild(state, child, attachOptions),
    payOwed: (): (() => void) | undefined => payerOfOwed(state),
    endUnstarted: (line: string, ending: UnstartedEnding): Promise<void> =>
      endUnstartedIn(state, line, ending),
    drain: (): Promise<void> => drainOnExit(state),
  };
}

export type { AttachChildOptions, OpenTurnWatch, UnstartedEnding };
export { createOpenTurnWatch, DEFAULT_DRAIN_GRACE_MS, USER_LINE_PREFIX };
