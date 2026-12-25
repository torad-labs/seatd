import { err, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatRecord } from "./seat.types.ts";
import { releaseAfterChange } from "./seat-capacity.service.ts";
import { isCurrent, type SeatCore, type SeatGeneration } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { closeOutputLog } from "./seat-effects.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import type { ScopeLaunch, ScopeStopOutcome } from "./seat-scopes.port.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";
import { stamp } from "./seat-stamps.service.ts";

/** What one scope stop's retries keep: whose scope it is, and how many attempts have run. */
interface ScopeStopRetry {
  readonly core: SeatCore;
  readonly seat: SeatName;
  readonly scope: ScopeName;
  readonly context: string;
  attempt: number;
}

/** What a failed spawn attempt cleans up: which seat's child, under which scope, and why it failed. */
interface AttemptCleanup {
  readonly seat: SeatName;
  readonly scope: ScopeName | undefined;
  readonly reason: string;
}

function scheduleAnotherStop(retry: ScopeStopRetry): void {
  const { clock, limits } = retry.core.deps;
  if (retry.attempt < limits.scopeStops.attemptLimit) {
    retry.attempt += 1;
    clock.setTimer(limits.scopeStops.retryDelayMs, () => {
      tryScopeStop(retry);
    });
  }
}

function warnStopError(retry: ScopeStopRetry, stopError: unknown): void {
  retry.core.deps.logger.warn(`${retry.context} could not stop its scope`, {
    seat: retry.seat,
    scope: retry.scope,
    stopError: String(stopError),
  });
  scheduleAnotherStop(retry);
}

function tryScopeStop(retry: ScopeStopRetry): void {
  let stopped: Promise<ScopeStopOutcome>;
  try {
    stopped = retry.core.deps.scopes.stop(retry.scope);
  } catch (error) {
    warnStopError(retry, error);
    return;
  }
  void stopped.then(
    (outcome) => {
      if (outcome === "failed") {
        retry.core.deps.logger.warn(`${retry.context} scope stop failed`, {
          seat: retry.seat,
          scope: retry.scope,
          attempt: retry.attempt,
        });
        scheduleAnotherStop(retry);
      }
    },
    (stopError: unknown) => {
      warnStopError(retry, stopError);
    },
  );
}

/** Signals the attempt's child and releases its terminal, each failure logged and neither fatal. */
function releaseAttemptProcess(
  core: SeatCore,
  seatProcess: SeatProcess | undefined,
  cleanup: AttemptCleanup,
): void {
  const { seat, scope } = cleanup;
  try {
    seatProcess?.signal("SIGKILL");
  } catch (error) {
    core.deps.logger.warn("spawn cleanup could not signal its process", {
      seat,
      scope,
      error: String(error),
    });
  }
  try {
    seatProcess?.[Symbol.dispose]();
  } catch (error) {
    core.deps.logger.warn("spawn cleanup dispose failed", { seat, scope, error: String(error) });
  }
}

/**
 * No live record exists to drive: the attempt failed before its seat went live, or the registry write itself did. So
 * only this attempt's child is reaped, as best effort, and the name, the slot and the token are released.
 */
function reapOrphanAttempt(
  generation: SeatGeneration,
  record: SeatRecord | undefined,
  cleanup: AttemptCleanup,
): void {
  const { core, seat, runtime } = generation;
  const { scope, reason } = cleanup;
  try {
    const { process: seatProcess } = runtime;
    runtime.process = undefined;
    releaseAttemptProcess(core, seatProcess, cleanup);
    if (scope !== undefined) {
      retryScopeStop(core, { scope, seat, context: "spawn cleanup" });
    }
    closeAttemptScreen(generation, scope);
    closeOutputLog(generation);
    if (record?.episode !== undefined) {
      stamp(core, record, { reason: "spawnFailed", cause: reason });
      // No exit is published for this attempt, so nothing else forgets its end.
      core.winningEnds.delete(record.episode);
    }
  } finally {
    const identity = runtime.request?.isolation;
    if (identity !== undefined) {
      core.deps.isolation?.ended(identity.resourceId, "exit_unconfirmed");
    }
    if (isCurrent(generation)) {
      if (identity === undefined) {
        core.deps.credentials.revoke(seat);
      }
      core.deps.registry.remove(seat);
      core.facts.committed({ kind: "removed", seat, episode: record?.episode });
      core.runtimes.delete(seat);
      // The record left without a transition, so the slot it held is announced here.
      releaseAfterChange(core);
    }
  }
}

/** Stops a scope, again after `retryDelayMs` while an attempt fails, up to the configured limit. */
function retryScopeStop(
  core: SeatCore,
  options: { readonly scope: ScopeName; readonly seat: SeatName; readonly context: string },
): void {
  tryScopeStop({ core, seat: options.seat, scope: options.scope, context: options.context, attempt: 1 });
}

/** Closes the screen a launch attempt opened, if it is still open; a close that throws is only logged. */
export function closeAttemptScreen(generation: SeatGeneration, scope: ScopeName | undefined): void {
  const { core, seat, runtime } = generation;
  if (!runtime.isScreenOpen) {
    return;
  }
  runtime.isScreenOpen = false;
  try {
    core.deps.screens.close(seat);
  } catch (error) {
    core.deps.logger.warn("spawn cleanup could not close its screen", { seat, scope, error: String(error) });
  }
}

/** The message of a thrown `Error`, and the text of anything else thrown. */
export function errorReasonOf(thrown: unknown): string {
  if (thrown instanceof Error) {
    return thrown.message;
  }
  return String(thrown);
}

/**
 * Fails a spawn whose launch gave no process, refused or thrown: the seat's name, slot and token are freed, and the
 * scope prepared for it is stopped, and stopped again once `lateEnd` settles, since a program its launcher started after
 * all made the scope only then. An isolated launch's scope is its own controls' to stop. One that a running program is
 * registered in again was not prepared for this: the program runs on, and its launcher may register it once more.
 */
export function failLaunch(
  generation: SeatGeneration,
  options: {
    readonly scope: ScopeLaunch | undefined;
    readonly reason: string;
    readonly lateEnd?: Promise<void> | undefined;
  },
): Result<never, SpawnFailure> {
  const { core, seat, runtime } = generation;
  const { scope, reason, lateEnd } = options;
  dispatch(generation, { kind: "spawnFailed", reason });
  const isPrepared = runtime.request?.isolation === undefined && runtime.external?.scope === undefined;
  if (scope !== undefined && isPrepared) {
    const stopScope = (): void =>
      retryScopeStop(core, { scope: scope.scope, seat, context: "spawn cleanup" });
    stopScope();
    void lateEnd?.then(stopScope, stopScope);
  }
  return err({ kind: "launchFailed", reason });
}

/**
 * Rolls back a spawn whose child started but whose bookkeeping threw. The attempt already
 * reached `live` in the registry, so it is driven through the normal kill lifecycle instead of
 * being torn down by hand: its episode is stamped `spawnFailed` first so the kill's `killed`
 * stamp loses, then `killRequested` stops its scope with the machine's retries and holds its
 * name and capacity until the stop is proven or the seat goes `stuck`. A dead leader does not
 * empty its scope on its own — descendants may still live in it — so only the confirmed scope
 * stop frees the slot (`server/Dispatch.kt:688-696,781-805`).
 */
export function failSpawnedAttempt(
  generation: SeatGeneration,
  options: { readonly scope: ScopeName | undefined; readonly reason: string },
): void {
  const { core, seat, runtime } = generation;
  const record = core.deps.registry.get(seat);
  runtime.isFeeding = false;
  if (record?.state.kind === "live" && isCurrent(generation)) {
    if (record.episode !== undefined) {
      stamp(core, record, { reason: "spawnFailed", cause: options.reason });
    }
    dispatch(generation, { kind: "killRequested" });
    return;
  }
  reapOrphanAttempt(generation, record, { seat, scope: options.scope, reason: options.reason });
}
