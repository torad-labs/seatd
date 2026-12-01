import { expect, test } from "bun:test";
import records from "../../../../fixtures/acp-steer-records/records.json" with { type: "json" };
import { compactionLinesOf } from "./acp-compaction.policy.ts";
import { handoffPromptOf } from "./acp-handoff.policy.ts";

/*
 * What a model switching into a compacted conversation is told: the compaction's summary, then the turns since. The
 * turns the compaction dropped are not replayed, and a model given only what is new since its own last turn is not
 * handed the summary it wrote itself.
 */

const OWNER = { sessionId: "s-1", cwd: "/work", version: "2.1.330", entrypoint: "claude-desktop" };

function turn(uuid: string, role: "user" | "assistant", text: string): string {
  return JSON.stringify({ type: role, uuid, message: { role, content: text } });
}

function compactedTranscript(): string {
  const compaction = compactionLinesOf({
    owner: OWNER,
    previousUuid: "a-1",
    boundaryUuid: "b-1",
    summaryUuid: "c-1",
    timestamp: "2026-11-24T05:13:55.000Z",
    summary: "The mac suite passed; linux is next.",
    preTokens: 510_994,
  });
  return [
    turn("u-1", "user", "Run the mac suite"),
    turn("a-1", "assistant", "Mac suite is green."),
    ...compaction,
    turn("u-2", "user", "Now linux"),
    turn("a-2", "assistant", "Linux suite started."),
  ].join("\n");
}

test("a whole handoff of a compacted conversation gives the summary and the turns since, not the turns it dropped", () => {
  const handoff = handoffPromptOf(compactedTranscript()) ?? "";

  expect(handoff).toContain("Summary of the conversation before these turns:");
  expect(handoff).toContain("The mac suite passed; linux is next.");
  expect(handoff).toContain("Now linux");
  expect(handoff).toContain("Linux suite started.");
  expect(handoff).not.toContain("Run the mac suite");
  expect(handoff.indexOf("The mac suite passed")).toBeLessThan(handoff.indexOf("Now linux"));
});

test("a delta handoff across a compaction another model made gives its summary and the turns since", () => {
  const handoff = handoffPromptOf(compactedTranscript(), { afterUuid: "a-1" }) ?? "";

  expect(handoff).toContain("The mac suite passed; linux is next.");
  expect(handoff).toContain("Now linux");
  expect(handoff).not.toContain("Run the mac suite");
});

test("a delta handoff after the compaction gives only the turns since, without the summary", () => {
  const handoff = handoffPromptOf(compactedTranscript(), { afterUuid: "u-2" }) ?? "";

  expect(handoff).toContain("Linux suite started.");
  expect(handoff).not.toContain("The mac suite passed");
  expect(handoff).not.toContain("Now linux");
});

const HANDOFF_LIMIT = 32_000;
const LONG_USER_PARAGRAPH_COUNT = 155;
const HISTORY_TURN_COUNT = 24;
const HISTORY_SENTENCE_COUNT = 200;
const OVERSIZED_BRIEF_PARAGRAPH_COUNT = 3000;
const BROKEN_WORD = /\b(?:backgroun|detai)\b/u;

test("a long handoff keeps the complete opening brief and latest user instructions ahead of middle history", () => {
  const opening = `${"Use the project’s own release gate. ".repeat(LONG_USER_PARAGRAPH_COUNT)}Verify /work/release/manifest.json.`;
  const latest = `${"Keep the installed daemon untouched. ".repeat(LONG_USER_PARAGRAPH_COUNT)}Report the verified artifact hashes.`;
  const handoff =
    handoffPromptOf(
      [
        turn("brief", "user", opening),
        ...Array.from({ length: HISTORY_TURN_COUNT }, (_, index) =>
          turn(`work-${index}`, "assistant", `Progress note ${index}. `.repeat(HISTORY_SENTENCE_COUNT)),
        ),
        turn("instruction", "user", latest),
        turn("finished", "assistant", "The release check passed."),
      ].join("\n"),
    ) ?? "";

  expect(handoff).toContain(`User: ${opening}`);
  expect(handoff).toContain(`User: ${latest}`);
  expect(handoff).toContain("Assistant: The release check passed.");
  expect(handoff).not.toContain("Progress note 0.");
  expect(handoff.length).toBeLessThanOrEqual(HANDOFF_LIMIT);
});

test("a brief that exceeds the whole handoff budget keeps both ends without cutting words", () => {
  const opening = `First verify the checkout. ${"background detail ".repeat(OVERSIZED_BRIEF_PARAGRAPH_COUNT)}Do not publish the release.`;
  const handoff = handoffPromptOf(turn("brief", "user", opening)) ?? "";

  expect(handoff).toContain("User: First verify the checkout.");
  expect(handoff).toContain("Do not publish the release.");
  expect(handoff).not.toMatch(BROKEN_WORD);
  expect(handoff.length).toBeLessThanOrEqual(HANDOFF_LIMIT);
});

function queued(operation: "enqueue" | "remove", uuid: string, content?: string): string {
  return JSON.stringify({ type: "queue-operation", operation, commandUuid: uuid, content });
}

test("a bare typed enqueue still waiting in the queue is never handed over as prior history", () => {
  const handoff =
    handoffPromptOf(
      [
        turn("u-1", "user", "run the build"),
        queued("enqueue", "p-1", "the cache is stale"),
        turn("a-1", "assistant", "Build is running."),
      ].join("\n"),
    ) ?? "";

  expect(handoff).toContain("run the build");
  expect(handoff).toContain("Build is running.");
  expect(handoff).not.toContain("the cache is stale");
});

test("a queued message later shown, or taken back, is never handed over twice nor at all when withdrawn", () => {
  const handoff =
    handoffPromptOf(
      [
        queued("enqueue", "p-1", "shown later"),
        queued("enqueue", "p-2", "taken back"),
        queued("remove", "p-2"),
        turn("a-1", "assistant", "Done."),
        turn("p-1", "user", "shown later"),
      ].join("\n"),
    ) ?? "";

  expect(handoff.split("shown later")).toHaveLength(2);
  expect(handoff).not.toContain("taken back");
});

test("a queued message the running turn took in is handed over as the user's until its line is there, then once", () => {
  const inboxEnqueue = (uuid: string, content: string): string =>
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      commandUuid: uuid,
      content,
      origin: { seatdInbox: true },
    });
  const absorbed = (uuid: string): string =>
    JSON.stringify({
      type: "queue-operation",
      operation: "remove",
      commandUuid: uuid,
      reason: "absorbed_mid_turn",
    });
  const handoff =
    handoffPromptOf(
      [
        inboxEnqueue("p-1", "check linux too"),
        absorbed("p-1"),
        inboxEnqueue("p-2", "shown after the tool"),
        absorbed("p-2"),
        turn("a-1", "assistant", "Suite done."),
        turn("p-2", "user", "shown after the tool"),
      ].join("\n"),
    ) ?? "";

  expect(handoff).toContain("User: check linux too");
  expect(handoff.split("shown after the tool")).toHaveLength(2);
});

test("an unconfirmed inbox message is never replayed across a swap or an accepted native resume", () => {
  const [enqueue] = records.steeredDuringTool;
  const unconfirmed = JSON.stringify(enqueue);
  const confirmed = records.steeredDuringTool.map((record) => JSON.stringify(record)).join("\n");

  expect(handoffPromptOf(unconfirmed)).toBeUndefined();
  expect(handoffPromptOf(confirmed, { isResumed: true })).toBeUndefined();
  expect(handoffPromptOf(confirmed)).toContain(records.words);
});

/*
 * A peer's message is read by its `dequeue`, which the bridge writes before it gives the message to `agy` and tells
 * its sender `delivered`. A peer message still waiting, whose sender was told nothing, never reached `agy` and is
 * not the new conversation's to answer.
 */

function peerQueued(operation: "enqueue" | "dequeue" | "remove", uuid: string, content?: string): string {
  return JSON.stringify({
    type: "queue-operation",
    operation,
    commandUuid: uuid,
    content,
    origin: { kind: "peer", id: "splice" },
  });
}

test("a peer message given to agy and never shown is handed over, where agy was given it", () => {
  const handoff =
    handoffPromptOf(
      [
        turn("u-1", "user", "run the build"),
        peerQueued("enqueue", "p-1", "the cache is stale"),
        peerQueued("dequeue", "p-1"),
        turn("a-1", "assistant", "Build is running."),
      ].join("\n"),
      { shouldIncludeOwedPeerTurns: true },
    ) ?? "";

  expect(handoff).toContain("User: the cache is stale");
  expect(handoff.indexOf("run the build")).toBeLessThan(handoff.indexOf("the cache is stale"));
  expect(handoff.indexOf("the cache is stale")).toBeLessThan(handoff.indexOf("Build is running."));
});

test("a peer message still waiting is not handed over, since agy was never given it", () => {
  const handoff =
    handoffPromptOf(
      [
        turn("u-1", "user", "run the build"),
        peerQueued("enqueue", "p-1", "held by a permission"),
        turn("a-1", "assistant", "Build is running."),
      ].join("\n"),
      { shouldIncludeOwedPeerTurns: true },
    ) ?? "";

  expect(handoff).not.toContain("held by a permission");
  expect(handoff).toContain("run the build");
});

test("a peer message given to agy and then shown, or taken back, is handed over once or not at all", () => {
  const handoff =
    handoffPromptOf(
      [
        peerQueued("enqueue", "p-1", "shown later"),
        peerQueued("dequeue", "p-1"),
        peerQueued("enqueue", "p-2", "taken back"),
        peerQueued("remove", "p-2"),
        turn("a-1", "assistant", "Done."),
        turn("p-1", "user", "shown later"),
      ].join("\n"),
      { shouldIncludeOwedPeerTurns: true },
    ) ?? "";

  expect(handoff.split("shown later")).toHaveLength(2);
  expect(handoff).not.toContain("taken back");
});
