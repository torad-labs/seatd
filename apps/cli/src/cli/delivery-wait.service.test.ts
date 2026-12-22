import { describe, expect, test } from "bun:test";
import type { ClientFailure } from "@seatd/client/client-failure";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { DeliveryState, DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import {
  WAIT_DEADLINE_MS,
  WAIT_POLL_MS,
  type WaitEdges,
  type WaitTimer,
  waitForVerdict,
} from "./delivery-wait.service.ts";

const MILLISECONDS_PER_SECOND = 1000;

/** What the daemon takes in the longest path a message can take, in the scenarios below. */
const MODAL_HOLD_MS = 20_000;
const PUMP_CYCLE_MS = 1000;
const CONFIRM_WINDOW_MS = 180_000;

/** The reads a scenario answers before its daemon goes silent: queued, actuated, then nothing. */
const READS_UNTIL_SILENCE = 3;

function rowIn(state: DeliveryState): DeliveryStatusResult {
  return {
    messageId: "m1",
    sender: "host",
    recipient: "b",
    text: "host: hi",
    normalizedHash: "abc",
    idempotencyKey: undefined,
    state,
    attempts: 1,
    failureReason: undefined,
    baselineBytes: undefined,
    priorMatches: 0,
    enqueuedAt: 0,
    updatedAt: 0,
    lastCheck: undefined,
    route: "terminal",
    failureKind: "unknown",
  };
}

/** A daemon that keeps its socket open and never answers this read. */
const SILENCE = "silence";

type Answer = Result<DeliveryStatusResult, ClientFailure> | typeof SILENCE;

interface Scenario {
  readonly sleeps: number[];
  elapsed(): number;
  reads(): number;
  readonly edges: WaitEdges;
}

/** The state a read finds the row in once `elapsedMs` have passed: confirmed from `confirmedAtMs` on. */
function stateAt(input: {
  readonly elapsedMs: number;
  readonly confirmedAtMs: number;
}): Extract<DeliveryState, "actuated" | "confirmed"> {
  if (input.elapsedMs >= input.confirmedAtMs) {
    return "confirmed";
  }
  return "actuated";
}

/**
 * A clock that only moves when the wait sleeps or a read's timer runs out, and a row that answers from a
 * script: what the daemon would say at each read, the last one repeating. A read's timer runs out only
 * after every answer already given has been taken, so it ends a read that never answers and no other.
 */
function scenario(answers: readonly Answer[]): Scenario {
  let elapsed = 0;
  let reads = 0;
  const sleeps: number[] = [];
  const startTimer = (milliseconds: number): WaitTimer => {
    let pending: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      pending = setTimeout(() => {
        elapsed += milliseconds;
        resolve();
      }, 0);
    });
    return { expired, stop: () => clearTimeout(pending) };
  };
  return {
    sleeps,
    elapsed: () => elapsed,
    reads: () => reads,
    edges: {
      read: (): Promise<Result<DeliveryStatusResult, ClientFailure>> => {
        const answer = answers[Math.min(reads, answers.length - 1)];
        reads += 1;
        if (answer === undefined) {
          throw new Error("the scenario has no answers");
        }
        if (answer === SILENCE) {
          return new Promise(() => undefined);
        }
        return Promise.resolve(answer);
      },
      now: (): number => elapsed,
      sleep: (milliseconds: number): Promise<void> => {
        sleeps.push(milliseconds);
        elapsed += milliseconds;
        return Promise.resolve();
      },
      startTimer,
    },
  };
}

describe("waiting for a delivery verdict", () => {
  test("a committed transition that beats the subscription is returned without sleeping", async () => {
    const run = scenario([ok(rowIn("queued"))]);
    const waited = await waitForVerdict({
      edges: {
        ...run.edges,
        change: (afterState: string) => {
          expect(afterState).toBe("queued");
          return Promise.resolve(ok(rowIn("confirmed")));
        },
      },
    });
    expect(waited).toMatchObject({ kind: "settled", row: { state: "confirmed" } });
    expect(run.edges.now()).toBe(0);
  });

  test("a row already terminal settles at once, without sleeping", async () => {
    const run = scenario([ok(rowIn("confirmed"))]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "settled", row: { state: "confirmed" } });
    expect(run.sleeps).toEqual([]);
  });

  test("it polls while the row moves, and settles on the first terminal state", async () => {
    const run = scenario([
      ok(rowIn("queued")),
      ok(rowIn("actuating")),
      ok(rowIn("actuated")),
      ok(rowIn("unverifiable")),
    ]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "settled", row: { state: "unverifiable" } });
    expect(run.sleeps).toEqual([WAIT_POLL_MS, WAIT_POLL_MS, WAIT_POLL_MS]);
  });

  test("a row that never settles is unsettled once the 210 s deadline passes", async () => {
    const run = scenario([ok(rowIn("actuated"))]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "unsettled", last: { state: "actuated" } });
    expect(run.elapsed()).toBe(WAIT_DEADLINE_MS);
  });

  test("the deadline outlasts the daemon's longest path: a 20 s modal hold, a 180 s confirm window and the pump", async () => {
    // A modal clears at 20 s and the message is pasted on the next pump cycle; a transcript match landing
    // just before the daemon's 180 s window closes still reaches the wait as confirmed.
    const pastedAtMs = MODAL_HOLD_MS + PUMP_CYCLE_MS;
    const confirmedAtMs = pastedAtMs + CONFIRM_WINDOW_MS - 1;
    let elapsed = 0;
    const waited = await waitForVerdict({
      edges: {
        read: (): Promise<Result<DeliveryStatusResult, ClientFailure>> =>
          Promise.resolve(ok(rowIn(stateAt({ elapsedMs: elapsed, confirmedAtMs })))),
        now: (): number => elapsed,
        sleep: (milliseconds: number): Promise<void> => {
          elapsed += milliseconds;
          return Promise.resolve();
        },
      },
    });
    expect(waited).toMatchObject({ kind: "settled", row: { state: "confirmed" } });
  });
});

describe("waiting on a state this build does not know", () => {
  test("it is not a final state: the wait reads again, and settles on the first final one after it", async () => {
    const run = scenario([
      ok(rowIn("queued")),
      ok(rowIn("unknown")),
      ok(rowIn("unknown")),
      ok(rowIn("confirmed")),
    ]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "settled", row: { state: "confirmed" } });
    expect(run.sleeps).toEqual([WAIT_POLL_MS, WAIT_POLL_MS, WAIT_POLL_MS]);
  });

  test("a row that stays in it is unsettled at the 210 s deadline, as a row still moving is, and keeps the state as unknown", async () => {
    const run = scenario([ok(rowIn("unknown"))]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "unsettled", last: { state: "unknown" } });
    expect(run.elapsed()).toBe(WAIT_DEADLINE_MS);
  });
});

describe("waiting for a delivery verdict that comes late or fails", () => {
  test("a row that settles during the last sleep is read once more and reported settled", async () => {
    // Settled only on the read after the full deadline's worth of sleeping.
    const reads = Math.ceil(WAIT_DEADLINE_MS / WAIT_POLL_MS);
    const answers = [...Array.from({ length: reads }, () => ok(rowIn("actuated"))), ok(rowIn("confirmed"))];
    const run = scenario(answers);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "settled", row: { state: "confirmed" } });
  });

  test("a read that fails after an earlier one was answered ends the wait unsettled, with the last row", async () => {
    const failure: ClientFailure = { kind: "closed", reason: "the daemon went away" };
    const run = scenario([ok(rowIn("queued")), ok(rowIn("actuated")), err(failure)]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toEqual({ kind: "unsettled", last: rowIn("actuated"), lostRead: failure });
  });

  test("a first read that fails ends the wait with the failure, since there is no row to show", async () => {
    const failure: ClientFailure = { kind: "closed", reason: "the daemon went away" };
    const run = scenario([err(failure)]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toEqual({ kind: "unreadable", failure });
  });
});

describe("a daemon that stops answering with its socket still open", () => {
  test("the wait ends at the 210 s deadline with the last row it read", async () => {
    const run = scenario([ok(rowIn("queued")), ok(rowIn("actuated")), SILENCE]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "unsettled", last: { state: "actuated" } });
    expect(run.elapsed()).toBe(WAIT_DEADLINE_MS);
    expect(run.reads()).toBe(READS_UNTIL_SILENCE);
  });

  test("one that never answered a read ends at the deadline as unreachable, since there is no row to show", async () => {
    const run = scenario([SILENCE]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toEqual({
      kind: "unreadable",
      failure: {
        kind: "transport",
        reason: `seatd did not answer the delivery status read within ${WAIT_DEADLINE_MS / MILLISECONDS_PER_SECOND} s`,
      },
    });
    expect(run.elapsed()).toBe(WAIT_DEADLINE_MS);
  });

  test("the read at the deadline gets one poll's time to answer, and no more", async () => {
    const readsBeforeDeadline = WAIT_DEADLINE_MS / WAIT_POLL_MS;
    const run = scenario([
      ...Array.from({ length: readsBeforeDeadline }, () => ok(rowIn("actuated"))),
      SILENCE,
    ]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "unsettled", last: { state: "actuated" } });
    expect(run.elapsed()).toBe(WAIT_DEADLINE_MS + WAIT_POLL_MS);
  });
});
