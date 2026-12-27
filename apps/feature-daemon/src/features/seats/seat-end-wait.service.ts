import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { reconcileVanished } from "./seat-admission.service.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { seatKeyOf } from "./seat-names.service.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";

/*
 * A launch waits for the seat of its name to end when that seat was stopped or its program ended, so one asked for
 * right after a stop takes its place. It waits as a tracked launch (`seat-launches.service.ts`), so a stop asked for
 * meanwhile finds it.
 */

/**
 * Only a scope that exhausted all stop attempts can time out an individual launch. A leader
 * still exiting keeps its name until it leaves, the caller disconnects or a later Stop cancels the launch.
 */
const STUCK_SCOPE_WAIT_MS = 20_000;

/** How often the seat's leader is asked after, since one that ended with no exit reported announces it to no one. */
const LOOK_AGAIN_MS = 500;

/** A deadline that never comes, for a caller that ended the seat itself and owes it a start however long it takes. */
const UNTIL_IT_ENDS: number = Number.POSITIVE_INFINITY;

/** How long after a survivor scan that failed a launch waiting for the count asks for another. */
const COUNT_AGAIN_MS = 5000;

/** What ends the wait before the seat has. */
interface EndWaitOptions {
  /** A stop asked for after the launch. */
  readonly stopped: AbortSignal;
  /** The caller's connection, for a launch nobody else could use. */
  readonly connectionLost?: AbortSignal | undefined;
  /** Whether a seat whose scope would not stop is waited for too, for a caller that can use no other name. */
  readonly isStuckAwaited?: boolean | undefined;
  /**
   * When to give up on the clock's monotonic time: for a caller that starts several seats within one deadline, or, as
   * `UNTIL_IT_ENDS`, one that ended the seat itself.
   */
  readonly deadline?: number | undefined;
}

/** Whether the seat was told to stop, or its program ended, and nothing has proven yet that all of it is gone. */
function isEnding(core: SeatCore, seat: SeatName, isStuckAwaited: boolean): boolean {
  const kind = core.deps.registry.get(seat)?.state.kind;
  return kind === "killing" || kind === "exitedAwaitingScope" || (isStuckAwaited && kind === "stuck");
}

/** What ends a wait at once: a stop, the quiesce, or the caller's connection closing. */
function overOf(core: SeatCore, { stopped, connectionLost }: EndWaitOptions): AbortSignal {
  return AbortSignal.any(
    [stopped, core.quiesced.signal, connectionLost].filter((signal) => signal !== undefined),
  );
}

/**
 * Waits until the survivors may have been counted: for the scan in flight, however long it takes, or after one that
 * failed until it is time for the next. The seats that run are not known until then, so nothing can be admitted.
 */
async function untilCountedAgain(
  core: SeatCore,
  name: SeatName,
  options: EndWaitOptions,
): Promise<Result<void, SpawnFailure>> {
  const over = overOf(core, options);
  if (!over.aborted) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const wake = (): void => resolve();
    over.addEventListener("abort", wake, { once: true });
    if (core.survivorScan === undefined) {
      const timer = core.deps.clock.setTimer(COUNT_AGAIN_MS, wake);
      await promise;
      core.deps.clock.clearTimer(timer);
    } else {
      await Promise.race([core.survivorScan, promise]);
    }
    over.removeEventListener("abort", wake);
  }
  const interruption = interruptionOf(core, name, options);
  if (interruption !== undefined) {
    return err(interruption);
  }
  return ok();
}

/** Resolves at the next change of any seat, the next look, or once `over` aborts. */
async function untilNextLook(core: SeatCore, over: AbortSignal): Promise<void> {
  const { clock } = core.deps;
  const { promise, resolve } = Promise.withResolvers<void>();
  const wake = (): void => resolve();
  const timer = clock.setTimer(LOOK_AGAIN_MS, wake);
  core.settleWaiters.add(wake);
  over.addEventListener("abort", wake, { once: true });
  await promise;
  clock.clearTimer(timer);
  core.settleWaiters.delete(wake);
  over.removeEventListener("abort", wake);
}

function stoppedFailure(name: SeatName): SpawnFailure {
  return {
    kind: "launchFailed",
    reason: `seat ${name} ${REFUSAL_REASON.stoppedWhileWaiting}, so nothing was started`,
  };
}

/** Why the wait ends though the seat has not. */
function interruptionOf(core: SeatCore, name: SeatName, options: EndWaitOptions): SpawnFailure | undefined {
  if (options.stopped.aborted) {
    return stoppedFailure(name);
  }
  if (core.quiesced.signal.aborted) {
    return { kind: "shuttingDown" };
  }
  if (options.connectionLost?.aborted === true) {
    return {
      kind: "launchFailed",
      reason: `the caller disconnected while seat ${name} waited to start, so nothing was started`,
    };
  }
  return undefined;
}

/** Looks at the seat until it has ended, `deadline` passes, or something ends the wait first. */
async function lookUntilEnded(
  core: SeatCore,
  name: SeatName,
  options: EndWaitOptions & { readonly stuckDeadline: number; readonly over: AbortSignal },
): Promise<Result<void, SpawnFailure>> {
  const interruption = interruptionOf(core, name, options);
  if (interruption !== undefined) {
    return err(interruption);
  }
  const seat = seatKeyOf(core, name);
  reconcileVanished(core, seat);
  if (!isEnding(core, seat, true)) {
    return ok();
  }
  const isStuck = core.deps.registry.get(seat)?.state.kind === "stuck";
  const now = core.deps.clock.monotonicMs();
  if (
    (options.deadline !== undefined && now >= options.deadline) ||
    (isStuck && now >= options.stuckDeadline)
  ) {
    return err({
      kind: "launchFailed",
      reason: `seat ${name} has not ended yet; run it again once \`seatd list\` no longer shows it`,
    });
  }
  await untilNextLook(core, options.over);
  return await lookUntilEnded(core, name, options);
}

/**
 * Waits while the seat of this name is ending. Ok at once when none is, a running one included, whose name is taken.
 * Only a bulk recovery deadline or a stuck scope bounds the wait. A stop, disconnect or quiesce cancels it.
 */
async function untilEnded(
  core: SeatCore,
  name: SeatName,
  options: EndWaitOptions,
): Promise<Result<void, SpawnFailure>> {
  if (options.stopped.aborted) {
    return err(stoppedFailure(name));
  }
  if (!isEnding(core, seatKeyOf(core, name), options.isStuckAwaited === true)) {
    return ok();
  }
  return await lookUntilEnded(core, name, {
    ...options,
    stuckDeadline: options.deadline ?? core.deps.clock.monotonicMs() + STUCK_SCOPE_WAIT_MS,
    over: overOf(core, options),
  });
}

export type { EndWaitOptions };
export { isEnding, UNTIL_IT_ENDS, untilCountedAgain, untilEnded };
