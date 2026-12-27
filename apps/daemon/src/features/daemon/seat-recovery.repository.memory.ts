import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { RecoveryScope, SeatRecoveryRepository } from "./seat-recovery.repository.ts";

interface RecoveryEntry {
  cancellation: number;
  attempt: string | undefined;
}

interface ScopeEntry extends RecoveryScope {
  isCancelled: boolean;
}

interface RecoveryState {
  readonly pending: Map<SeatName, RecoveryEntry>;
  readonly scopes: Map<string, ScopeEntry>;
}

function cancellationOf(entry: RecoveryEntry | undefined): number | undefined {
  if (entry?.cancellation === 0) {
    return undefined;
  }
  return entry?.cancellation;
}

function cancelScope(state: RecoveryState, attempt: string | undefined): void {
  const scope = state.scopes.get(attempt ?? "");
  if (scope !== undefined) {
    scope.isCancelled = true;
  }
}

function beginAttempt(state: RecoveryState, seat: SeatName, options: { readonly attempt: string }): boolean {
  const entry = state.pending.get(seat);
  if (entry === undefined || entry.cancellation !== 0) {
    return false;
  }
  cancelScope(state, entry.attempt);
  entry.attempt = options.attempt;
  return true;
}

function cancel(state: RecoveryState, seat: SeatName): void {
  const entry = state.pending.get(seat);
  if (entry !== undefined) {
    entry.cancellation += 1;
    cancelScope(state, entry.attempt);
  }
}

function remove(state: RecoveryState, seat: SeatName): void {
  const entry = state.pending.get(seat);
  if (entry?.cancellation === 0) {
    const attempt = entry.attempt ?? "";
    if (state.scopes.get(attempt)?.isCancelled === false) {
      state.scopes.delete(attempt);
    }
    state.pending.delete(seat);
  }
}

function recordScope(state: RecoveryState, launch: RecoveryScope): boolean {
  const entry = state.pending.get(launch.seat);
  if (entry?.attempt === launch.attempt && entry.cancellation === 0) {
    state.scopes.set(launch.attempt, { ...launch, isCancelled: false });
    return true;
  }
  return false;
}

export function createSeatRecoveryRepositoryMemory(): SeatRecoveryRepository {
  const pending = new Map<SeatName, RecoveryEntry>();
  const state: RecoveryState = { pending, scopes: new Map() };
  return {
    enqueue: (seats: readonly SeatName[]): void => {
      for (const seat of seats) {
        if (!pending.has(seat)) {
          pending.set(seat, { cancellation: 0, attempt: undefined });
        }
      }
    },
    list: (): readonly SeatName[] =>
      [...pending].filter(([, entry]) => entry.cancellation === 0).map(([seat]) => seat),
    remove: (seat: SeatName): void => remove(state, seat),
    cancel: (seat: SeatName): void => cancel(state, seat),
    cancellationOf: (seat: SeatName): number | undefined => cancellationOf(pending.get(seat)),
    beginAttempt: (seat: SeatName, attempt: string): boolean => beginAttempt(state, seat, { attempt }),
    isAttemptCancelled: (seat: SeatName, attempt: string): boolean =>
      pending.get(seat)?.attempt === attempt && cancellationOf(pending.get(seat)) !== undefined,
    isAttemptPending: (seat: SeatName, attempt: string): boolean =>
      pending.get(seat)?.attempt === attempt && pending.get(seat)?.cancellation === 0,
    recordScope: (seat: SeatName, attempt: string, options: { readonly scope: ScopeName }): boolean =>
      recordScope(state, { seat, attempt, scope: options.scope }),
    listCancelledScopes: (): readonly RecoveryScope[] =>
      [...state.scopes.values()].filter((scope) => scope.isCancelled),
    scopeCleaned: (attempt: string): void => {
      if (state.scopes.get(attempt)?.isCancelled === true) {
        state.scopes.delete(attempt);
      }
    },
    allow: (seat: SeatName, cancellation: number): void => {
      if (cancellation > 0 && pending.get(seat)?.cancellation === cancellation) {
        pending.delete(seat);
      }
    },
  };
}
