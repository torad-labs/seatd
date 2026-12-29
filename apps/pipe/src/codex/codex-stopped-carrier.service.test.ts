import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { EARLIER_CONVERSATION } from "./_codex-send-now-world.ts";
import {
  hasRecordedStop,
  openSession,
  resultsOf,
  type StoppedCodex,
  type Stores,
  stopBeforeStart,
  stoppedCodex,
  stopReasonsOf,
  storesHolding,
  timesGiven,
  userLine,
} from "./_codex-stopped-world.ts";

/*
 * A message the person stopped before Codex was given it reaches Codex exactly once, as the person's own message
 * marked stopped, at the start of the next message's turn, whatever happens in between: the Codex dies while idle or
 * before the next turn, the conversation is resumed by a new process, or the model is switched. And a handoff
 * Codex is owed is never lost to one computed later: the conversation another model ran is handed over once, whole.
 * The Claude transcript, the session map and each Codex app-server are fakes at the edge; each test shows what every
 * Codex was given, in order.
 */

const FULL_HANDOFF = "You are continuing an existing conversation that switched from another model.";
const U2_CARRYING_U1 = "message u-1 | [Request interrupted by user] | message u-2";
const STOPPED_MESSAGE_MARKS: readonly JsonRecord[] = [{}, { isSynthetic: true }];

/** What the session map says each conversation's thread holds. */
function placesOf(stores: Stores): readonly (string | null)[] {
  return [...stores.mappings.values()].map((mapping) => mapping.lastSyncedUuid);
}

function handoffOf(codex: StoppedCodex, turn: number): string {
  return codex.given[turn - 1] ?? "";
}

test("Codex dies while idle after a stop: the next Codex is given the stopped message once, in u-2's turn", async () => {
  // The stopped message as a person's, then as a program's notice, which is recorded as nobody's typing.
  for (const marks of STOPPED_MESSAGE_MARKS) {
    const label = JSON.stringify(marks);
    const stores = storesHolding(EARLIER_CONVERSATION);
    const first = stoppedCodex("a");
    const second = stoppedCodex("b");
    const session = await openSession(stores, [first, second]);
    await stopBeforeStart(session, first, marks);
    await waitUntil(() => hasRecordedStop(stores), "u-1 recorded as stopped");
    first.die();
    await Bun.sleep(1);

    session.stdin.push(userLine("u-2"));
    await waitUntil(() => second.given.length === 1, "u-2 given to the second Codex");
    second.endTurn(1);
    await waitUntil(() => resultsOf(session).length === 2, "u-2 answered");
    session.stdin.end();
    await session.running;

    const recorded = stores.transcript.map((line) => parseJsonRecordLine(line));
    expect(recorded.find((line) => line?.uuid === "u-1")?.isMeta, label).toBe(marks.isSynthetic);
    expect(first.given, label).toHaveLength(0);
    expect(handoffOf(second, 1), label).toContain("Prior prompt");
    expect(handoffOf(second, 1), label).toContain("Prior reply");
    expect(second.given[0], label).toEndWith(U2_CARRYING_U1);
    expect(timesGiven([first, second], "message u-1"), label).toBe(1);
    expect(stopReasonsOf(session), label).toEqual(["cancelled", "end_turn"]);
  }
});

test("a new process gives a stopped message once, and a message Codex had already taken never again", async () => {
  const stores = storesHolding(EARLIER_CONVERSATION);
  const first = stoppedCodex("a");
  const before = await openSession(stores, [first]);
  await stopBeforeStart(before, first);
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

  expect(resumed.given[0]).toContain("Prior prompt");
  expect(resumed.given[0]).toEndWith(U2_CARRYING_U1);
  expect(timesGiven([first, resumed], "message u-1")).toBe(1);

  // A process lost in a turn Codex had taken: the thread holds that message, so the next process gives only the new
  // one, with nothing of the conversation before it.
  const kept = storesHolding(EARLIER_CONVERSATION);
  const lost = stoppedCodex("c");
  const dying = await openSession(kept, [lost]);
  dying.stdin.push(userLine("u-1"));
  await waitUntil(() => placesOf(kept).includes("u-1"), "the thread's place saved at u-1");
  const next = stoppedCodex("d");
  const later = await openSession(kept, [next]);
  later.stdin.push(userLine("u-2"));
  await waitUntil(() => next.given.length === 1, "u-2 given to the next Codex");
  next.endTurn(1);
  lost.endTurn(1);
  await waitUntil(() => resultsOf(later).length + resultsOf(dying).length === 2, "both turns answered");
  later.stdin.end();
  dying.stdin.end();
  await Promise.all([later.running, dying.running]);

  expect(lost.given).toHaveLength(1);
  expect(next.given).toEqual(["message u-2"]);
});

test("a model switch after a stop: the next message's turn carries the stopped message once", async () => {
  const stores = storesHolding(EARLIER_CONVERSATION);
  const codex = stoppedCodex("a");
  const session = await openSession(stores, [codex]);
  await stopBeforeStart(session, codex);
  session.stdin.push(controlLine("switch", { subtype: "set_model", model: "claude-oai--6.3-pro" }));
  await waitUntil(() => findControlReply(session.emitted, "switch") !== undefined, "the switch answered");

  session.stdin.push(userLine("u-2"));
  await waitUntil(() => codex.given.length === 1, "u-2 given to Codex");
  codex.endTurn(1);
  await waitUntil(() => resultsOf(session).length === 2, "u-2 answered");
  session.stdin.end();
  await session.running;

  expect(handoffOf(codex, 1)).toContain(FULL_HANDOFF);
  expect(codex.given[0]).toEndWith(U2_CARRYING_U1);
  expect(timesGiven([codex], "message u-1")).toBe(1);
  expect(stopReasonsOf(session)).toEqual(["cancelled", "end_turn"]);
});
