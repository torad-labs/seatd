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
    waitsFor: "unknown",
  };
}

/** A daemon that keeps its socket open and never answers this read. */
const SILENCE = "silence";

type Answer = Result<DeliveryStatusResult, ClientFailure> | typeof SILENCE;

interface Scenario {
  elapsed(): number;
  readonly edges: WaitEdges;
}

/**
 * A clock that only moves when the wait sleeps or a read's timer runs out, and a row that answers from a
 * script: what the daemon would say at each read, the last one repeating. A read's timer runs out only
 * after every answer already given has been taken, so it ends a read that never answers and no other.
 */
function scenario(answers: readonly Answer[]): Scenario {
  let elapsed = 0;
  let reads = 0;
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
    elapsed: () => elapsed,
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
        elapsed += milliseconds;
        return Promise.resolve();
      },
      startTimer,
    },
  };
}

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

test("every terminal verdict settles at its first appearance, including the initial read", async () => {
  const progress = ["queued", "actuating", "actuated", "unknown"] as const;
  for (const state of ["confirmed", "unverifiable", "failed"] as const) {
    for (let polls = 0; polls <= progress.length; polls += 1) {
      const pending = progress.slice(0, polls).map((step) => ok(rowIn(step)));
      const row = rowIn(state);
      const run = scenario([...pending, ok(row), SILENCE]);
      expect(await waitForVerdict({ edges: run.edges })).toEqual({ kind: "settled", row });
      expect(run.elapsed()).toBe(polls * WAIT_POLL_MS);
    }
  }
});

describe("waiting on a state this build does not know", () => {
  test("a row that stays in it is unsettled at the 210 s deadline, as a row still moving is, and keeps the state as unknown", async () => {
    const run = scenario([ok(rowIn("unknown"))]);
    const waited = await waitForVerdict({ edges: run.edges });
    expect(waited).toMatchObject({ kind: "unsettled", last: { state: "unknown" } });
    expect(run.elapsed()).toBe(WAIT_DEADLINE_MS);
  });
});

test("losing the connection preserves the latest answer if any, and the exact failure either way", async () => {
  const failure: ClientFailure = { kind: "closed", reason: "the daemon went away" };
  const immediate = scenario([err(failure)]);
  const later = scenario([ok(rowIn("queued")), ok(rowIn("actuated")), err(failure)]);
  expect(await waitForVerdict({ edges: immediate.edges })).toEqual({ kind: "unreadable", failure });
  expect(await waitForVerdict({ edges: later.edges })).toEqual({
    kind: "unsettled",
    last: rowIn("actuated"),
    lostRead: failure,
  });
  expect(immediate.elapsed()).toBe(0);
  expect(later.elapsed()).toBe(2 * WAIT_POLL_MS);
});

test("the last poll can confirm even the longest delivery, but cannot hold the wait open indefinitely", async () => {
  const latestConfirmation = MODAL_HOLD_MS + PUMP_CYCLE_MS + CONFIRM_WINDOW_MS - 1;
  // Even a transcript written just before the daemon stops checking must be observed.
  const moves = Math.ceil(latestConfirmation / WAIT_POLL_MS);
  const longest = scenario([
    ...Array.from({ length: moves }, () => ok(rowIn("actuated"))),
    ok(rowIn("confirmed")),
  ]);
  const { read, now, sleep } = longest.edges;
  expect(await waitForVerdict({ edges: { read, now, sleep } })).toEqual({
    kind: "settled",
    row: rowIn("confirmed"),
  });
  expect(longest.elapsed()).toBe(moves * WAIT_POLL_MS);
  const polls = Math.ceil(WAIT_DEADLINE_MS / WAIT_POLL_MS);
  const moving = Array.from({ length: polls }, () => ok(rowIn("actuated")));
  const answered = scenario([...moving, ok(rowIn("confirmed"))]);
  const silent = scenario([...moving, SILENCE]);
  expect(await waitForVerdict({ edges: answered.edges })).toEqual({
    kind: "settled",
    row: rowIn("confirmed"),
  });
  expect(answered.elapsed()).toBe(WAIT_DEADLINE_MS);
  expect(await waitForVerdict({ edges: silent.edges })).toEqual({
    kind: "unsettled",
    last: rowIn("actuated"),
  });
  expect(silent.elapsed()).toBe(WAIT_DEADLINE_MS + WAIT_POLL_MS);
});

test("a silent socket times out at the same deadline before or after the first answer", async () => {
  const later = scenario([ok(rowIn("queued")), ok(rowIn("actuated")), SILENCE]);
  expect(await waitForVerdict({ edges: later.edges })).toEqual({
    kind: "unsettled",
    last: rowIn("actuated"),
  });
  expect(later.elapsed()).toBe(WAIT_DEADLINE_MS);
  const immediate = scenario([SILENCE]);
  expect(await waitForVerdict({ edges: immediate.edges })).toEqual({
    kind: "unreadable",
    failure: {
      kind: "transport",
      reason: `seatd did not answer the delivery status read within ${WAIT_DEADLINE_MS / MILLISECONDS_PER_SECOND} s`,
    },
  });
  expect(immediate.elapsed()).toBe(WAIT_DEADLINE_MS);
});
