import type { Delivery } from "@seatd/host/process-signals.port";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit, SeatGone, SeatLifecycleEvent, SeatRunsDaemon, SeatSignal } from "./seat.types.ts";
import { isLedByDaemon, type SeatCore, type SeatGeneration } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { liveRuntime } from "./seat-input.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import { stopLaunches } from "./seat-launches.service.ts";
import { signalLeaderLife } from "./seat-leader-life.service.ts";
import { killedByHandle } from "./seat-leader-stop.service.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";
import { seatGone, seatRunsDaemon } from "./seat-state-view.policy.ts";
import { settleAnsweredKill } from "./seat-unreported-kill.service.ts";

/** Runs `use` on the seat's live process, or answers that the seat is gone. */
function withLiveProcess(
  core: SeatCore,
  seat: SeatName,
  use: (seatProcess: SeatProcess) => void,
): Result<void, SeatGone> {
  const runtime = liveRuntime(core, seat);
  if (runtime?.process === undefined) {
    return seatGone(seat);
  }
  use(runtime.process);
  return ok();
}

/** Deliver to the captured runtime. Lifecycle dispatch and scope retries keep that generation, not its name. */
async function stopGeneration(generation: SeatGeneration): Promise<ScopeStopOutcome | undefined> {
  dispatch(generation, { kind: "killRequested" });
  return await generation.runtime.pendingStop;
}

/**
 * How long, after a process's handle reported its Stop delivered, the answer waits for the process's exit to be
 * reported too. A held terminal reports the two apart, and an exit that does not come in this time is not waited for.
 */
const EXIT_EVIDENCE_WAIT_MS = 1000;

/** What a Stop by episode answered: whether it was delivered, and how the process was seen to end by then, if seen. */
interface EpisodeStop {
  readonly isStopped: boolean;
  /**
   * The exit the stopped episode's own process reported by the time of the answer: what was observed, which another
   * signal or the process itself may have caused as much as the Stop. Absent where no end was seen, as for a scope's
   * acknowledgement, and never filled in from the Stop having been delivered.
   */
  readonly exit: SeatExit | undefined;
}

const NOT_STOPPED: EpisodeStop = { isStopped: false, exit: undefined };

/** The process's exit if it is reported within the wait, and undefined for an exit nobody saw. */
async function exitSeenWithin(generation: SeatGeneration, child: SeatProcess): Promise<SeatExit | undefined> {
  const { clock } = generation.core.deps;
  const lapse = Promise.withResolvers<undefined>();
  const timer = clock.setTimer(EXIT_EVIDENCE_WAIT_MS, () => lapse.resolve(undefined));
  try {
    const exit = await Promise.race([child.exited, lapse.promise]);
    if (exit?.code === undefined && exit?.signal === undefined) {
      return undefined;
    }
    return exit;
  } catch (error: unknown) {
    generation.core.deps.logger.warn("a stopped process's exit could not be read", {
      seat: generation.seat,
      error,
    });
    return undefined;
  } finally {
    clock.clearTimer(timer);
  }
}

/**
 * Stops the episode's own process: through its handle, or where that confirms nothing, by its recorded life. Either is
 * that very process, so a Stop never reaches another, and one a silent holder may still act on later is not answered as
 * undelivered while the daemon can deliver it itself.
 */
async function stopBoundProcess(generation: SeatGeneration, child: SeatProcess): Promise<EpisodeStop> {
  const { runtime } = generation;
  if (child.stopExact === undefined || runtime.exactStop !== undefined) {
    return NOT_STOPPED;
  }
  const delivery = killedByHandle(generation, child).catch((error: unknown) => {
    generation.core.deps.logger.warn("exact Stop was not confirmed", { seat: generation.seat, error });
    return false;
  });
  runtime.exactStop = delivery;
  let delivered: boolean;
  try {
    delivered = await delivery;
    if (delivered === true && liveRuntime(generation.core, generation.seat) === runtime) {
      const onEvent = (event: SeatLifecycleEvent): void => dispatch(generation, event);
      onEvent({ kind: "killRequested", isAlreadyDelivered: true });
      settleAnsweredKill(generation, onEvent);
    }
  } finally {
    runtime.exactStop = undefined;
  }
  if (!delivered) {
    return NOT_STOPPED;
  }
  return { isStopped: true, exit: await exitSeenWithin(generation, child) };
}

/** Delegates query replies to this raw terminal until its stream ends, for this generation only. */
export function delegateTerminalReplies(core: SeatCore, seat: SeatName): (() => void) | undefined {
  const runtime = core.runtimes.get(seat);
  if (runtime === undefined) {
    return undefined;
  }
  runtime.rawTerminals ??= new Set();
  const { rawTerminals: terminals } = runtime;
  const attachment = Symbol("raw terminal");
  terminals.add(attachment);
  return (): void => {
    terminals.delete(attachment);
  };
}

export function resizeSeat(
  core: SeatCore,
  target: { readonly seat: SeatName; readonly size: GridSize },
): Result<void, SeatGone> {
  return withLiveProcess(core, target.seat, (seatProcess) => {
    seatProcess.resize(target.size);
    core.deps.screens.resize(target.seat, target.size);
  });
}

export function signalSeat(
  core: SeatCore,
  target: { readonly seat: SeatName; readonly signal: SeatSignal },
): Result<void, SeatGone> {
  return withLiveProcess(core, target.seat, (seatProcess) => {
    seatProcess.signal(target.signal);
  });
}

/**
 * Sends `signal` to the leader of a live seat, by the life recorded when it became the seat's and never by its pid
 * alone, as `kill -SIGNAL <pid>` would reach it and no further: its children are not signalled. What became of the
 * signal is the host's answer (`Delivery`): `unknown` where the leader's life cannot be confirmed, and nothing is sent
 * then. A seat that is not running, or is being killed, is gone.
 */
export function signalSeatLeader(
  core: SeatCore,
  target: { readonly seat: SeatName; readonly signal: string },
): Result<Delivery, SeatGone> {
  const record = core.deps.registry.get(target.seat);
  const runtime = core.runtimes.get(target.seat);
  if (record?.state.kind !== "live" || runtime === undefined) {
    return seatGone(target.seat);
  }
  return ok(signalLeaderLife({ core, runtime }, { pid: record.state.pid, signal: target.signal }));
}

/**
 * Removes the row a seat whose process has exited still keeps in `list`: a natural exit's tombstone, or the dead pane
 * of a seat that remained on exit. Its owner said, by undeclaring it, that the seat is gone (docs/agent-integration.md section
 * 3.2). A seat still running, or still settling its exit, is left as it is. Says whether a row was removed.
 */
export function forgetExitedSeat(core: SeatCore, seat: SeatName): boolean {
  const record = core.deps.registry.get(seat);
  const runtime = core.runtimes.get(seat);
  if (record?.state.kind !== "settled" || runtime === undefined) {
    return false;
  }
  dispatch({ core, seat, runtime }, { kind: "reaped" });
  return true;
}

/**
 * Stop this live episode through a host-owned scope or its own process. A scope implemented by scanning PIDs, a PID-only
 * process, and a lost holder acknowledgement of a process whose life the host cannot name cannot confirm delivery. None
 * falls back to a seat name.
 * A scope's acknowledgement says the scope stopped and nothing of its leader's exit, so it answers none. A process
 * handle answers the exit it reported, when it did.
 */
export async function killEpisode(core: SeatCore, episode: EpisodeId): Promise<EpisodeStop> {
  const record = core.deps.registry.live().find((candidate) => candidate.episode === episode);
  if (record === undefined) {
    return NOT_STOPPED;
  }
  const { state } = record;
  if (state.kind !== "live" || isLedByDaemon(core, record)) {
    return NOT_STOPPED;
  }
  const runtime = core.runtimes.get(record.seat);
  if (runtime === undefined) {
    return NOT_STOPPED;
  }
  const generation = { core, seat: record.seat, runtime };
  if (state.scope !== undefined) {
    if (core.deps.scopes.capabilities.canLeave) {
      return NOT_STOPPED;
    }
    return { isStopped: (await stopGeneration(generation)) === "stopped", exit: undefined };
  }
  if (runtime.process === undefined) {
    return NOT_STOPPED;
  }
  return await stopBoundProcess(generation, runtime.process);
}

/**
 * Resolves once the kill is issued and its first stop has answered. With an
 * `episodeLabel`, the seat is killed only if its current generation was spawned under exactly that label. A seat led by
 * this daemon itself is refused, with nothing of it stopped. Without a label the name is meant, so a launch waiting to
 * follow the seat under it ends too.
 */
export async function killSeat(
  core: SeatCore,
  target: { readonly seat: SeatName; readonly episodeLabel: string | undefined },
): Promise<Result<void, SeatGone | SeatRunsDaemon>> {
  const { seat, episodeLabel } = target;
  const record = core.deps.registry.get(seat);
  const runtime = core.runtimes.get(seat);
  if (record === undefined || runtime === undefined) {
    return seatGone(seat);
  }
  // The record is the seat's current generation, so its label is the one this generation was
  // spawned under. This answers before the early returns below, which would say ok to a seat
  // that is not the one the caller named, and runs with no await before the kill is issued.
  if (episodeLabel !== undefined && record.episodeLabel !== episodeLabel) {
    return seatGone(seat);
  }
  if (episodeLabel === undefined) {
    stopLaunches(core, seat);
  }
  if (record.state.kind === "killing") {
    return ok();
  }
  // Its program has ended and its scope is being stopped already. The kill is noted, so that the seat leaves no row
  // behind, and whatever its caller starts under it since is ended.
  if (record.state.kind === "exitedAwaitingScope") {
    dispatch({ core, seat, runtime }, { kind: "killRequested" });
    return ok();
  }
  // A seat that remained on exit is still there to kill, as tmux's kill-session ends a dead pane: it is reaped,
  // which closes the screen it kept.
  if (record.state.kind === "settled" && runtime.isRetainedOnExit) {
    dispatch({ core, seat, runtime }, { kind: "reaped" });
    return ok();
  }
  if (record.state.kind !== "live") {
    return seatGone(seat);
  }
  if (isLedByDaemon(core, record)) {
    return seatRunsDaemon(seat);
  }
  await stopGeneration({ core, seat, runtime });
  return ok();
}

export type { EpisodeStop };
export { EXIT_EVIDENCE_WAIT_MS };
