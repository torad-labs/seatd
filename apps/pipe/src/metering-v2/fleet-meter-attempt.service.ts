import { baselineKeyString, computeCumulativeDelta, type MeterCoreFact } from "./fleet-meter.policy.ts";
import type { AttemptMeterTotals, FleetMeterOptions, SeatOwnerBinding } from "./fleet-meter.types.ts";

/* One account of the meter: what each fact adds to it, whoever keeps it and however many there are. */

type UsageFact = Extract<MeterCoreFact, { readonly name: "usage" }>;
type PromptFact = Extract<MeterCoreFact, { readonly name: "promptOpened" | "promptSettled" }>;

const MS_PER_SECOND = 1000;

interface MutableAttempt {
  readonly binding: SeatOwnerBinding;
  turnsOpened: number;
  turnsEnded: number;
  tokens: number;
  spendUsd: number;
  timeMs: number;
  contextTokens: number | undefined;
  readonly openQuestions: Set<string>;
  readonly openApprovals: Set<string>;
  waitingSince: number | undefined;
  waitedMs: number;
  readonly provenances: Set<string>;
}

function newAttempt(binding: SeatOwnerBinding): MutableAttempt {
  return {
    binding,
    turnsOpened: 0,
    turnsEnded: 0,
    tokens: 0,
    spendUsd: 0,
    timeMs: 0,
    contextTokens: undefined,
    openQuestions: new Set(),
    openApprovals: new Set(),
    waitingSince: undefined,
    waitedMs: 0,
    provenances: new Set(),
  };
}

function waitDuration(attempt: MutableAttempt, at: number | undefined): number {
  if (attempt.waitingSince === undefined || at === undefined) {
    return attempt.waitedMs;
  }
  return attempt.waitedMs + Math.max(0, at - attempt.waitingSince);
}

function attemptTotals(attempt: MutableAttempt, at: number | undefined): AttemptMeterTotals {
  return {
    attemptId: attempt.binding.attemptId,
    owner: attempt.binding.owner,
    ...(attempt.binding.workId !== undefined && { workId: attempt.binding.workId }),
    turnsOpened: attempt.turnsOpened,
    turnsEnded: attempt.turnsEnded,
    tokens: attempt.tokens,
    spendUsd: attempt.spendUsd,
    timeMs: attempt.timeMs,
    contextTokens: attempt.contextTokens,
    openQuestions: attempt.openQuestions.size,
    openApprovals: attempt.openApprovals.size,
    humanWaitMs: waitDuration(attempt, at),
    provenances: [...attempt.provenances],
  };
}

function isWaiting(attempt: MutableAttempt): boolean {
  return attempt.openQuestions.size + attempt.openApprovals.size > 0;
}

/** A single interval covers all prompts that overlap. */
function applyPrompt(attempt: MutableAttempt, { name, payload }: PromptFact, at: number): void {
  if (name === "promptOpened") {
    if (!isWaiting(attempt)) {
      attempt.waitingSince = at;
    }
    if (payload.kind === "question") {
      attempt.openQuestions.add(payload.prompt);
    } else {
      attempt.openApprovals.add(payload.prompt);
    }
    return;
  }
  attempt.openQuestions.delete(payload.prompt);
  attempt.openApprovals.delete(payload.prompt);
  if (!isWaiting(attempt)) {
    attempt.waitedMs = waitDuration(attempt, at);
    attempt.waitingSince = undefined;
  }
}

/** What a measurement adds to the ones before it. Totals advance in the order they were seen. */
function deltaOf(
  baselines: Map<string, number>,
  { generation, payload }: UsageFact,
  baselineMode: NonNullable<FleetMeterOptions["baselineMode"]>,
): number {
  const { quantity, unit, scope, mode, measurement, provenance } = payload;
  if (measurement === "context") {
    return 0;
  }
  if (mode !== "cumulative") {
    return quantity;
  }
  const key = baselineKeyString({ generation, scope, measurement, unit, provenance });
  const { delta, nextBaseline } = computeCumulativeDelta(baselines.get(key), quantity, { baselineMode });
  baselines.set(key, nextBaseline);
  return delta;
}

function applyUsage(attempt: MutableAttempt, { payload }: UsageFact, delta: number): void {
  const { quantity, unit, measurement, provenance } = payload;
  attempt.provenances.add(provenance);
  if (measurement === "context") {
    attempt.contextTokens = quantity;
  } else if (measurement === "tokens") {
    attempt.tokens += delta;
  } else if (measurement === "spend") {
    attempt.spendUsd += delta;
  } else if (unit === "s") {
    attempt.timeMs += delta * MS_PER_SECOND;
  } else {
    attempt.timeMs += delta;
  }
}

/** Closes what the program that ran asked, and forgets the size of its window. */
function leaveProgram(attempt: MutableAttempt, at: number): void {
  attempt.contextTokens = undefined;
  if (isWaiting(attempt)) {
    attempt.waitedMs = waitDuration(attempt, at);
    attempt.waitingSince = undefined;
    attempt.openQuestions.clear();
    attempt.openApprovals.clear();
  }
}

export type { MutableAttempt };
export { applyPrompt, applyUsage, attemptTotals, deltaOf, isWaiting, leaveProgram, newAttempt };
