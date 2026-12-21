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

interface TentativeTurn {
  readonly binding: SeatOwnerBinding;
  readonly factId: string;
}

const UNASSIGNED_OWNER: SeatOwnerBinding = { attemptId: "unassigned", owner: "unassigned" };

function turnKey(generation: number, turn: string): string {
  return `${generation}:${turn}`;
}

function openerKey(generation: number, opener: string): string {
  return `${generation}:${opener}`;
}

function waitDuration(attempt: MutableAttempt, at: number | undefined): number {
  if (attempt.waitingSince === undefined || at === undefined) {
    return attempt.waitedMs;
  }
  return attempt.waitedMs + Math.max(0, at - attempt.waitingSince);
}

function isUntouchedAttempt(attempt: MutableAttempt): boolean {
  return (
    attempt.turnsOpened === 0 &&
    attempt.turnsEnded === 0 &&
    attempt.tokens === 0 &&
    attempt.spendUsd === 0 &&
    attempt.timeMs === 0 &&
    attempt.contextTokens === undefined &&
    attempt.openQuestions.size === 0 &&
    attempt.openApprovals.size === 0 &&
    attempt.waitingSince === undefined &&
    attempt.waitedMs === 0 &&
    attempt.provenances.size === 0
  );
}

class MeterOwnershipTable {
  readonly attempts = new Map<string, MutableAttempt>();
  readonly turnBindings = new Map<string, SeatOwnerBinding>();
  readonly turnScopeBindings = new Map<string, SeatOwnerBinding>();
  readonly confirmedTurns = new Set<string>();
  readonly tentativeTurns = new Map<string, TentativeTurn>();
  readonly openerToTurn = new Map<string, string>();
  readonly inputBindings = new Map<string, SeatOwnerBinding>();
  readonly confirmedInputs = new Set<string>();
  readonly factBindings = new Map<string, SeatOwnerBinding>();
  readonly tentativeFactIds = new Set<string>();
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

  resolveConfirmedParent(parents: readonly string[]): SeatOwnerBinding | undefined {
    for (const parentId of parents) {
      if (!this.tentativeFactIds.has(parentId)) {
        const bound = this.factBindings.get(parentId);
        if (bound !== undefined) {
          return bound;
        }
      }
    }
    return undefined;
  }

  bindTurn(
    generation: number,
    turn: string,
    options: { readonly binding: SeatOwnerBinding; readonly isConfirmed: boolean },
  ): void {
    const key = turnKey(generation, turn);
    if (this.confirmedTurns.has(key)) {
      return;
    }
    this.turnBindings.set(key, options.binding);
    this.turnScopeBindings.set(turn, options.binding);
    if (options.isConfirmed) {
      this.confirmedTurns.add(key);
    }
  }

  confirmTurnFromInput(generation: number, turn: string, binding: SeatOwnerBinding): void {
    const key = turnKey(generation, turn);
    const tentative = this.tentativeTurns.get(key);
    if (tentative !== undefined) {
      this.tentativeTurns.delete(key);
      this.tentativeFactIds.delete(tentative.factId);
      this.factBindings.set(tentative.factId, binding);
      if (tentative.binding.attemptId !== binding.attemptId) {
        const previousAttempt = this.attempts.get(tentative.binding.attemptId);
        if (previousAttempt !== undefined && previousAttempt.turnsOpened > 0) {
          previousAttempt.turnsOpened -= 1;
          if (isUntouchedAttempt(previousAttempt)) {
            this.attempts.delete(tentative.binding.attemptId);
          }
        }
        this.ensureAttempt(binding).turnsOpened += 1;
      }
    }
    this.turnBindings.set(key, binding);
    this.turnScopeBindings.set(turn, binding);
    this.confirmedTurns.add(key);
  }

  bindInputEntry(
    core: Extract<MeterCoreFact, { readonly name: "input" }>,
    activeOwner: SeatOwnerBinding | undefined,
  ): SeatOwnerBinding | undefined {
    if (core.payload.status !== "entered" && core.payload.status !== "absorbed") {
      return undefined;
    }
    const associatedTurn =
      core.payload.turn ?? this.openerToTurn.get(openerKey(core.generation, core.payload.input));
    const prior = this.inputBindings.get(core.payload.input);
    if (prior !== undefined && this.confirmedInputs.has(core.payload.input)) {
      this.factBindings.set(core.id, prior);
      if (
        associatedTurn !== undefined &&
        !this.confirmedTurns.has(turnKey(core.generation, associatedTurn))
      ) {
        this.confirmTurnFromInput(core.generation, associatedTurn, prior);
      }
      return prior;
    }
    let confirmedTurnBinding: SeatOwnerBinding | undefined;
    if (associatedTurn !== undefined && this.confirmedTurns.has(turnKey(core.generation, associatedTurn))) {
      confirmedTurnBinding = this.turnBindings.get(turnKey(core.generation, associatedTurn));
    }
    const binding = confirmedTurnBinding ?? activeOwner ?? this.resolveConfirmedParent(core.parents);
    if (binding === undefined) {
      return undefined;
    }
    this.confirmedInputs.add(core.payload.input);
    this.inputBindings.set(core.payload.input, binding);
    this.factBindings.set(core.id, binding);
    if (associatedTurn !== undefined) {
      this.confirmTurnFromInput(core.generation, associatedTurn, binding);
    }
    return binding;
  }

  bindTurnEntry(
    core: Extract<MeterCoreFact, { readonly name: "turnOpened" }>,
    activeOwner: SeatOwnerBinding | undefined,
  ): SeatOwnerBinding | undefined {
    const key = turnKey(core.generation, core.payload.turn);
    if (core.payload.opener !== null) {
      this.openerToTurn.set(openerKey(core.generation, core.payload.opener), core.payload.turn);
    }
    if (this.confirmedTurns.has(key)) {
      const confirmed = this.turnBindings.get(key);
      if (confirmed !== undefined) {
        this.factBindings.set(core.id, confirmed);
      }
      return confirmed;
    }
    let confirmedOpener: SeatOwnerBinding | undefined;
    if (core.payload.opener !== null && this.confirmedInputs.has(core.payload.opener)) {
      confirmedOpener = this.inputBindings.get(core.payload.opener);
    }
    const isConfirmed = confirmedOpener !== undefined || core.payload.opener === null;
    const binding =
      confirmedOpener ??
      this.turnBindings.get(key) ??
      this.resolveConfirmedParent(core.parents) ??
      activeOwner;
    if (binding === undefined) {
      return undefined;
    }
    this.bindTurn(core.generation, core.payload.turn, { binding, isConfirmed });
    this.factBindings.set(core.id, binding);
    if (!isConfirmed) {
      this.tentativeTurns.set(key, { binding, factId: core.id });
      this.tentativeFactIds.add(core.id);
    }
    return binding;
  }

  bindEntry(core: MeterCoreFact, activeOwner: SeatOwnerBinding | undefined): SeatOwnerBinding | undefined {
    if (core.name === "input") {
      return this.bindInputEntry(core, activeOwner);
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
