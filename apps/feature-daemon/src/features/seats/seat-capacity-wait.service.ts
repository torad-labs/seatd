import type { TimerId } from "#kernel/clock.port.ts";
import { prepareCapacity } from "./seat-admission.service.ts";
import {
  capacityCount,
  isAdmissibleNow,
  readingOf,
  releaseCapacityWaiters,
} from "./seat-capacity.service.ts";
import type { CapacityWaiter, CapacityWaitOutcome, CapacityWaitRequest } from "./seat-capacity-wait.types.ts";
import type { SeatCore } from "./seat-core.service.ts";

/*
 * A caller held until a spawn would be admitted (`waitCapacity`). Seats' transitions and survivor scans release it
 * (`seat-capacity.service.ts`); this holds it, lets it go at its deadline or when its connection closes, and asks the
 * host what a refused spawn would ask: when a change frees a slot the last scan may still count, and on a period while
 * any caller waits, since a survivor scope that ends or a leader that leaves its scope announces itself to no one.
 */

/** How often the held callers' slots are asked of the host again while any caller waits. */
const CAPACITY_RECHECK_MS = 5000;

const DROPPED: CapacityWaitOutcome = { kind: "dropped" };

function isLost(request: CapacityWaitRequest): boolean {
  return request.connectionLost?.aborted === true;
}

/** Stops the period once no caller waits, so the daemon keeps nothing for callers that are gone. */
function stopRecheckWhenIdle(core: SeatCore): void {
  if (core.capacityWaiters.size > 0 || core.capacityRecheck === undefined) {
    return;
  }
  core.deps.clock.clearTimer(core.capacityRecheck);
  core.capacityRecheck = undefined;
}

async function askHost(core: SeatCore): Promise<void> {
  core.isAskingForCapacity = true;
  try {
    await prepareCapacity(core);
    releaseCapacityWaiters(core);
  } finally {
    core.isAskingForCapacity = false;
  }
}

/** Asks the host for the held callers now, unless their question is already out, no one waits, or seatd drains. */
function askHostNow(core: SeatCore): void {
  if (core.isAskingForCapacity || core.capacityWaiters.size === 0 || core.isDraining) {
    return;
  }
  askHost(core).catch((error: unknown) => {
    core.deps.logger.error("asking the host for a seat slot failed; the next period asks again", {
      error: String(error),
    });
  });
}

function armRecheck(core: SeatCore): void {
  if (core.capacityRecheck !== undefined || core.capacityWaiters.size === 0) {
    return;
  }
  core.capacityRecheck = core.deps.clock.setTimer(CAPACITY_RECHECK_MS, (): void => {
    core.capacityRecheck = undefined;
    askHostNow(core);
    armRecheck(core);
  });
}

/** What a waiter is told when its deadline comes first: the count then, and the other callers still waiting. */
function fullNow(core: SeatCore): CapacityWaitOutcome {
  const reading = readingOf(capacityCount(core), core.capacityWaiters.size - 1);
  return { kind: "full", reading, hasWaited: true };
}

/** Holds the caller until it is released, its deadline comes, or its connection closes, whichever is first. */
function hold(core: SeatCore, request: CapacityWaitRequest): Promise<CapacityWaitOutcome> {
  const answered = Promise.withResolvers<CapacityWaitOutcome>();
  let deadline: TimerId | undefined;
  const onLost = (): void => {
    waiter.answer(DROPPED);
  };
  const waiter: CapacityWaiter = {
    askAgain: (): void => {
      askHostNow(core);
    },
    answer: (outcome: CapacityWaitOutcome): void => {
      if (!core.capacityWaiters.delete(waiter)) {
        return;
      }
      if (deadline !== undefined) {
        core.deps.clock.clearTimer(deadline);
      }
      request.connectionLost?.removeEventListener("abort", onLost);
      stopRecheckWhenIdle(core);
      answered.resolve(outcome);
    },
  };
  core.capacityWaiters.add(waiter);
  deadline = core.deps.clock.setTimer(request.timeoutMs, (): void => {
    waiter.answer(fullNow(core));
  });
  request.connectionLost?.addEventListener("abort", onLost, { once: true });
  armRecheck(core);
  return answered.promise;
}

/**
 * Answers at once when a spawn would be admitted now, by the admission test itself, after asking the host what a
 * spawn asks first. Otherwise holds the caller: the test and the holding run in one turn with nothing awaited between
 * them, so a slot that opens after the test is one the release then sees. A deadline of 0 only looks.
 */
export async function waitCapacity(
  core: SeatCore,
  request: CapacityWaitRequest,
): Promise<CapacityWaitOutcome> {
  if (isLost(request)) {
    return DROPPED;
  }
  await prepareCapacity(core);
  if (isLost(request)) {
    return DROPPED;
  }
  const count = capacityCount(core);
  if (isAdmissibleNow(core, count)) {
    return { kind: "available", reading: readingOf(count, core.capacityWaiters.size), hasWaited: false };
  }
  if (request.timeoutMs === 0) {
    return { kind: "full", reading: readingOf(count, core.capacityWaiters.size), hasWaited: false };
  }
  return hold(core, request);
}
