import type { MeterCoreFact } from "./fleet-meter.policy.ts";
import type { AttemptMeterTotals, SeatOwnerBinding } from "./fleet-meter.types.ts";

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

const UNASSIGNED_OWNER: SeatOwnerBinding = { attemptId: "unassigned", owner: "unassigned" };

function turnKey(generation: number, turn: string): string {
  return `${generation}:${turn}`;
}

function waitDuration(attempt: MutableAttempt, at: number | undefined): number {
  if (attempt.waitingSince === undefined || at === undefined) {
    return attempt.waitedMs;
  }
  return attempt.waitedMs + Math.max(0, at - attempt.waitingSince);
}

class MeterOwnershipTable {
  readonly attempts = new Map<string, MutableAttempt>();
  readonly turnBindings = new Map<string, SeatOwnerBinding>();
  readonly turnScopeBindings = new Map<string, SeatOwnerBinding>();
  readonly inputBindings = new Map<string, SeatOwnerBinding>();
  readonly factBindings = new Map<string, SeatOwnerBinding>();
  readonly promptBindings = new Map<
    string,
    { readonly attempt: SeatOwnerBinding; readonly kind: "permission" | "question" }
  >();

  ensureAttempt(binding: SeatOwnerBinding): MutableAttempt {
    const existing = this.attempts.get(binding.attemptId);
    if (existing !== undefined) {
      return existing;
    }
    const created: MutableAttempt = {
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
    this.attempts.set(binding.attemptId, created);
    return created;
  }

  resolveParent(parents: readonly string[]): SeatOwnerBinding | undefined {
    for (const parentId of parents) {
      const bound = this.factBindings.get(parentId);
      if (bound !== undefined) {
        return bound;
      }
    }
    return undefined;
  }

  bindTurn(generation: number, turn: string, binding: SeatOwnerBinding): void {
    const key = turnKey(generation, turn);
    if (!this.turnBindings.has(key)) {
      this.turnBindings.set(key, binding);
      this.turnScopeBindings.set(turn, binding);
    }
  }

  bindInputEntry(
    core: Extract<MeterCoreFact, { readonly name: "input" }>,
    activeOwner: SeatOwnerBinding | undefined,
  ): SeatOwnerBinding | undefined {
    if (core.payload.status !== "entered" && core.payload.status !== "absorbed") {
      return undefined;
    }
    let existingTurn: SeatOwnerBinding | undefined;
    if (core.payload.turn !== undefined) {
      existingTurn = this.turnBindings.get(turnKey(core.generation, core.payload.turn));
    }
    const binding =
      existingTurn ??
      this.inputBindings.get(core.payload.input) ??
      this.resolveParent(core.parents) ??
      activeOwner;
    if (binding === undefined) {
      return undefined;
    }
    this.inputBindings.set(core.payload.input, binding);
    this.factBindings.set(core.id, binding);
    if (core.payload.turn !== undefined) {
      this.bindTurn(core.generation, core.payload.turn, binding);
    }
    return binding;
  }

  bindTurnEntry(
    core: Extract<MeterCoreFact, { readonly name: "turnOpened" }>,
    activeOwner: SeatOwnerBinding | undefined,
  ): SeatOwnerBinding | undefined {
    let fromOpener: SeatOwnerBinding | undefined;
    if (core.payload.opener !== null) {
      fromOpener = this.inputBindings.get(core.payload.opener);
    }
    const binding =
      this.turnBindings.get(turnKey(core.generation, core.payload.turn)) ??
      fromOpener ??
      this.resolveParent(core.parents) ??
      activeOwner;
    if (binding === undefined) {
      return undefined;
    }
    this.bindTurn(core.generation, core.payload.turn, binding);
    this.factBindings.set(core.id, binding);
    return binding;
  }

  bindEntry(core: MeterCoreFact, activeOwner: SeatOwnerBinding | undefined): SeatOwnerBinding | undefined {
    if (core.name === "input") {
      return this.bindInputEntry(core, activeOwner);
    }
    if (core.name === "turnOpened") {
      return this.bindTurnEntry(core, activeOwner);
    }
    return undefined;
  }

  closeOpenPrompts(at: number): void {
    for (const attempt of this.attempts.values()) {
      if (attempt.openQuestions.size + attempt.openApprovals.size > 0) {
        attempt.waitedMs = waitDuration(attempt, at);
        attempt.waitingSince = undefined;
        attempt.openQuestions.clear();
        attempt.openApprovals.clear();
      }
    }
    this.promptBindings.clear();
  }

  snapshotAttempts(at: number | undefined): Readonly<Record<string, AttemptMeterTotals>> {
    const entries: [string, AttemptMeterTotals][] = [];
    for (const [id, attempt] of this.attempts) {
      entries.push([
        id,
        {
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
        },
      ]);
    }
    return Object.fromEntries(entries);
  }
}

export type { MutableAttempt };
export { MeterOwnershipTable, turnKey, UNASSIGNED_OWNER, waitDuration };
