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
 * (`seat-capacity.service.ts`); this holds it, lets it go at its deadline, when its connection closes or at the
 * quiesce, and asks the host what a refused spawn would ask: when a change frees a slot the last scan may still count,
 * and on a period while any caller waits, since a survivor scope that ends or a leader that leaves its scope announces
 * itself to no one. One question is out at a time, and a caller arriving within a period of the last answer reuses
 * it, so the host is asked as often with two hundred callers as with one.
 */

/** How often the held callers' slots are asked of the host again while any caller waits, and how long an answer serves. */
const CAPACITY_RECHECK_MS = 5000;

const DROPPED: CapacityWaitOutcome = { kind: "dropped" };
const QUIESCED: CapacityWaitOutcome = { kind: "quiesced" };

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

/** Whether the host answered the callers' question within the last period, so a caller arriving now reuses it. */
function isAnswerFresh(core: SeatCore): boolean {
  const answeredAt = core.capacityAnsweredAtMs;
  return answeredAt !== undefined && core.deps.clock.monotonicMs() - answeredAt < CAPACITY_RECHECK_MS;
}

/**
 * Asks the host once and releases the held callers by its answer; then asks once more if a change asked meanwhile, or
 * if a scan was already in flight as the question was asked: that scan began before the question, so it may still list
 * a scope that ended since, and joining it is no answer to what a spawn asked now would learn.
 */
async function askOnce(core: SeatCore): Promise<void> {
  const joinsScanInFlight = core.survivorScan !== undefined;
  try {
    await prepareCapacity(core);
    core.capacityAnsweredAtMs = core.deps.clock.monotonicMs();
    releaseCapacityWaiters(core);
    if (joinsScanInFlight) {
      core.isCapacityAskDue = true;
    }
  } finally {
    core.capacityAsk = undefined;
    if (core.isCapacityAskDue) {
      core.isCapacityAskDue = false;
      askHostNow(core);
    }
  }
}

function startAsk(core: SeatCore): Promise<void> {
  const asked = askOnce(core);
  core.capacityAsk = asked;
  return asked;
}

/**
 * Asks the host for the held callers now, unless no one waits or seatd drains or quiesced. A question already out
 * may have been asked before the change that calls this, so one more is asked once it is answered.
 */
function askHostNow(core: SeatCore): void {
  if (core.capacityWaiters.size === 0 || core.isDraining || core.isCapacityWaitClosed) {
    return;
  }
  if (core.capacityAsk !== undefined) {
    core.isCapacityAskDue = true;
    return;
  }
  startAsk(core).catch((error: unknown) => {
    core.deps.logger.error("asking the host for a seat slot failed; the next period asks again", {
      error: String(error),
    });
  });
}

/** An arriving caller's question: the host's last answer while it is fresh, else the question out, else a new one. */
async function askForArrival(core: SeatCore): Promise<void> {
  if (isAnswerFresh(core)) {
    return;
  }
  await (core.capacityAsk ?? startAsk(core));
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

/** What a waiter is told when its deadline comes first: the admission test then, and the other callers still waiting. */
function answerAtDeadline(core: SeatCore): CapacityWaitOutcome {
  const count = capacityCount(core);
  const reading = readingOf(count, core.capacityWaiters.size - 1);
  if (isAdmissibleNow(core, count)) {
    return { kind: "available", reading, hasWaited: true };
  }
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
    waiter.answer(answerAtDeadline(core));
  });
  request.connectionLost?.addEventListener("abort", onLost, { once: true });
  armRecheck(core);
  return answered.promise;
}

/** Why a caller is let go before it is tested: its connection closed, or the daemon quiesced. */
function endedBeforeTest(core: SeatCore, request: CapacityWaitRequest): CapacityWaitOutcome | undefined {
  if (isLost(request)) {
    return DROPPED;
  }
  if (core.isCapacityWaitClosed) {
    return QUIESCED;
  }
  return undefined;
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
  const before = endedBeforeTest(core, request);
  if (before !== undefined) {
    return before;
  }
  await askForArrival(core);
  const during = endedBeforeTest(core, request);
  if (during !== undefined) {
    return during;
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

/**
 * The quiesce: every held caller is answered `quiesced` at once, so none holds the drain to its deadline, and every
 * caller after it is too. A quiesced daemon takes no spawn, so no slot it frees is one a caller could take.
 */
export function endCapacityWaits(core: SeatCore): void {
  core.isCapacityWaitClosed = true;
  for (const waiter of [...core.capacityWaiters]) {
    waiter.answer(QUIESCED);
  }
}
