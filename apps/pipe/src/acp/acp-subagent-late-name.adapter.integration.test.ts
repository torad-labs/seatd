import { expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  cancelsOf,
  endsOf,
  openingAgy,
  resultsOf,
  STOP_NOT_CONFIRMED,
  sessionOver,
  stopLine,
} from "./_acp-stop-connection-scene.ts";
import { POLL_MS, subagentFixture, writeReview } from "./_acp-subagent-watch-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord, SubagentWatchPort } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * A background subagent `agy` answered the spawn of but has not named yet is running, whatever the search for its
 * conversation found. The search giving up ends the search, not the subagent: the row stays, the stops asked in the
 * meantime are answered as not made, and the name `agy` gives it later is followed and can be stopped. Run through the
 * real watcher over a brain, and over an `agy` whose files are not read.
 */

const CALL = "sub-1";
const NAMED = "22222222-2222-4222-8222-222222222222";
const NAMED_STEP = "Named spawn step";
const SEARCH_MS = 120;
const PAST_SEARCH_FACTOR = 4;
/** Long enough that the search has given up and, were it going to, a false end has been drawn. */
const PAST_SEARCH_MS: number = SEARCH_MS * PAST_SEARCH_FACTOR;
const NOT_STOPPED =
  "stop_task: the subagent's conversation is not known, so it was not stopped; ask Gemini to stop it";

function spawn(): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: CALL,
    name: "invoke_subagent",
    title: "Reviewer",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", "Review the changes"],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
}

/** `agy` answers the spawn without naming the conversation the subagent runs in. */
function answered(): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call_update",
    toolCallId: CALL,
    status: "completed",
    content: [],
  });
}

function named(): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call_update",
    toolCallId: CALL,
    status: "in_progress",
    rawOutput: { conversationId: NAMED },
  });
}

function repliesOf(emitted: readonly JsonRecord[], requestId: string): readonly JsonRecord[] {
  return emitted.filter((line) => findControlReply([line], requestId) !== undefined);
}

function progressOf(emitted: readonly JsonRecord[], summary: string): readonly JsonRecord[] {
  return emitted.filter((line) => line.subtype === "task_progress" && line.summary === summary);
}

function portOver(home: string | undefined, mode: "session" | "off"): SubagentWatchPort {
  return createSubagentWatchPort(createTranslatorAgyState(home, mode), {
    pollMs: POLL_MS,
    discoveryTimeoutMs: SEARCH_MS,
  });
}

test("a subagent agy answered but never named is not ended when the search gives up, and the name that comes later is followed and stopped", async () => {
  await using fixture = subagentFixture();
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = openingAgy({ updates: [spawn(), answered()], end: turn.promise });
  const session = sessionOver([agy], portOver(fixture.home, "session"));
  const { emitted } = session.harness;

  session.say("Review it");
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the subagent");
  const row = taskRowId(emitted, CALL);
  await Bun.sleep(PAST_SEARCH_MS);
  expect(endsOf(emitted, row)).toEqual([]);
  session.ask(stopLine("stop-unnamed", row));
  await waitUntil(() => repliesOf(emitted, "stop-unnamed").length > 0, "the stop's answer");
  expect(repliesOf(emitted, "stop-unnamed")).toHaveLength(1);
  expect(findControlReply(emitted, "stop-unnamed")).toMatchObject({
    response: { subtype: "error", error: NOT_STOPPED },
  });
  expect(cancelsOf(agy)).toEqual([]);

  // The name comes after the search has ended: the same row is followed from the start, and can now be stopped.
  await writeReview(fixture.brain, NAMED, NAMED_STEP);
  agy.emit(named());
  await waitUntil(() => progressOf(emitted, NAMED_STEP).length > 0, "the named conversation's progress");
  expect(progressOf(emitted, NAMED_STEP).map((line) => line.task_id)).toEqual([row]);
  session.ask(stopLine("stop-named", row));
  await waitUntil(() => findControlReply(emitted, "stop-named") !== undefined, "the second stop's answer");
  expect(findControlReply(emitted, "stop-named")).toMatchObject({
    response: { subtype: "error", error: STOP_NOT_CONFIRMED },
  });
  expect(cancelsOf(agy)).toEqual([NAMED]);
  expect(endsOf(emitted, row)).not.toContain("completed");

  turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await session.finish();
});

test("with reads off, a subagent agy answered but never named stays running past the search, and a name given after the turn ended can be stopped", async () => {
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = openingAgy({ updates: [spawn(), answered()], end: turn.promise });
  const session = sessionOver([agy], portOver(undefined, "off"));
  const { emitted } = session.harness;

  session.say("Review it");
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the subagent");
  const row = taskRowId(emitted, CALL);
  await Bun.sleep(PAST_SEARCH_MS);
  expect(endsOf(emitted, row)).toEqual([]);
  turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(emitted) === 1, "the turn's end");
  await Bun.sleep(PAST_SEARCH_MS);
  expect(endsOf(emitted, row)).toEqual([]);

  agy.emit(named());
  session.ask(stopLine("stop-named", row));
  await waitUntil(() => findControlReply(emitted, "stop-named") !== undefined, "the stop's answer");
  expect(findControlReply(emitted, "stop-named")).toMatchObject({
    response: { subtype: "error", error: STOP_NOT_CONFIRMED },
  });
  expect(cancelsOf(agy)).toEqual([NAMED]);
  expect(endsOf(emitted, row)).not.toContain("completed");
  await session.finish();
});
