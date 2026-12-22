import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { readPipeReportResult } from "@seatd/protocol/verb-pipe-seat-results";
import { UNNAMED } from "../adapters-v2/claude-usage.service.ts";
import { isMetered as isMeterFact } from "../metering-v2/fleet-meter.policy.ts";
import { createFleetMeterConsumer } from "../metering-v2/fleet-meter.service.ts";
import type { FleetMeterConsumer } from "../metering-v2/fleet-meter.types.ts";
import { isNativeDesktopProgram } from "./pipe-model-launch.policy.ts";
import type { PipeRunDeps, ProgramFacts, Registration } from "./pipe-run.types.ts";

/*
 * What a Desktop pipe seat's program has used, reported to the daemon for fleet accounting. The amounts are the fleet
 * meter's (`metering-v2`), counted from the facts the program's own lines were read into. Whether a turn is open is
 * the turn watch's to say (`pipe-open-turn.service.ts`), which knows of messages held, withdrawn and carried over.
 */

/** The whole seat is one account: the daemon divides it among its tasks. */
const SEAT = { attemptId: "seat", owner: "seat" } as const;

/** Counters of the program itself. Behind a translator they are another model's, or a step's. */
const NATIVE_COUNTERS: ReadonlySet<unknown> = new Set(["result.usage", "result.total_cost_usd"]);

interface FleetReport {
  onTurn(isOpen: boolean): void;
  onChildReplaced(isNative: boolean): void;
}

interface ReportState {
  readonly meter: FleetMeterConsumer;
  readonly canMeterUsage: boolean;
  onError(line: string): void;
  now(): number;
  generation: number;
  isNative: boolean;
  isTurnOpen: boolean;
  isMetered: boolean;
  /** Something was counted that no report has said. */
  isUnsaid: boolean;
}

async function send(registration: Registration, state: ReportState): Promise<void> {
  const { client, plan, pid } = registration;
  if (registration.isRefused === true || client === undefined || client.failure !== undefined) {
    return;
  }
  if (!client.hasCapability(FLEET_CAPABILITY)) {
    return;
  }
  const { isMetered, isTurnOpen } = state;
  state.isUnsaid = false;
  const used = state.meter.totalsOf(SEAT.attemptId, state.now());
  const { tokens = 0, spendUsd = 0, contextTokens } = used ?? {};
  await client.call("fleetMeter", {
    args: {
      seat: plan.seat,
      token: plan.token,
      pid,
      questions: used?.openQuestions ?? 0,
      approvals: used?.openApprovals ?? 0,
      humanWaitMs: used?.humanWaitMs ?? 0,
      results: used?.turnsEnded ?? 0,
      isMetered,
      isTurnOpen,
      ...(tokens > 0 && { tokens }),
      ...(spendUsd > 0 && { costUsd: spendUsd }),
      ...(contextTokens !== undefined && { contextTokens }),
    },
    read: readPipeReportResult,
  });
}

// One snapshot in flight and one dirty bit. The relay never awaits a socket or queues frames.
function publisher(registration: Registration, state: ReportState): () => void {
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

type ReportDeps = Pick<PipeRunDeps, "err" | "now">;

function isCounted(state: ReportState, fact: AdapterFact): boolean {
  if (fact.generation !== state.generation || !isMeterFact(fact.name)) {
    // A program that was replaced may still be writing. Its successor is not billed for it.
    return false;
  }
  if (fact.name !== "usage") {
    return true;
  }
  const { provenance } = fact.payload;
  // A resumed conversation replays old results, and one with no identity cannot be told from those.
  return (
    state.canMeterUsage && provenance !== UNNAMED && (state.isNative || !NATIVE_COUNTERS.has(provenance))
  );
}

/**
 * Counts the facts. True when they are to be reported at once: a result's wait for the turn watch to read the same
 * line, or a report could say that a turn ended and is still open.
 */
function count(state: ReportState, facts: readonly AdapterFact[]): boolean {
  let hasEnded = false;
  let isNews = false;
  for (const fact of facts.filter((one) => isCounted(state, one))) {
    state.meter.consumeFact(fact, state.now());
    state.isUnsaid = true;
    if (fact.name === "usage" && fact.payload.measurement === "tokens") {
      state.isMetered = true;
    } else if (fact.name === "promptOpened") {
      // Someone is waited for, whatever the program's lines say of its turn.
      state.isTurnOpen = true;
    }
    hasEnded ||= fact.name === "turnEnded";
    isNews ||= fact.name === "promptOpened" || fact.name === "promptSettled" || fact.name === "usage";
  }
  return isNews && !hasEnded;
}

function isWaiting(state: ReportState): boolean {
  const totals = state.meter.totalsOf(SEAT.attemptId);
  return totals !== undefined && totals.openQuestions + totals.openApprovals > 0;
}

function createFleetReport(registration: Registration, facts: ProgramFacts, deps: ReportDeps): FleetReport {
  const isNative = isNativeDesktopProgram(registration);
  const canMeterUsage = registration.plan.pipeUsage === "turn";
  const state: ReportState = {
    meter: createFleetMeterConsumer({ catalog: facts.catalog, initialOwner: SEAT }),
    canMeterUsage,
    onError: deps.err,
    now: deps.now ?? ((): number => Math.floor(performance.now())),
    generation: facts.generation,
    isNative,
    isTurnOpen: false,
    isMetered: canMeterUsage && isNative,
    isUnsaid: false,
  };
  const publish = publisher(registration, state);
  facts.onFacts((told) => {
    if (count(state, told)) {
      publish();
    }
  });
  return {
    onTurn: (isOpen: boolean): void => {
      const isOpenNow = isOpen || isWaiting(state);
      if (isOpenNow !== state.isTurnOpen || state.isUnsaid) {
        state.isTurnOpen = isOpenNow;
        publish();
      }
    },
    onChildReplaced: (isNativeNow: boolean): void => {
      state.generation = facts.generation;
      state.meter.replaced(state.generation, state.now());
      state.isNative = isNativeNow;
      state.isMetered = canMeterUsage && isNativeNow;
      state.isTurnOpen = false;
      publish();
    },
  };
}

export type { FleetReport };
export { createFleetReport };
