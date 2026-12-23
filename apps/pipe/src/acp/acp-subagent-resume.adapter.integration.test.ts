import { expect, test } from "bun:test";
import { updateOf } from "./_acp-fake-connection.ts";
import { openingAgy, resultsOf, sessionOver } from "./_acp-stop-connection-scene.ts";
import { POLL_MS, subagentFixture, waitFor, writeReview } from "./_acp-subagent-watch-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * Whether a subagent's transcript may be drawn from a prompt match depends on how the session came to be, which the
 * open decides: a conversation begun here (a new one, as after Desktop clears) has seen every child it has, while one
 * asked for again (Desktop resuming it, or `agy` replaced under it) may hold a child that finished unseen, whose
 * transcript matches the prompt of the next spawn just the same. A resumed conversation draws only from the
 * conversation `agy` names for the spawn.
 */

const REVIEW_PROMPT = "Review the changes";
const STALE = "11111111-1111-4111-8111-111111111111";
const NAMED = "22222222-2222-4222-8222-222222222222";
const STALE_STEP = "Stale sibling step";
const NAMED_STEP = "Named spawn step";
const CALL = "sub-1";
const SETTLE_POLLS = 8;
const MTIME_GAP_MS = 25;

function spawn(): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: CALL,
    name: "invoke_subagent",
    title: "Reviewer",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", REVIEW_PROMPT],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
}

function working(): AgyNews {
  return updateOf({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Working" },
  });
}

function named(conversationId: string): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call_update",
    toolCallId: CALL,
    status: "in_progress",
    rawOutput: { conversationId },
  });
}

function progressOf(emitted: readonly JsonRecord[], summary: string): readonly JsonRecord[] {
  return emitted.filter((line) => line.subtype === "task_progress" && line.summary === summary);
}

function portOver(home: string): ReturnType<typeof createSubagentWatchPort> {
  return createSubagentWatchPort(createTranslatorAgyState(home, "session"), { pollMs: POLL_MS });
}

test("a conversation begun here draws the transcript its spawn's prompt matches, with no name given", async () => {
  await using fixture = subagentFixture();
  await writeReview(fixture.brain, STALE, STALE_STEP);
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = openingAgy({ updates: [spawn()], end: turn.promise });
  const session = sessionOver([agy], portOver(fixture.home));
  const { emitted } = session.harness;

  session.say("Review it");
  await waitUntil(() => progressOf(emitted, STALE_STEP).length > 0, "the matched transcript's progress");
  turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await session.finish();

  expect(progressOf(emitted, STALE_STEP)).toHaveLength(1);
});

test("a conversation Desktop resumes draws nothing from a prompt match, and the progress of the conversation agy names", async () => {
  await using fixture = subagentFixture();
  await writeReview(fixture.brain, STALE, STALE_STEP);
  await Bun.sleep(MTIME_GAP_MS);
  await writeReview(fixture.brain, NAMED, NAMED_STEP);
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = openingAgy({ updates: [spawn()], end: turn.promise });
  const session = sessionOver([agy], portOver(fixture.home), { argv: ["--resume=claude-session-1"] });
  const { emitted } = session.harness;

  session.say("Review it");
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the subagent");
  await Bun.sleep(SETTLE_POLLS * POLL_MS);
  expect(emitted.filter((line) => line.subtype === "task_progress")).toEqual([]);

  agy.emit(named(NAMED));
  await waitUntil(() => progressOf(emitted, NAMED_STEP).length > 0, "the named conversation's progress");
  turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await session.finish();

  expect(progressOf(emitted, NAMED_STEP)).toHaveLength(1);
  expect(progressOf(emitted, STALE_STEP)).toEqual([]);
});

test("an agy replaced under a conversation draws nothing from a prompt match in its new connection, and what the new one names", async () => {
  await using fixture = subagentFixture();
  const oldTurn = Promise.withResolvers<AgentAnswer>();
  const nextTurn = Promise.withResolvers<AgentAnswer>();
  const old = openingAgy({ updates: [working()], end: oldTurn.promise });
  const next = openingAgy({ updates: [spawn()], end: nextTurn.promise });
  const session = sessionOver([old, next], portOver(fixture.home));
  const { emitted } = session.harness;

  session.say("Start");
  await waitUntil(() => old.calls.some((call) => call.method === "prompt"), "the first prompt");
  // The old connection's child finishes while `agy` is being replaced, before anything here scans for it.
  await writeReview(fixture.brain, STALE, STALE_STEP);
  old.closeIncoming();
  oldTurn.resolve({ kind: "ended" });
  await waitUntil(() => resultsOf(emitted) === 1, "the dead turn's end");
  await Bun.sleep(MTIME_GAP_MS);
  await writeReview(fixture.brain, NAMED, NAMED_STEP);

  session.say("Review it");
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the subagent");
  await Bun.sleep(SETTLE_POLLS * POLL_MS);
  expect(emitted.filter((line) => line.subtype === "task_progress")).toEqual([]);

  next.emit(named(NAMED));
  await waitUntil(() => progressOf(emitted, NAMED_STEP).length > 0, "the named conversation's progress");
  nextTurn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitFor(() => resultsOf(emitted) === 2);
  await session.finish();

  expect(progressOf(emitted, NAMED_STEP)).toHaveLength(1);
  expect(progressOf(emitted, STALE_STEP)).toEqual([]);
});

const FRESH = "33333333-3333-4333-8333-333333333333";
const FRESH_STEP = "Fresh spawn step";

test("a conversation Desktop resumes draws no same-prompt transcript, old or written after its spawn, and follows only the name agy gives", async () => {
  await using fixture = subagentFixture();
  await writeReview(fixture.brain, STALE, STALE_STEP);
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = openingAgy({ updates: [spawn()], end: turn.promise });
  const session = sessionOver([agy], portOver(fixture.home), { argv: ["--resume=claude-session-1"] });
  const { emitted } = session.harness;

  session.say("Review it");
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the subagent");
  await Bun.sleep(SETTLE_POLLS * POLL_MS);
  // A same-prompt transcript appears after the spawn: it may be a sibling's, so it is not drawn without a name.
  await writeReview(fixture.brain, FRESH, FRESH_STEP);
  await Bun.sleep(SETTLE_POLLS * POLL_MS);
  expect(emitted.filter((line) => line.subtype === "task_progress")).toEqual([]);

  // Only the name `agy` gives is followed and stopped.
  await writeReview(fixture.brain, NAMED, NAMED_STEP);
  agy.emit(named(NAMED));
  await waitUntil(() => progressOf(emitted, NAMED_STEP).length > 0, "the named conversation's progress");
  turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await session.finish();
  expect(progressOf(emitted, FRESH_STEP)).toEqual([]);
  expect(progressOf(emitted, STALE_STEP)).toEqual([]);
});
