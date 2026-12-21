import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import { readPipeReportResult } from "@seatd/protocol/verb-pipe-seat-results";
import { contextOf, type Reading, turnReadingOf } from "./pipe-fleet-usage.policy.ts";
import { isNativeDesktopProgram } from "./pipe-model-launch.policy.ts";
import type { TurnUsage } from "./pipe-open-turn-ledger.service.ts";
import type { ResultRead } from "./pipe-result.policy.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";

interface FleetMeter {
  /** A result the turn watch read, with what it decided of it. The meter bills from it and decides nothing. */
  onResult(result: ResultRead): void;
  onTurn(isOpen: boolean): void;
  onCount(questions: number, approvals: number): void;
  onUsage(line: string, usage: TurnUsage): void;
  onChildReplaced(isNative: boolean): void;
}

interface MeterState {
  readonly canMeterUsage: boolean;
  onError(line: string): void;
  previous: Reading | undefined;
  tokens: number | undefined;
  costUsd: number | undefined;
  contextTokens: number | undefined;
  questions: number;
  approvals: number;
  now(): number;
  waitingSince: number | undefined;
  waited: number;
  isNative: boolean;
  results: number;
  isTurnOpen: boolean;
  isMetered: boolean;
}

function increase(previous: Reading | undefined, current: Reading | undefined): number {
  if (current !== undefined && previous?.session === current.session && current.total > previous.total) {
    return current.total - previous.total;
  }
  return 0;
}

/**
 * The first total can include pre-resume spend. Only adjacent, distinct native results in
 * the same session prove a delta. Replayed copies are not new observations; an
 * unidentifiable result, contradictory total or replacement breaks the chain.
 */
function billResult(state: MeterState, { disposition, frame }: ResultRead): void {
  if (disposition === "replay" || disposition === "nested" || frame === undefined) {
    return;
  }
  if (disposition === "unidentified") {
    // A legacy result still settled its turn. Without an identity there is no safe spend to accumulate.
    state.previous = undefined;
    return;
  }
  const { tokens, current, contextTokens } = turnReadingOf(frame, state);
  const delta = increase(state.previous, current);
  if (disposition === "duplicate") {
    // An older copy cannot move a cumulative total forward. If it does, the
    // readings disagree; wait for a fresh baseline rather than billing the gap.
    if (delta > 0) {
      state.previous = undefined;
    }
    return;
  }
  if (contextTokens !== undefined) {
    state.contextTokens = contextTokens;
  }
  if (tokens !== undefined) {
    const sum = (state.tokens ?? 0) + tokens;
    if (Number.isSafeInteger(sum)) {
      state.tokens = sum;
      state.isMetered = true;
    }
  }
  state.previous = current;
  if (delta > 0) {
    const sum = (state.costUsd ?? 0) + delta;
    if (Number.isFinite(sum)) {
      state.costUsd = sum;
    }
  }
}

/** A single interval covers all overlapping prompts. A snapshot includes the open interval without ending it. */
function humanWaitMs(state: MeterState): number {
  if (state.waitingSince === undefined) {
    return state.waited;
  }
  return state.waited + Math.max(0, state.now() - state.waitingSince);
}

function updateHumanWait(state: MeterState): void {
  if (state.questions + state.approvals > 0) {
    state.waitingSince ??= state.now();
    state.isTurnOpen = true;
    return;
  }
  state.waited = humanWaitMs(state);
  state.waitingSince = undefined;
}

async function send(registration: Registration, state: MeterState): Promise<void> {
  const { client, plan, pid } = registration;
  if (registration.isRefused === true || client === undefined || client.failure !== undefined) {
    return;
  }
  if (!client.hasCapability(FLEET_CAPABILITY)) {
    return;
  }
  const { questions, isMetered, isTurnOpen, tokens, costUsd, contextTokens } = state;
  await client.call("fleetMeter", {
    args: {
      seat: plan.seat,
      token: plan.token,
      pid,
      questions,
      approvals: state.approvals,
      humanWaitMs: humanWaitMs(state),
      results: state.results,
      isMetered,
      isTurnOpen,
      ...(tokens !== undefined && { tokens }),
      ...(costUsd !== undefined && { costUsd }),
      ...(contextTokens !== undefined && { contextTokens }),
    },
    read: readPipeReportResult,
  });
}

// One snapshot in flight and one dirty bit. The relay never awaits a socket or queues frames.
function publisher(registration: Registration, state: MeterState): () => void {
  let isRegistered = false;
  let isSending = false;
  let isDirty = false;

  function reportFailure(error: unknown): void {
    state.onError(`seatd-pipe: fleet meter: ${String(error)}`);
  }

  async function flush(): Promise<void> {
    try {
      if (registration.swapInFlight !== undefined) {
        await registration.swapInFlight;
      }
      if (!registration.isDone) {
        isDirty = false;
        await send(registration, state);
      }
    } finally {
      isSending = false;
      if (isDirty) {
        publish();
      }
    }
  }

  function publish(): void {
    isDirty = true;
    if (isRegistered && !isSending && !registration.isDone) {
      isSending = true;
      queueMicrotask(() => {
        void flush().catch(reportFailure);
      });
    }
  }

  registration.onRegistered = (): void => {
    isRegistered = true;
    publish();
  };
  // Input and adoption stop on exit, but stdout may still be behind Desktop backpressure.
  // The initial socket has already queued 'started'; a replacement socket is installed
  // only after adoption. Put final usage between start and exit on that same socket,
  // without waiting for an acknowledgement or reconnecting just to send telemetry.
  registration.onDrained = (): void => {
    if (isDirty && registration.swapInFlight === undefined) {
      void send(registration, state).catch(reportFailure);
    }
  };
  return publish;
}

type MeterDeps = Pick<PipeRunDeps, "err" | "now">;

function newMeterState(registration: Registration, deps: MeterDeps): MeterState {
  const isNative = isNativeDesktopProgram(registration);
  const canMeterUsage = registration.plan.pipeUsage === "turn";
  return {
    canMeterUsage,
    onError: deps.err,
    previous: undefined,
    tokens: undefined,
    costUsd: undefined,
    contextTokens: undefined,
    questions: 0,
    approvals: 0,
    now: deps.now ?? ((): number => Math.floor(performance.now())),
    waitingSince: undefined,
    waited: 0,
    isNative,
    results: 0,
    isTurnOpen: false,
    isMetered: canMeterUsage && isNative,
  };
}

function createFleetMeter(registration: Registration, deps: MeterDeps): FleetMeter {
  const state = newMeterState(registration, deps);
  const publish = publisher(registration, state);
  function onTurn(isOpen: boolean): void {
    if (isOpen !== state.isTurnOpen) {
      state.isTurnOpen = isOpen;
      publish();
    }
  }
  return {
    onTurn,
    onResult: (result: ResultRead): void => billResult(state, result),
    onCount: (questions: number, approvals: number): void => {
      if (state.questions === questions && state.approvals === approvals) {
        return;
      }
      state.questions = questions;
      state.approvals = approvals;
      updateHumanWait(state);
      publish();
    },
    onUsage: (line: string, { kind, isOpen }: TurnUsage): void => {
      if (kind === "result") {
        state.isTurnOpen = isOpen;
        state.results += 1;
        publish();
      } else if (kind !== "context") {
        // A prompt waiting on a person keeps the turn open whatever the turn watch says of the program's lines.
        onTurn(isOpen || state.questions + state.approvals > 0);
      } else if (state.canMeterUsage) {
        const used = contextOf(line);
        if (used !== undefined && used !== state.contextTokens) {
          state.contextTokens = used;
          publish();
        }
      }
    },
    onChildReplaced: (isNative: boolean): void => {
      state.isNative = isNative;
      state.isMetered = state.canMeterUsage && isNative;
      state.isTurnOpen = false;
      state.previous = undefined;
      state.contextTokens = undefined;
      publish();
    },
  };
}

export type { FleetMeter };
export { createFleetMeter };
