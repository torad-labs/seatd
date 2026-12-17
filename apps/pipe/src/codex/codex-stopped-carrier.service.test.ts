import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import {
  EARLIER_CONVERSATION,
  hasRecordedStop,
  openSession,
  resultsOf,
  type StoppedCodex,
  stopDuringHandoff,
  stoppedCodex,
  stopReasonsOf,
  storesHolding,
  timesGiven,
  userLine,
} from "./_codex-stopped-world.ts";

/*
 * A message the person stopped before Codex was given it reaches Codex exactly once, as the person's own message
 * marked stopped, at the start of the next message's turn, whatever happens in between: the Codex dies while idle or
 * during the handoff before it, the conversation is resumed by a new process, or the model is switched. And a handoff
 * Codex is owed is never lost to one computed later: the conversation another model ran is handed over once, whole.
 * The Claude transcript, the session map and each Codex app-server are fakes at the edge; each test shows what every
 * Codex was given, in order.
 */

const FULL_HANDOFF = "You are continuing an existing conversation that switched from another model.";
const ANOTHER_MODEL = "The user spoke with another model since your last turn.";
const U2_CARRYING_U1 = "message u-1 | [Request interrupted by user] | message u-2";

function handoffOf(codex: StoppedCodex, turn: number): string {
  return codex.given[turn - 1] ?? "";
}

test("Codex dies while idle after a stop: the next Codex is given the stopped message once, in u-2's turn", async () => {
  const stores = storesHolding(EARLIER_CONVERSATION);
  const first = stoppedCodex("a");
  const second = stoppedCodex("b");
  const session = await openSession(stores, [first, second]);
  await stopDuringHandoff(session, first);
  first.endTurn(1);
  await waitUntil(() => hasRecordedStop(stores), "u-1 recorded as stopped");
  first.die();
  await Bun.sleep(1);

  session.stdin.push(userLine("u-2"));
  await waitUntil(() => second.given.length === 1, "u-2 given to the second Codex");
  second.endTurn(1);
  await waitUntil(() => resultsOf(session).length === 2, "u-2 answered");
  session.stdin.end();
  await session.running;

  expect(first.given.length).toBe(1);
  expect(handoffOf(first, 1)).toContain(FULL_HANDOFF);
  expect(second.given).toEqual([U2_CARRYING_U1]);
  expect(timesGiven([first, second], "message u-1")).toBe(1);
  expect(stopReasonsOf(session)).toEqual(["cancelled", "end_turn"]);
});

test("Codex dies during the handoff after a stop: the next Codex gets the whole handoff, then u-1 once", async () => {
  const stores = storesHolding(EARLIER_CONVERSATION);
  const first = stoppedCodex("a");
  const second = stoppedCodex("b");
  const session = await openSession(stores, [first, second]);
  await stopDuringHandoff(session, first);
  first.die();
  await waitUntil(() => hasRecordedStop(stores), "u-1 recorded as stopped");

  session.stdin.push(userLine("u-2"));
  await waitUntil(() => second.given.length === 1, "the handoff given to the second Codex");
  second.endTurn(1);
  await waitUntil(() => second.given.length === 2, "u-2 given to the second Codex");
  second.endTurn(2);
  await waitUntil(() => resultsOf(session).length === 2, "u-2 answered");
  session.stdin.end();
  await session.running;

  expect(handoffOf(second, 1)).toContain(FULL_HANDOFF);
  expect(handoffOf(second, 1)).toContain("Prior prompt");
  expect(handoffOf(second, 1)).toContain("Prior reply");
  expect(handoffOf(second, 1)).not.toContain("message u-1");
  expect(second.given[1]).toBe(U2_CARRYING_U1);
  expect(timesGiven([first, second], "message u-1")).toBe(1);
  expect(stopReasonsOf(session)).toEqual(["cancelled", "end_turn"]);
});

test("a new process resuming the conversation gives the stopped message once, as the person's own", async () => {
  const stores = storesHolding(EARLIER_CONVERSATION);
  const first = stoppedCodex("a");
  const before = await openSession(stores, [first]);
  await stopDuringHandoff(before, first);
  first.endTurn(1);
  await waitUntil(() => hasRecordedStop(stores), "u-1 recorded as stopped");
  before.stdin.end();
  await before.running;

  const resumed = stoppedCodex("b");
  const after = await openSession(stores, [resumed]);
  after.stdin.push(userLine("u-2"));
  await waitUntil(() => resumed.given.length === 1, "u-2 given to the resumed Codex");
  resumed.endTurn(1);
  await waitUntil(() => resultsOf(after).length === 1, "u-2 answered");
  after.stdin.end();
  await after.running;

  expect(resumed.given).toEqual([U2_CARRYING_U1]);
  expect(timesGiven([first, resumed], ANOTHER_MODEL)).toBe(0);
  expect(timesGiven([first, resumed], "message u-1")).toBe(1);
});

test("a model switch after a stop: the next message's turn carries the stopped message once", async () => {
  const stores = storesHolding(EARLIER_CONVERSATION);
  const codex = stoppedCodex("a");
  const session = await openSession(stores, [codex]);
  await stopDuringHandoff(session, codex);
  session.stdin.push(controlLine("switch", { subtype: "set_model", model: "claude-oai--6.3-pro" }));
  codex.endTurn(1);
  await waitUntil(() => findControlReply(session.emitted, "switch") !== undefined, "the switch answered");

  session.stdin.push(userLine("u-2"));
  await waitUntil(() => codex.given.length === 2, "u-2 given to Codex");
  codex.endTurn(2);
  await waitUntil(() => resultsOf(session).length === 2, "u-2 answered");
  session.stdin.end();
  await session.running;

  expect(handoffOf(codex, 1)).toContain(FULL_HANDOFF);
  expect(codex.given[1]).toBe(U2_CARRYING_U1);
  expect(timesGiven([codex], "message u-1")).toBe(1);
  expect(stopReasonsOf(session)).toEqual(["cancelled", "end_turn"]);
});
