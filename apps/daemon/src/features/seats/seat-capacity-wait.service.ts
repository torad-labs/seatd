import type { TimerId } from "#kernel/clock.port.ts";
import { settledWithin } from "#kernel/settled-within.ts";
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
 * and on a period while any caller waits, since a survivor scope that ends or a leader that ends unheard announces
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
 * Whether the scan that was in flight as a question began has answered since. A scan that began before the question
 * may have listed a scope that ended after, so a question that read its answer asks once more. Only an answered scan
 * counts, not one merely out: each further question then needs a scan another path started and the host answered, so
 * questions cannot repeat without the host being heard.
 */
function hasAnsweredSince(core: SeatCore, inFlight: Promise<void> | undefined): boolean {
  return inFlight !== undefined && core.survivorScan !== inFlight;
}

/**
 * Asks the host once and releases the held callers by its answer; then asks once more if a change asked meanwhile, or
 * if a scan that another path had in flight as the question began has answered meanwhile (`hasAnsweredSince`). Says
 * whether that scan answered, so a caller who joined this question knows the answer may be older than its arrival.
 */
async function askOnce(core: SeatCore): Promise<boolean> {
  const inFlight = core.survivorScan;
  let isStale = false;
  try {
    await prepareCapacity(core);
    core.capacityAnsweredAtMs = core.deps.clock.monotonicMs();
    releaseCapacityWaiters(core);
    isStale = hasAnsweredSince(core, inFlight);
    if (isStale) {
      core.isCapacityAskDue = true;
    }
  } finally {
    core.capacityAsk = undefined;
    if (core.isCapacityAskDue) {
      core.isCapacityAskDue = false;
      askHostNow(core);
    }
  }
  return isStale;
}

function startAsk(core: SeatCore): Promise<boolean> {
  const asked = askOnce(core);
  core.capacityAsk = asked;
  return asked;
}

/**
 * Asks the host for the held callers now, unless no one waits or seatd drains or quiesced. A question already out
 * may have been asked before the change that calls this, so one more is asked once it is answered.
 */
function askHostNow(core: SeatCore): void {
  if (core.capacityWaiters.size === 0 || core.isDraining || core.quiesced.signal.aborted) {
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

/**
 * An arriving caller's question: the host's last answer while it is fresh, else the question out, else a new one. A
 * caller is not held until it is judged, so a question that waited on a scan another path began before the caller
 * arrived, and that has answered since, is asked once more here, since no held caller's ask would be.
 */
async function askForArrival(core: SeatCore): Promise<void> {
  if (isAnswerFresh(core)) {
    return;
  }
  const isStale = await (core.capacityAsk ?? startAsk(core));
  if (isStale) {
    await (core.capacityAsk ?? startAsk(core));
  }
}

/** Waits for the host's answer until the caller's deadline or the quiesce. The question goes on past both. */
async function awaitAnswer(core: SeatCore, request: CapacityWaitRequest): Promise<void> {
  const quiesced = Promise.withResolvers<void>();
  core.capacityArrivals.add(quiesced.resolve);
  try {
    await settledWithin(Promise.race([askForArrival(core), quiesced.promise]), {
      clock: core.deps.clock,
      ms: request.timeoutMs,
    });
  } finally {
    core.capacityArrivals.delete(quiesced.resolve);
  }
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
  if (core.quiesced.signal.aborted) {
    return QUIESCED;
  }
  return undefined;
}

/**
 * Answers at once when a spawn would be admitted now, by the admission test itself, after asking the host what a
 * spawn asks first. Otherwise holds the caller: the test and the holding run in one turn with nothing awaited between
 * them, so a slot that opens after the test is one the release then sees. The deadline counts from the caller's
 * arrival, so a host slow to answer does not hold it longer: past the deadline it is told the count as last known,
 * and the question goes on for the next caller. A deadline of 0 only looks.
 */
export async function waitCapacity(
  core: SeatCore,
  request: CapacityWaitRequest,
): Promise<CapacityWaitOutcome> {
  const before = endedBeforeTest(core, request);
  if (before !== undefined) {
    return before;
  }
  const { clock } = core.deps;
  const deadlineAt = clock.monotonicMs() + request.timeoutMs;
  await awaitAnswer(core, request);
  const during = endedBeforeTest(core, request);
  if (during !== undefined) {
    return during;
  }
  const count = capacityCount(core);
  if (isAdmissibleNow(core, count)) {
    return { kind: "available", reading: readingOf(count, core.capacityWaiters.size), hasWaited: false };
  }
  const leftMs = deadlineAt - clock.monotonicMs();
  if (leftMs <= 0) {
    const reading = readingOf(count, core.capacityWaiters.size);
    return { kind: "full", reading, hasWaited: request.timeoutMs > 0 };
  }
  return hold(core, { ...request, timeoutMs: leftMs });
}

/**
 * The quiesce: every caller waiting for a slot, held or still asking the host, is answered `quiesced` at once, so none
 * holds the drain to its deadline, and every caller after it is too. A quiesced daemon takes no spawn, so no slot it
 * frees is one a caller could take. A launch waiting for the seat before it, and a call waiting for a pipe seat's
 * launcher, end on the same signal.
 */
export function endWaits(core: SeatCore): void {
  core.quiesced.abort();
  for (const letGo of [...core.capacityArrivals]) {
    letGo();
  }
  for (const waiter of [...core.capacityWaiters]) {
    waiter.answer(QUIESCED);
  }
}
