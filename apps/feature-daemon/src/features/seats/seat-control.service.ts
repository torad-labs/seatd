import type { EpisodeId } from "#kernel/episode-id.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit, SeatGone, SeatSignal } from "./seat.types.ts";
import type { SeatCore, SeatGeneration, SeatRuntime } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";
import { seatGone } from "./seat-state-view.policy.ts";

/** Bytes for one seat. */
interface SeatBytes {
  readonly seat: SeatName;
  readonly bytes: Uint8Array;
}

/** The runtime of a seat that is live, which holds the process keys can reach. */
function liveRuntime(core: SeatCore, seat: SeatName): SeatRuntime | undefined {
  const record = core.deps.registry.get(seat);
  if (record?.state.kind !== "live") {
    return undefined;
  }
  return core.runtimes.get(seat);
}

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

/**
 * Types keys whose turn has come, into the process they were written for. A seat that ended while they
 * waited, or was replaced by a new process under its name, gets nothing; the keys are counted, never logged.
 */
function typeIfStillLive(core: SeatCore, target: SeatBytes, seatProcess: SeatProcess): void {
  if (liveRuntime(core, target.seat)?.process !== seatProcess) {
    core.deps.logger.info("keys queued behind a submit were dropped: the seat ended first", {
      seat: target.seat,
      bytes: target.bytes.byteLength,
    });
    return;
  }
  seatProcess.write(target.bytes, "caller");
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

async function stopBoundProcess(generation: SeatGeneration, child: SeatProcess): Promise<EpisodeStop> {
  const { runtime } = generation;
  if (child.stopExact === undefined || runtime.exactStop !== undefined) {
    return NOT_STOPPED;
  }
  const delivery = child.stopExact(generation.core.deps.clock).catch((error: unknown) => {
    generation.core.deps.logger.warn("exact Stop was not confirmed", { seat: generation.seat, error });
    return false;
  });
  runtime.exactStop = delivery;
  let delivered: boolean;
  try {
    delivered = await delivery;
    if (delivered === true && liveRuntime(generation.core, generation.seat) === runtime) {
      dispatch(generation, { kind: "killRequested", isAlreadyDelivered: true });
    }
  } finally {
    runtime.exactStop = undefined;
  }
  if (!delivered) {
    return NOT_STOPPED;
  }
  return { isStopped: true, exit: await exitSeenWithin(generation, child) };
}

/** Keys to a live seat, typed in the seat's input turn. */
export function writeToSeat(core: SeatCore, target: SeatBytes): Result<void, SeatGone> {
  const { seat } = target;
  return withLiveProcess(core, seat, (seatProcess) => {
    const landed = core.deps.seatInput.typeInTurn(seat, () => {
      typeIfStillLive(core, target, seatProcess);
    });
    if (landed.kind === "queued") {
      void landed.typed.catch((error: unknown) => {
        core.deps.logger.warn("keys queued behind a submit failed to reach the seat", {
          seat,
          error: String(error),
        });
      });
    }
  });
}

/** Bytes to a live seat at once, outside the input turn. */
export function writeNowToSeat(core: SeatCore, target: SeatBytes): Result<void, SeatGone> {
  return withLiveProcess(core, target.seat, (seatProcess) => {
    seatProcess.write(target.bytes, "caller");
  });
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

/** The screen's answers to the program's own queries: terminal replies, never input. */
export function replyToSeat(core: SeatCore, target: SeatBytes): Result<void, SeatGone> {
  if ((liveRuntime(core, target.seat)?.rawTerminals?.size ?? 0) > 0) {
    return ok();
  }
  return withLiveProcess(core, target.seat, (seatProcess) => {
    seatProcess.write(target.bytes, "terminalReply");
  });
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
 * Removes the row a seat whose process has exited still keeps in `list`: a natural exit's tombstone, or the dead pane
 * of a seat that remained on exit. Its owner said, by undeclaring it, that the seat is gone (19-contracts.md section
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
 * Stop this live episode through a host-owned scope or its process handle. A scope implemented by scanning PIDs,
 * a PID-only process, and a lost holder acknowledgement cannot confirm delivery. None falls back to a seat name.
 * A scope's acknowledgement says the scope stopped and nothing of its leader's exit, so it answers none. A process
 * handle answers the exit it reported, when it did.
 */
export async function killEpisode(core: SeatCore, episode: EpisodeId): Promise<EpisodeStop> {
  const record = core.deps.registry.live().find((candidate) => candidate.episode === episode);
  if (record === undefined) {
    return NOT_STOPPED;
  }
  const { state } = record;
  if (state.kind !== "live") {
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
 * Resolves once the kill is issued and, for a scoped seat, its first scope stop has answered. With an
 * `episodeLabel`, the seat is killed only if its current generation was spawned under exactly that label.
 */
export async function killSeat(
  core: SeatCore,
  target: { readonly seat: SeatName; readonly episodeLabel: string | undefined },
): Promise<Result<void, SeatGone>> {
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
  if (record.state.kind === "killing" || record.state.kind === "exitedAwaitingScope") {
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
  await stopGeneration({ core, seat, runtime });
  return ok();
}

export type { EpisodeStop };
export { EXIT_EVIDENCE_WAIT_MS };
