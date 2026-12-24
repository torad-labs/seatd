import { expect, test } from "bun:test";
import {
  admitToQueue,
  createQueue,
  putBackInQueue,
  reorderQueue,
  reviseQueued,
  takeFromQueue,
  takeQueuedWhere,
  withdrawFromQueue,
  withdrawQueuedWhere,
} from "./acp-scheduler.service.ts";
import type { QueuedAction } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/* What each operation on the translator's queue does to what waits, and what it refuses. */

function message(uuid: string): QueuedUserAction {
  return { kind: "user", uuid, isQueued: false, line: { type: "user", uuid } };
}

function control(requestId: string): QueuedAction {
  return { kind: "control", requestId, request: { subtype: "set_model" } };
}

function queueOf(...actions: QueuedAction[]): { readonly queuedActions: readonly QueuedAction[] } {
  const state = { queuedActions: createQueue() };
  for (const action of actions) {
    admitToQueue(state, action);
  }
  return state;
}

test("controls admitted between messages leave in order without disturbing the messages", () => {
  const [a, b, c] = [message("a"), message("b"), message("c")];
  const [x, y] = [control("mode"), control("y")];
  const state = queueOf(a, b);
  admitToQueue(state, x, { at: 1 });
  admitToQueue(state, c);
  expect(state.queuedActions).toEqual([a, x, b, c]);

  admitToQueue(state, y, { at: 3 });
  expect(takeQueuedWhere(state, (action) => action.kind === "control")).toEqual([x, y]);
  expect(state.queuedActions).toEqual([a, b, c]);
  expect(withdrawQueuedWhere(state, (action) => action === b)).toEqual([b]);
  expect(state.queuedActions).toEqual([a, c]);
});

test("a reorder leaves the queue untouched unless it is a permutation of the exact waiting actions", () => {
  const [a, b, c] = [message("a"), message("b"), message("c")];
  const state = queueOf(a, b, c);
  const hole = new Array<QueuedAction>(state.queuedActions.length);
  hole.splice(0, hole.length - 1, b, c);
  for (const [reason, order] of [
    ["dropped", [b, c]],
    ["stranger", [b, c, message("x")]],
    ["duplicate", [a, b, a]],
    ["copy", [{ ...a }, b, c]],
    ["hole", hole],
  ] as const) {
    expect(reorderQueue(state, order), reason).toBe(false);
    expect(state.queuedActions, reason).toEqual([a, b, c]);
    expect(state.queuedActions[0], reason).toBe(a);
  }

  expect(reorderQueue(state, [c, a, b])).toBe(true);
  expect(state.queuedActions).toEqual([c, a, b]);
});

test("a revision transfers the waiting identity, even across a take and put-back", () => {
  const a = message("a");
  const first = message("first");
  const last = message("last");
  const state = queueOf(first, a, last);
  const revised: QueuedUserAction = { ...a, isQueued: true };

  expect(reviseQueued(state, a, revised)).toBe(true);
  expect(state.queuedActions[1]).toBe(revised);
  expect(reviseQueued(state, a, { ...a, isReplayed: true })).toBe(false);
  expect(state.queuedActions[1]).toBe(revised);
  expect(takeFromQueue(state, last)).toBe(true);
  expect(withdrawFromQueue(state, { ...first })).toBe(false);
  expect(takeFromQueue(state, first)).toBe(true);
  expect(takeFromQueue(state, first)).toBe(false);
  putBackInQueue(state, first, { at: 0 });
  expect(state.queuedActions).toEqual([first, revised]);
  expect(takeFromQueue(state, first)).toBe(true);
  expect(withdrawFromQueue(state, a)).toBe(false);
  expect(withdrawFromQueue(state, revised)).toBe(true);
  expect(withdrawFromQueue(state, revised)).toBe(false);
  expect(state.queuedActions).toHaveLength(0);
});

test("a queue not made here is refused rather than written", () => {
  expect(() => admitToQueue({ queuedActions: [] }, message("a"))).toThrow("createQueue");
});

/** Deeper than any engine takes as arguments to one call: a stopped schedule's wake behind a deep backlog. */
const DEEPER_THAN_ANY_ARGUMENT_LIST = 1_048_576;

test("a withdrawal from a queue deeper than any argument list takes out only what it names", () => {
  const wake = message("wake");
  const filler = control("filler");
  const state = queueOf(wake);
  for (let count = 0; count < DEEPER_THAN_ANY_ARGUMENT_LIST; count += 1) {
    admitToQueue(state, filler);
  }

  expect(withdrawQueuedWhere(state, (action) => action === wake)).toEqual([wake]);
  expect(state.queuedActions).toHaveLength(DEEPER_THAN_ANY_ARGUMENT_LIST);
  expect(state.queuedActions[0]).toBe(filler);
});
