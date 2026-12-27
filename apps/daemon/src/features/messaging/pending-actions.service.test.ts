import { describe, expect, test } from "bun:test";
import type { InboxActionAnswer } from "@seatd/protocol/inbox";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { digestOf, listenerOf } from "./_turn-queue-world.ts";
import { createPendingActions } from "./pending-actions.service.ts";
import { createTurnInboxRepositoryMemory } from "./turn-inbox.repository.memory.ts";
import type { AnsweringState } from "./turn-queue-state.service.ts";

const SETTLE_TURNS = 20;
const THREE_REJECTED_ACTIONS = 3;

function stateOf(): {
  readonly state: AnsweringState;
  readonly logger: ReturnType<typeof createMemoryLogger>;
} {
  const parsed = parseSeatName("builder-a");
  if (!parsed.ok) {
    throw new Error("test seat name is not canonical");
  }
  const logger = createMemoryLogger();
  let seq = 0;
  const state: AnsweringState = {
    seat: parsed.value,
    clock: createManualClock({ startMs: 1000 }),
    logger,
    inbox: createTurnInboxRepositoryMemory(),
    run: 1000,
    seatFollowers: new Set(),
    newId: (): string => {
      seq += 1;
      return `id-${seq}`;
    },
    sha256: digestOf,
  };
  return { state, logger };
}

async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

describe("pending inbox actions on rejection", () => {
  test("a rejection refuses its own action once, even when another action is still pending at seat end", async () => {
    const { state, logger } = stateOf();
    const actions = createPendingActions(state);
    const follower = listenerOf();
    const waiting = listenerOf();
    const late = Promise.withResolvers<InboxActionAnswer>();
    actions.answerLater({ follower: waiting, asked: { cancel: "other" }, answer: late.promise });

    actions.answerLater({
      follower,
      asked: { cancel: "m1" },
      answer: Promise.reject(new Error("erase failed")),
    });
    actions.answerLater({
      follower,
      asked: { now: "m2" },
      answer: Promise.reject(new Error("interrupt failed")),
    });
    actions.answerLater({
      follower,
      asked: { stop: true },
      answer: Promise.reject(new Error("signal failed")),
    });
    await flushMicrotasks();

    expect(follower.heard).toEqual([
      { cancel: "m1", receipt: "refused", reason: "action-failed", detail: "erase failed" },
      { now: "m2", receipt: "refused", reason: "action-failed", detail: "interrupt failed" },
      { stop: true, receipt: "refused", reason: "action-failed", detail: "signal failed" },
    ]);
    expect(logger.errors()).toHaveLength(THREE_REJECTED_ACTIONS);
    expect(waiting.heard).toEqual([]);
    actions.ended("seat-gone");
    late.reject(new Error("late failure"));
    await flushMicrotasks();

    expect(waiting.heard).toEqual([{ cancel: "other", receipt: "refused", reason: "seat-gone" }]);
    expect(follower.heard).toHaveLength(THREE_REJECTED_ACTIONS);
    expect(logger.errors()).toHaveLength(THREE_REJECTED_ACTIONS + 1);
  });
});
