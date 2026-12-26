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
import type { AttachChildOptions, OpenTurnWatch } from "./pipe-open-turn-watch.types.ts";
import { endingWords, replacedWords, type UnstartedEnding } from "./pipe-open-turn-words.policy.ts";
import type { PipeChild } from "./pipe-run.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { createDrainTrigger, type DrainTrigger } from "./pipe-stream-drain.service.ts";

const USER_LINE_PREFIX = '{"type":"user"';
/** Idle grace window after a child exits before cancelling a stdout reader held open by a grandchild. */
const DEFAULT_DRAIN_GRACE_MS = 2000;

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

export type { AttachChildOptions, OpenTurnWatch } from "./pipe-open-turn-watch.types.ts";
export { createOpenTurnWatch, DEFAULT_DRAIN_GRACE_MS, USER_LINE_PREFIX };
