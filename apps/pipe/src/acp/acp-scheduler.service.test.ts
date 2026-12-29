import { expect, test } from "bun:test";
import {
  admitToQueue,
  createQueue,
  removeFromQueue,
  removeQueuedWhere,
  reorderQueue,
  reviseQueued,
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
  expect(removeQueuedWhere(state, (action) => action.kind === "control")).toEqual([x, y]);
  expect(state.queuedActions).toEqual([a, b, c]);
  expect(removeQueuedWhere(state, (action) => action === b)).toEqual([b]);
  expect(state.queuedActions).toEqual([a, c]);
});

test("a reorder gives the waiting actions their new order", () => {
  const [a, b, c] = [message("a"), message("b"), message("c")];
  const state = queueOf(a, b, c);
  reorderQueue(state, [c, a, b]);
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
  expect(removeFromQueue(state, last)).toBe(true);
  expect(removeFromQueue(state, { ...first })).toBe(false);
  expect(removeFromQueue(state, first)).toBe(true);
  expect(removeFromQueue(state, first)).toBe(false);
  admitToQueue(state, first, { at: 0 });
  expect(state.queuedActions).toEqual([first, revised]);
  expect(removeFromQueue(state, first)).toBe(true);
  expect(removeFromQueue(state, a)).toBe(false);
  expect(removeFromQueue(state, revised)).toBe(true);
  expect(removeFromQueue(state, revised)).toBe(false);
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

  expect(removeQueuedWhere(state, (action) => action === wake)).toEqual([wake]);
  expect(state.queuedActions).toHaveLength(DEEPER_THAN_ANY_ARGUMENT_LIST);
  expect(state.queuedActions[0]).toBe(filler);
});
