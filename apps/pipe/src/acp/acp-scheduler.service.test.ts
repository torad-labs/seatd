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

function withFirstCopied(members: readonly QueuedAction[]): readonly QueuedAction[] {
  const [first, ...rest] = members;
  if (first === undefined) {
    return members;
  }
  return [{ ...first }, ...rest];
}

function queueOf(...actions: QueuedAction[]): { readonly queuedActions: readonly QueuedAction[] } {
  const state = { queuedActions: createQueue() };
  for (const action of actions) {
    admitToQueue(state, action);
  }
  return state;
}

function namesIn(state: { readonly queuedActions: readonly QueuedAction[] }): string[] {
  return state.queuedActions.map((action): string => {
    if (action.kind === "user") {
      return action.uuid;
    }
    return action.requestId;
  });
}

test("new work joins at its end, or at the place it is given", () => {
  const state = queueOf(message("a"), message("b"));
  admitToQueue(state, control("mode"), { at: 1 });
  admitToQueue(state, message("c"));

  expect(namesIn(state)).toEqual(["a", "mode", "b", "c"]);
});

test("a promotion reorders the same members and nothing else", () => {
  const [a, b, c] = [message("a"), message("b"), message("c")];
  const state = queueOf(a, b, c);

  expect(reorderQueue(state, [c, a, b])).toBe(true);
  expect(namesIn(state)).toEqual(["c", "a", "b"]);
});

test.each<[string, (members: readonly QueuedAction[]) => readonly QueuedAction[]]>([
  ["drops a member", (members: readonly QueuedAction[]): readonly QueuedAction[] => members.slice(1)],
  [
    "admits a stranger",
    (members: readonly QueuedAction[]): readonly QueuedAction[] => [...members.slice(1), message("x")],
  ],
  [
    "repeats a member",
    (members: readonly QueuedAction[]): readonly QueuedAction[] => [
      ...members.slice(0, 2),
      ...members.slice(0, 1),
    ],
  ],
  ["names a copy of a member", withFirstCopied],
  [
    "leaves a hole where a member was",
    (members: readonly QueuedAction[]): readonly QueuedAction[] => {
      // The others in a new order, and one place never written: no member stands there, not even `undefined`.
      const order = new Array<QueuedAction>(members.length);
      order.splice(0, members.length - 1, ...members.slice(1));
      return order;
    },
  ],
])("a reorder that %s is refused and changes nothing", (_name, orderOf) => {
  const state = queueOf(message("a"), message("b"), message("c"));

  expect(reorderQueue(state, orderOf(state.queuedActions))).toBe(false);
  expect(namesIn(state)).toEqual(["a", "b", "c"]);
});

test("a revision replaces the waiting action in its place, and only while it waits", () => {
  const a = message("a");
  const state = queueOf(message("first"), a, message("last"));
  const revised: QueuedUserAction = { ...a, isQueued: true };

  expect(reviseQueued(state, a, revised)).toBe(true);
  expect(state.queuedActions[1]).toBe(revised);
  // The old action no longer waits: a revision of it, by a caller that held it across an await, changes nothing.
  expect(reviseQueued(state, a, { ...a, isReplayed: true })).toBe(false);
  expect(state.queuedActions[1]).toBe(revised);
});

test("an action leaves by identity, once: a copy of it, or the same one again, takes nothing", () => {
  const a = message("a");
  const b = message("b");
  const state = queueOf(a, b);

  expect(withdrawFromQueue(state, { ...a })).toBe(false);
  expect(takeFromQueue(state, a)).toBe(true);
  expect(takeFromQueue(state, a)).toBe(false);
  expect(withdrawFromQueue(state, b)).toBe(true);
  expect(withdrawFromQueue(state, b)).toBe(false);
  expect(state.queuedActions).toHaveLength(0);
});

test("the actions a rule names leave together, in order, and the rest keep theirs", () => {
  const state = queueOf(message("a"), control("x"), message("b"), control("y"));

  const taken = takeQueuedWhere(state, (action) => action.kind === "control");
  const withdrawn = withdrawQueuedWhere(state, (action) => action.kind === "user" && action.uuid === "b");

  expect(taken.map((action) => action.kind === "control" && action.requestId)).toEqual(["x", "y"]);
  expect(withdrawn).toHaveLength(1);
  expect(namesIn(state)).toEqual(["a"]);
});

test("a message taken but not given waits again at its place", () => {
  const a = message("a");
  const state = queueOf(a, message("b"));
  takeFromQueue(state, a);
  putBackInQueue(state, a, { at: 0 });

  expect(namesIn(state)).toEqual(["a", "b"]);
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

test.each<[string, (queue: readonly QueuedAction[]) => unknown]>([
  [
    "Object.assign empties it",
    (queue: readonly QueuedAction[]): unknown => Object.assign(queue, { length: 0 }),
  ],
  [
    "a borrowed push adds to it",
    (queue: readonly QueuedAction[]): unknown => Array.prototype.push.call(queue, message("x")),
  ],
  [
    "an index written through a cast replaces a member",
    (queue: readonly QueuedAction[]): unknown => {
      (queue as QueuedAction[])[0] = message("x");
      return queue;
    },
  ],
  [
    "a borrowed splice drops a member",
    (queue: readonly QueuedAction[]): unknown => Array.prototype.splice.call(queue, 0, 1),
  ],
  [
    "Object.defineProperty replaces a member",
    (queue: readonly QueuedAction[]): unknown => Object.defineProperty(queue, 0, { value: message("x") }),
  ],
])("the queue the session holds refuses a write that does not go through its owner: %s", (_name, write) => {
  const state = queueOf(message("a"), message("b"));

  expect(() => write(state.queuedActions)).toThrow();
  expect(namesIn(state)).toEqual(["a", "b"]);
  admitToQueue(state, message("c"));
  expect(namesIn(state)).toEqual(["a", "b", "c"]);
});
