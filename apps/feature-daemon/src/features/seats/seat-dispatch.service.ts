import { CANONICAL_GRID_SIZE, replayEndSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatEffect, SeatLifecycleEvent, SeatRecord, SeatState, SeatTransition } from "./seat.types.ts";
import { isCurrent, isLedByDaemon, type SeatCore, type SeatGeneration } from "./seat-core.service.ts";
import {
  closeKeptScreen,
  closeOutputLog,
  closeScreen,
  extendEpisode,
  killLeader,
  openEpisode,
  publishExit,
} from "./seat-effects.service.ts";
import { exitOnThisHost } from "./seat-exit.policy.ts";
import { retirementEvidence } from "./seat-isolation.policy.ts";
import { transitionSeat } from "./seat-lifecycle.machine.ts";
import { releaseSeatName } from "./seat-names.service.ts";
import { runScopeStop, scheduleScopeStop, scheduleStuckHeal } from "./seat-scope-stop.service.ts";
import { stamp } from "./seat-stamps.service.ts";
import { isKillEvent } from "./seat-state-view.policy.ts";
import { notifyStateWaiters } from "./seat-state-waiters.service.ts";

/** The newest settled natural exits kept for `list` and `alive` (`pty/Lifecycle.kt:1073-1079`). */
const MAX_EXITED_TOMBSTONES = 64;

/** The two states a seat passes between when one event moves it. */
interface StateChange {
  readonly from: SeatState["kind"];
  readonly to: SeatState["kind"];
}

/**
 * Opens the seat's screen: a new one at the grid its spawn asked for, or for an adopted seat the one rebuilt from the replay the terminal
 * holder kept, which it then lets go. A replay that cannot be restored falls back to a clean screen at the size it
 * ends at, the terminal's, so one bad seat never crashes startup.
 */
function openSeatScreen(generation: SeatGeneration): void {
  const { core, seat, runtime } = generation;
  const { replay } = runtime;
  runtime.replay = undefined;
  if (replay === undefined) {
    core.deps.screens.open(seat, runtime.request?.size ?? CANONICAL_GRID_SIZE);
  } else {
    try {
      core.deps.screens.restore(seat, replay);
    } catch (error) {
      core.deps.logger.error("restoring a seat's screen replay failed; opening a clean screen", {
        seat,
        error: String(error),
      });
      core.deps.screens.close(seat);
      core.deps.screens.open(seat, replayEndSize(replay));
    }
  }
  runtime.isScreenOpen = true;
  runtime.isFeeding = true;
}

/** An adopted seat's token is the one its process carries, so it is accepted again, never minted. */
function restoreToken(generation: SeatGeneration): void {
  const { core, seat, runtime } = generation;
  if (runtime.token !== undefined) {
    core.deps.credentials.restore(seat, runtime.token);
  }
}

/**
 * A new token, or for a pipe seat whose caller registers its running process again (32-pipe-seats.md) the token
 * that process carries, accepted again so the seat keeps the identity it was started with.
 */
function mintedToken(generation: SeatGeneration): string {
  const { core, seat, runtime } = generation;
  const kept = runtime.external?.token;
  if (kept === undefined) {
    return core.deps.credentials.mint(seat);
  }
  core.deps.credentials.restore(seat, kept);
  return kept;
}

function dispatchToSeat(generation: SeatGeneration): (event: SeatLifecycleEvent) => void {
  return (event: SeatLifecycleEvent): void => dispatch(generation, event);
}

/** Runs the effects that leave the record as it was. */
function runRecordKeepingEffect(
  generation: SeatGeneration,
  record: SeatRecord,
  effect: Exclude<SeatEffect, { readonly kind: "openEpisode" | "replaceProcessPid" }>,
): void {
  const { core, seat, runtime } = generation;
  const { deps } = core;
  switch (effect.kind) {
    case "mintToken":
      runtime.token = mintedToken(generation);
      return;
    case "revokeToken":
      if (runtime.request?.isolation === undefined) {
        deps.credentials.revoke(seat);
      }
      return;
    case "restoreToken":
      restoreToken(generation);
      return;
    case "refuseSpawn":
    case "replySpawnFailed":
    case "freeName":
      return;
    case "openScreen":
    case "restoreScreen":
      openSeatScreen(generation);
      return;
    case "extendEpisode":
      extendEpisode(generation, record);
      return;
    case "stopScope":
      runtime.pendingStop = runScopeStop(generation, { stop: effect, onEvent: dispatchToSeat(generation) });
      return;
    case "scheduleScopeStop":
      scheduleScopeStop(generation, { ...effect, onEvent: dispatchToSeat(generation) });
      return;
    case "killProcess":
      killLeader(generation, record);
      return;
    case "stampEpisode":
      stamp(core, record, effect);
      return;
    case "publishExit":
      publishExit(generation, { record, exit: effect.exit });
      return;
    case "closeScreen":
      closeScreen(generation, record);
      return;
    case "rejected":
      deps.logger.warn("seat event rejected", { seat, event: effect.event, state: effect.state });
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unhandled seat effect: ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Runs one effect against the record as it now stands, and returns the record it leaves. */
function runEffect(generation: SeatGeneration, record: SeatRecord, effect: SeatEffect): SeatRecord {
  if (effect.kind === "openEpisode") {
    return openEpisode(generation, record);
  }
  if (effect.kind === "replaceProcessPid") {
    if (record.episode !== undefined) {
      generation.core.deps.episodes.replacePid(record.episode, effect.pid);
    }
    return { ...record, pid: effect.pid };
  }
  runRecordKeepingEffect(generation, record, effect);
  return record;
}

/**
 * Releases what the process of a seat that settled or went stuck held: its terminal, and any stop
 * still on the clock. A stuck seat keeps its name and slot, never its PTY.
 */
function releaseProcess(generation: SeatGeneration): void {
  const { runtime } = generation;
  if (runtime.stopTimer !== undefined) {
    generation.core.deps.clock.clearTimer(runtime.stopTimer);
    runtime.stopTimer = undefined;
  }
  // The process wrote its last byte, so its log holds everything it will.
  closeOutputLog(generation);
  runtime.process?.[Symbol.dispose]();
}

/** Reaps a settled exit the bounded tombstones pushed out, if it is still settled. */
function reapStaleTombstone(core: SeatCore, seat: SeatName): void {
  const stale = core.deps.registry.get(seat);
  const staleRuntime = core.runtimes.get(seat);
  if (stale?.state.kind === "settled" && staleRuntime !== undefined) {
    dispatch({ core, seat: stale.seat, runtime: staleRuntime }, { kind: "reaped" });
  }
}

/** Reaps a settled seat when nothing more will be asked of it, or keeps it as a bounded tombstone. */
function afterSettled(generation: SeatGeneration, record: SeatRecord): void {
  const { core, runtime } = generation;
  // Disposable history belongs to the ledger. Only an explicitly kept screen still holds the name.
  const isDisposable = runtime.request?.isolation !== undefined && !runtime.isRetainedOnExit;
  if (record.isKillRequested || runtime.external !== undefined || isDisposable) {
    dispatch(generation, { kind: "reaped" });
    return;
  }
  core.tombstones.add(record.seat);
  while (core.tombstones.size > MAX_EXITED_TOMBSTONES) {
    const oldest = core.tombstones.values().next().value;
    if (oldest === undefined) {
      return;
    }
    core.tombstones.delete(oldest);
    reapStaleTombstone(core, oldest);
  }
}

/** Runs a transition's effects in order. A throw commits the record it leaves, with its fact, then rethrows. */
function runTransitionEffects(
  generation: SeatGeneration,
  records: { readonly current: SeatRecord; readonly started: SeatRecord },
  transition: SeatTransition,
): SeatRecord {
  const { core } = generation;
  let { started: record } = records;
  for (const effect of transition.effects) {
    try {
      record = runEffect(generation, record, effect);
    } catch (effectError) {
      if (transition.state.kind !== "removed") {
        core.deps.registry.put(record);
        core.facts.changed(records.current, record);
      }
      throw effectError;
    }
  }
  return record;
}

/** What follows a state change: the process of a seat that ended is released, and waiters hear of it. */
function afterStateChange(generation: SeatGeneration, record: SeatRecord, change: StateChange): void {
  if (change.from === change.to) {
    return;
  }
  if (record.state.kind === "settled" || record.state.kind === "stuck") {
    releaseProcess(generation);
    const identity = generation.runtime.request?.isolation;
    if (identity !== undefined) {
      generation.core.deps.isolation?.ended(identity.resourceId, retirementEvidence(record.state));
    }
  }
  if (change.to === "stuck" && record.state.kind === "stuck") {
    scheduleStuckHeal(generation, { scope: record.state.scope, onEvent: dispatchToSeat(generation) });
  }
  if (change.to === "settled") {
    afterSettled(generation, record);
  }
  notifyStateWaiters(generation.core);
}

/** A transition the registry now holds, and the phases it moved the seat between. */
interface Committed {
  readonly record: SeatRecord;
  readonly change: StateChange;
}

/**
 * Feeds one event to the seat's machine and commits the transition: the record is written before the effects, so they
 * read the state they move the seat to, and again after them. Only that second write commits it, with its fact.
 * An event that would kill the daemon's own process moves nothing: the seat ends when the daemon does.
 */
function commitTransition(generation: SeatGeneration, event: SeatLifecycleEvent): Committed | undefined {
  const { core, seat } = generation;
  const { registry } = core.deps;
  const current = registry.get(seat);
  if (current === undefined || !isCurrent(generation)) {
    return undefined;
  }
  if (isKillEvent(current.state, event) && isLedByDaemon(core, current)) {
    core.deps.logger.warn("a seat that runs this daemon was not ended", { seat, event: event.kind });
    return undefined;
  }
  const transition = transitionSeat(current.state, exitOnThisHost(event, core.deps.scopes.capabilities));
  const isKillRequested = current.isKillRequested || isKillEvent(current.state, event);
  const started: SeatRecord = { ...current, state: transition.state, isKillRequested };
  if (transition.state.kind !== "removed") {
    registry.put(started);
  }
  const record = runTransitionEffects(generation, { current, started }, transition);
  if (transition.state.kind === "removed") {
    if (generation.runtime.stopTimer !== undefined) {
      core.deps.clock.clearTimer(generation.runtime.stopTimer);
      generation.runtime.stopTimer = undefined;
    }
    // A seat that remained on exit kept its screen until now; a spawn that failed may have opened a log.
    closeKeptScreen(generation);
    registry.remove(seat);
    core.facts.committed({ kind: "removed", seat, episode: record.episode });
    core.runtimes.delete(seat);
    core.tombstones.delete(seat);
    releaseSeatName(core, seat);
  } else {
    registry.put(record);
    core.facts.changed(current, record);
  }
  return { record, change: { from: current.state.kind, to: transition.state.kind } };
}

/**
 * Feeds one event to a seat's machine and runs its effects in order; an event for a generation that is no longer
 * current is dropped. The transition's fact is published once it commits and the outermost seat operation returns,
 * never from inside its effects; one whose effect throws publishes the record it left. What follows the change, a
 * released process or a reaped record, runs after, so a reader hears a settled seat before it is reaped.
 */
export function dispatch(generation: SeatGeneration, event: SeatLifecycleEvent): void {
  const committed = generation.core.facts.within(() => commitTransition(generation, event));
  if (committed !== undefined) {
    afterStateChange(generation, committed.record, committed.change);
  }
}

/** Runs the effects of a spawn's admission in order, with no registry bookkeeping beyond the caller's. */
export function runAdmissionEffects(
  generation: SeatGeneration,
  plan: { readonly record: SeatRecord; readonly effects: readonly SeatEffect[] },
): SeatRecord {
  let { record } = plan;
  for (const effect of plan.effects) {
    record = runEffect(generation, record, effect);
  }
  return record;
}
