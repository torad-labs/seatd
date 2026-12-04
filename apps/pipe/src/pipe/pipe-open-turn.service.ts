import type { DesktopRecord, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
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
 * saying so, before the launcher ends. A turn is open from the moment a user line goes to the program.
 */

const STOPPED_BY_SWITCH = "The model was changed while this turn was running, so the turn was stopped.";
const UNANSWERED_BY_SWITCH = "The model was changed before the program answered, so it was not done.";
const INTERRUPT_SUBTYPE = "interrupt";
/** How a user message line opens, as Desktop and seatd write it. */
const USER_LINE_PREFIX = '{"type":"user"';
/** Idle grace window after a child exits before cancelling a stdout reader held open by a grandchild. */
const DEFAULT_DRAIN_GRACE_MS = 2000;

/** What Desktop is told when the launcher closes what a stopped program left open. */
interface ClosingWords {
  /** The `result` that ends an open turn. */
  readonly turn: string;
  /** The error that answers a request of Desktop's the program never answered. */
  readonly unanswered: string;
}

const SWITCHED: ClosingWords = { turn: STOPPED_BY_SWITCH, unanswered: UNANSWERED_BY_SWITCH };

function unstartedWords(model: string): ClosingWords {
  const unstarted = `The program for ${model} could not be started`;
  return {
    turn: `${unstarted}, so the turn was stopped and the model was not changed.`,
    unanswered: `${unstarted}, so this was not done.`,
  };
}

/** What one program under the seat has open with Desktop. */
interface Ledger {
  isTurnOpen: boolean;
  /** Desktop's requests to the program, by id, with each one's subtype. */
  readonly desktopAsked: Map<string, string>;
  /** The program's requests to Desktop, by id. */
  readonly programAsked: Set<string>;
}

interface AttachChildOptions {
  readonly failedSwitch?: { readonly line: string; readonly model: string } | undefined;
  /** Lines Desktop is given after what the stopped program left is closed, before the new program's own output. */
  readonly openingLines?: readonly string[] | undefined;
}

interface OpenTurnWatch {
  /** One line of the program's output. */
  onChildLine(line: string): void;
  /** One of Desktop's control lines, and whether it went to the running program or the launcher took it. */
  onControlLine(line: string, isPassed: boolean): void;
  /** A user message line went to the running program. */
  onUserLine(): void;
  /** Whether a turn is currently open on the active program. */
  isTurnOpen(): boolean;
  /** Waits until no turn is open: true then, false once `signal` aborts first. */
  waitUntilIdle(options?: { readonly signal?: AbortSignal }): Promise<boolean>;
  /** Clears a program-initiated request (e.g. AskUserQuestion) that was answered out-of-band. */
  clearProgramRequest(requestId: string): void;
  /** Relays `child`'s output once its predecessor's has ended, closing what the predecessor left open. */
  attach(child: PipeChild, options?: AttachChildOptions): void;
  /**
   * No program for `model` could be started after the running one was stopped: once its output has ended, closes what
   * it left open and answers `line`, the request that asked for the switch, and resolves when Desktop has been told.
   */
  endUnstarted(line: string, model: string): Promise<void>;
  /** Waits for the active child's stdout relay (bounded after exit) and all queued writes to drain to Desktop. */
  drain(): Promise<void>;
}

function newLedger(): Ledger {
  return { isTurnOpen: false, desktopAsked: new Map(), programAsked: new Set() };
}

function readOutput(ledger: Ledger, line: string): void {
  const read = seatLineOf(line);
  if (read.kind === "turn") {
    ledger.isTurnOpen = true;
  } else if (read.kind === "result") {
    ledger.isTurnOpen = false;
  } else if (read.kind === "request") {
    ledger.programAsked.add(read.requestId);
  } else if (read.kind === "response") {
    ledger.desktopAsked.delete(read.requestId);
  } else if (read.kind === "cancel") {
    ledger.programAsked.delete(read.requestId);
  }
}

/** The answer Desktop gets for a request the stopped program left: an interrupt did stop the turn; the rest failed. */
function answerOf(
  frames: DesktopTurnFrames,
  answer: { readonly requestId: string; readonly subtype: string; readonly error: string },
): DesktopRecord {
  const { requestId, subtype, error } = answer;
  if (subtype === INTERRUPT_SUBTYPE) {
    return frames.controlOk(requestId);
  }
  return frames.controlError(requestId, error);
}

function closeOut(
  stdout: StdoutRelay,
  ledger: Ledger,
  closing: { uuid(): string; readonly words: ClosingWords; readonly frames: DesktopTurnFrames },
): void {
  const { uuid, words, frames } = closing;
  for (const [requestId, subtype] of ledger.desktopAsked) {
    stdout.insertLine(JSON.stringify(answerOf(frames, { requestId, subtype, error: words.unanswered })));
  }
  for (const requestId of ledger.programAsked) {
    stdout.insertLine(JSON.stringify(frames.controlCancelRequest(requestId)));
  }
  ledger.desktopAsked.clear();
  ledger.programAsked.clear();
  if (!ledger.isTurnOpen) {
    return;
  }
  ledger.isTurnOpen = false;
  const context = { sessionId: stdout.sessionId() ?? "", uuid };
  stdout.insertLine(JSON.stringify(frames.errorResultFrame(context, words.turn)));
  stdout.insertLine(JSON.stringify(frames.sessionStateChangedFrame(context, "idle")));
}

function emitFailedSwitchError(
  stdout: StdoutRelay,
  frames: DesktopTurnFrames,
  failedSwitch: { readonly line: string; readonly model: string },
): void {
  const asked = seatLineOf(failedSwitch.line);
  if (asked.kind === "request") {
    const error = unstartedWords(failedSwitch.model).unanswered;
    stdout.insertLine(JSON.stringify(frames.controlError(asked.requestId, error)));
  }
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
  readonly idleWaiters: Set<() => void>;
  running: Ledger;
  reading: Ledger;
  drained: Promise<void> | undefined;
  activeDrain: DrainTrigger | undefined;
}

function isWatchTurnOpen(state: WatchState): boolean {
  return state.running.isTurnOpen || state.reading.isTurnOpen;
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
  state.running = next;
  state.drained = previous.then(() => {
    closeOut(state.stdout, left, { frames: state.frames, uuid: state.uuid, words: SWITCHED });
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
    onUserLine: (): void => {
      state.running.isTurnOpen = true;
    },
    isTurnOpen: (): boolean => isWatchTurnOpen(state),
    waitUntilIdle: (waitOptions?: { readonly signal?: AbortSignal }): Promise<boolean> =>
      waitForIdle(() => isWatchTurnOpen(state), state.idleWaiters, waitOptions?.signal),
    clearProgramRequest: (requestId: string): void => {
      state.running.programAsked.delete(requestId);
      state.reading.programAsked.delete(requestId);
    },
    onControlLine: (line: string, isPassed: boolean): void => {
      const read = seatLineOf(line);
      if (read.kind === "request" && isPassed) {
        state.running.desktopAsked.set(read.requestId, read.subtype);
      } else if (read.kind === "response") {
        state.running.programAsked.delete(read.requestId);
        state.reading.programAsked.delete(read.requestId);
      }
    },
    attach: (child: PipeChild, attachOptions?: AttachChildOptions): void =>
      attachWatchChild(state, child, attachOptions),
    endUnstarted: async (line: string, model: string): Promise<void> => {
      const asked = seatLineOf(line);
      if (asked.kind === "request") {
        state.running.desktopAsked.set(asked.requestId, asked.subtype);
      }
      state.activeDrain?.trigger(state.drainGraceMs);
      await state.drained;
      closeOut(state.stdout, state.running, {
        frames: state.frames,
        uuid: state.uuid,
        words: unstartedWords(model),
      });
      notifyWatchIdle(state);
      await state.stdout.flush();
    },
    drain: async (): Promise<void> => {
      state.activeDrain?.trigger(state.drainGraceMs);
      await state.drained;
      state.running.isTurnOpen = false;
      state.reading.isTurnOpen = false;
      notifyWatchIdle(state);
      await state.stdout.flush();
    },
  };
}

export type { AttachChildOptions, OpenTurnWatch };
export { createOpenTurnWatch, DEFAULT_DRAIN_GRACE_MS, USER_LINE_PREFIX };
