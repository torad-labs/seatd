import type { DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { forgetAsked, isAsked, type RequestAnswer, seatLineOf } from "./pipe-open-turn.policy.ts";
import { admitInput } from "./pipe-open-turn-admission.service.ts";
import {
  closeOut,
  emitFailedSwitchError,
  payOwedOf,
  refuseRequest,
  settleControls,
} from "./pipe-open-turn-close.service.ts";
import { settleAccepted, settleUnwritten } from "./pipe-open-turn-exit.service.ts";
import {
  isWatchTurnOpen,
  notifyWatchIdle,
  type TurnWaiters,
  waitForIdle,
  waitForStill,
} from "./pipe-open-turn-idle.service.ts";
import {
  begunMessagesOf,
  endTurn,
  hasQueuedInput,
  isLedgerOpen,
  isLedgerStarted,
  type Ledger,
  newLedger,
  noteRead,
} from "./pipe-open-turn-inputs.service.ts";
import {
  moveAskedAgain,
  noteAsked,
  owesAskedAgain,
  rememberOnSuccess,
} from "./pipe-open-turn-ledger.service.ts";
import { type OutputObservers, readChildLine } from "./pipe-open-turn-output.service.ts";
import {
  endingWords,
  type ReplacedBy,
  replacedWords,
  type UnstartedEnding,
} from "./pipe-open-turn-words.policy.ts";
import type { PipeChild } from "./pipe-run.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { createDrainTrigger, type DrainTrigger } from "./pipe-stream-drain.service.ts";

const USER_LINE_PREFIX = '{"type":"user"';
/** Idle grace window after a child exits before cancelling a stdout reader held open by a grandchild. */
const DEFAULT_DRAIN_GRACE_MS = 2000;

interface AttachChildOptions {
  readonly failedSwitch?: { readonly line: string; readonly model: string } | undefined;
  /** What replaced the stopped program, to word what Desktop is told of what it left open; a model change if unsaid. */
  readonly replacedBy?: ReplacedBy | undefined;
  /** Lines Desktop is given after what the stopped program left is closed, before the new program's own output. */
  readonly openingLines?: readonly string[] | undefined;
  /** Whether the new program is given what `askedAgain` answers, the requests its predecessor left it can answer too. */
  readonly isAskedAgain?: boolean | undefined;
  /** Lines the new program owes Desktop until `payOwed` is called, written before whatever follows it if never. */
  readonly owed?: readonly string[] | undefined;
}

interface OpenTurnWatch {
  onChildLine(line: string): void;
  onControlLine(line: string, isPassed: boolean): void;
  isAsked(line: string): boolean;
  /** Desktop's request `line` went to the program; `answer` says what is done once the program answers it. */
  onAccepted(line: string, answer: RequestAnswer): void;
  /** A user message went to the running program: its text, or as much of it as has gone, when known. */
  onUserLine(text?: string, isTranslated?: boolean): Uint8Array | undefined;
  /** Answers Desktop's request `line` with an error saying `reason`, for the running program, which then owes it none. */
  rejectControl(line: string, reason: string): void;
  onHeldUnwritten(line: string, isTerminal: boolean): void;
  isTurnOpen(): boolean;
  hasTurnStarted(): boolean;
  /** The current translator acknowledged the in-order queue boundary after writing its results. */
  confirmDrained(): void;
  /** Tells `listener` the uuid of each message the running program says it began, from now on. */
  onMessageBegun(listener: (uuid: string) => void): void;
  /** The messages the running program began that are not over. */
  begunMessages(): readonly string[];
  /** Whether a switch would discard a message queued behind the turn it stops. */
  hasQueuedMessages(): boolean;
  /** The messages written so far. The answer is called once the program answered something written after them. */
  onceRead(): () => void;
  /** Waits until no turn is open: true then, false once `signal` aborts first. */
  waitUntilIdle(options?: { readonly signal?: AbortSignal }): Promise<boolean>;
  /** Waits until no turn is open and the program does not say that it runs one. */
  waitUntilStill(): Promise<void>;
  clearProgramRequest(requestId: string): void;
  /** Relays `child`'s output once its predecessor's has ended, closing what the predecessor left open. */
  attach(child: PipeChild, options?: AttachChildOptions): void;
  /**
   * Desktop's requests the running program is to be given, since the program it replaced stopped before it answered
   * them: known once that program's output is read. Undefined when that one owed nothing.
   */
  askedAgain(): Promise<readonly string[]> | undefined;
  /** What writes what the running program owes Desktop, unless written already; undefined when it owes nothing. */
  payOwed(): (() => void) | undefined;
  /** If replacement fails, drain the old child, settle its open requests and answer the switch before resolving. */
  endUnstarted(line: string, ending: UnstartedEnding): Promise<void>;
  /** Waits for the active child's stdout relay (bounded after exit) and all queued writes to drain to Desktop. */
  drain(): Promise<void>;
  /** Waits until the running program's output is read, bounded once it has ended. */
  untilOutputRead(): Promise<void>;
  /** The same, but at once unless it still owes an answer to a request of Desktop's whose line `isAwaited` names. */
  untilAnswersRead(isAwaited: (line: string) => boolean): Promise<void>;
}

function outputOf(stdout: StdoutRelay, child: PipeChild, drain: DrainTrigger): Promise<void> {
  if (child.output === undefined) {
    return Promise.resolve();
  }
  return stdout.attach(child.output, { drain });
}

interface WatchState {
  readonly stdout: StdoutRelay;
  readonly frames: DesktopTurnFrames;
  uuid(): string;
  readonly drainGraceMs: number;
  readonly terminalLines: string[];
  readonly waiters: TurnWaiters;
  /** The identity of every result that ended a turn on this launch, whichever program wrote it. */
  readonly endedResults: Set<string>;
  /** The identity of every echo seen on this launch (`pipe-open-turn-output.service.ts`). */
  readonly shownEchoes: Set<string>;
  running: Ledger;
  reading: Ledger;
  drained: Promise<void> | undefined;
  activeDrain: DrainTrigger | undefined;
  askedAgain: Promise<readonly string[]> | undefined;
  onMessageBegun: ((uuid: string) => void) | undefined;
}

function clearRequest(state: WatchState, id: string): void {
  state.running.programAsked.delete(id);
  state.reading.programAsked.delete(id);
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
  const again = Promise.withResolvers<readonly string[]>();
  state.askedAgain = undefined;
  const isAskedAgain = attachOptions?.isAskedAgain === true && owesAskedAgain(left);
  if (isAskedAgain) {
    state.askedAgain = again.promise;
  }
  const words = replacedWords(attachOptions?.replacedBy ?? "modelChange");
  state.drained = previous.then(() => {
    if (isAskedAgain) {
      again.resolve(moveAskedAgain(left, next));
    }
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

function payerOfOwed(state: WatchState): (() => void) | undefined {
  const ledger = state.running;
  if (ledger.owed.length === 0) {
    return undefined;
  }
  return (): void => payOwedOf(state.stdout, ledger);
}

function untilOutputReadIn(state: WatchState): Promise<void> {
  state.activeDrain?.trigger(state.drainGraceMs);
  return state.drained ?? Promise.resolve();
}

function untilAnswersReadIn(state: WatchState, isAwaited: (line: string) => boolean): Promise<void> {
  const owed = [...state.running.desktopAsked.values()];
  if (owed.some(({ line }) => line !== undefined && isAwaited(line))) {
    return untilOutputReadIn(state);
  }
  return Promise.resolve();
}

async function endUnstartedIn(state: WatchState, line: string, ending: UnstartedEnding): Promise<void> {
  const asked = seatLineOf(line);
  if (asked.kind === "request" && ending.hasNoWayBack !== true) {
    state.running.desktopAsked.set(asked.requestId, asked);
  }
  await untilOutputReadIn(state);
  const words = endingWords(ending);
  const isOpen = isLedgerOpen(state.running);
  closeOut(state.stdout, state.running, { frames: state.frames, uuid: state.uuid, words });
  if (ending.hasNoWayBack === true && !isOpen) {
    const context = { sessionId: state.stdout.sessionId() ?? "", uuid: state.uuid };
    state.stdout.insertLine(JSON.stringify(state.frames.errorResultFrame(context, words.turn)));
  }
  for (const answerLine of ending.answer ?? []) {
    state.stdout.insertLine(answerLine);
  }
  notifyWatchIdle(state);
  await state.stdout.flush();
}

async function drainOnExit(state: WatchState): Promise<void> {
  await untilOutputReadIn(state);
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

interface WatchOptions extends OutputObservers {
  readonly frames: DesktopTurnFrames;
  uuid?(): string;
  readonly drainGraceMs?: number;
}

function newWatchState(stdout: StdoutRelay, options: WatchOptions): WatchState {
  const initial = newLedger();
  return {
    stdout,
    frames: options.frames,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    drainGraceMs: options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS,
    terminalLines: [],
    waiters: { idle: new Set(), still: new Set() },
    endedResults: new Set(),
    shownEchoes: new Set(),
    running: initial,
    reading: initial,
    drained: undefined,
    activeDrain: undefined,
    askedAgain: undefined,
    onMessageBegun: undefined,
  };
}

function createOpenTurnWatch(stdout: StdoutRelay, options: WatchOptions): OpenTurnWatch {
  const state = newWatchState(stdout, options);
  return {
    onChildLine: (line: string): void => {
      readChildLine(state, options, line);
      notifyWatchIdle(state);
    },
    onUserLine: (text?: string, isTranslated?: boolean): Uint8Array | undefined => {
      const receipt = admitInput(state.running, stdout, text, isTranslated);
      options.onTurn?.(true);
      return receipt;
    },
    rejectControl: (line: string, reason: string): void => {
      forgetAsked(state.running.desktopAsked, line);
      refuseRequest(stdout, state.frames, line, reason);
    },
    onHeldUnwritten: (line: string, isTerminal: boolean): void => settleUnwritten(state, line, isTerminal),
    confirmDrained: (): void => {
      endTurn(state.running);
      options.onTurn?.(false);
      notifyWatchIdle(state);
    },
    isTurnOpen: (): boolean => isWatchTurnOpen(state),
    hasTurnStarted: (): boolean => isLedgerStarted(state.running) || isLedgerStarted(state.reading),
    onMessageBegun: (listener: (uuid: string) => void): void => {
      state.onMessageBegun = listener;
    },
    begunMessages: (): readonly string[] => begunMessagesOf(state.running),
    hasQueuedMessages: (): boolean => hasQueuedInput(state.running),
    onceRead: (): (() => void) => {
      const ledger = state.running;
      const written = [...ledger.pending];
      return (): void => {
        noteRead(ledger, written);
        notifyWatchIdle(state);
      };
    },
    waitUntilIdle: (waitOptions?: { readonly signal?: AbortSignal }): Promise<boolean> =>
      waitForIdle(state, waitOptions?.signal),
    waitUntilStill: (): Promise<void> => waitForStill(state),
    clearProgramRequest: (requestId: string): void => clearRequest(state, requestId),
    onAccepted: (line: string, answer: RequestAnswer): void => rememberOnSuccess(state.running, line, answer),
    isAsked: (line: string): boolean => isAsked(state.running.desktopAsked, line),
    onControlLine: (line: string, isPassed: boolean): void => {
      if (isPassed) {
        noteAsked(state.running, line);
      }
      const read = seatLineOf(line);
      if (read.kind === "response") {
        clearRequest(state, read.requestId);
      }
    },
    attach: (child: PipeChild, how?: AttachChildOptions): void => attachWatchChild(state, child, how),
    askedAgain: (): Promise<readonly string[]> | undefined => state.askedAgain,
    payOwed: (): (() => void) | undefined => payerOfOwed(state),
    endUnstarted: (line: string, end: UnstartedEnding): Promise<void> => endUnstartedIn(state, line, end),
    drain: (): Promise<void> => drainOnExit(state),
    untilOutputRead: (): Promise<void> => untilOutputReadIn(state),
    untilAnswersRead: (isAwaited: (line: string) => boolean): Promise<void> =>
      untilAnswersReadIn(state, isAwaited),
  };
}

export type { AttachChildOptions, OpenTurnWatch };
export { createOpenTurnWatch, DEFAULT_DRAIN_GRACE_MS, USER_LINE_PREFIX };
