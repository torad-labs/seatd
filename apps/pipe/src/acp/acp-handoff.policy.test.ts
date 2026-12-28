import { expect, test } from "bun:test";
import records from "../../../../fixtures/acp-steer-records/records.json" with { type: "json" };
import type { JsonRecord } from "./acp.types.ts";
import { compactionLinesOf } from "./acp-compaction.policy.ts";
import { handoffPromptOf } from "./acp-handoff.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { handoffAfterReopen, openHandoffOf } from "./acp-open-handoff.policy.ts";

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

test("a handoff carries the compaction summary exactly until the receiving cursor passes it", () => {
  const transcript = compactedTranscript();
  const handoff = handoffPromptOf(transcript) ?? "";

  expect(handoff).toContain("Summary of the conversation before these turns:");
  expect(handoff).toContain("The mac suite passed; linux is next.");
  expect(handoff).toContain("Now linux");
  expect(handoff).toContain("Linux suite started.");
  expect(handoff).not.toContain("Run the mac suite");
  expect(handoff.indexOf("The mac suite passed")).toBeLessThan(handoff.indexOf("Now linux"));

  const across = handoffPromptOf(transcript, { afterUuid: "a-1" }) ?? "";
  const summaryAt = handoff.indexOf("Summary of the conversation before these turns:");
  expect(across).toEndWith(handoff.slice(summaryAt));
  expect(across).not.toContain("Run the mac suite");

  const after = handoffPromptOf(transcript, { afterUuid: "u-2" }) ?? "";
  expect(after).toContain("Linux suite started.");
  expect(after).not.toContain("The mac suite passed");
  expect(after).not.toContain("Now linux");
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
  const files: string[] = [];
  const save = ({ base64 }: { readonly base64: string }): string => {
    files.push(new TextDecoder().decode(Uint8Array.fromBase64(base64)));
    return `/private/${files.length}`;
  };
  const { transcript, call } = transferFixture();
  const delta = handoffPromptOf(transcript, { save, afterUuid: "prior", isResumed: true }) ?? "";
  expect(delta).not.toContain("already synchronized");
  expect(delta).toContain(JSON.stringify(call));
  expect(delta).toContain('"tool_use_id":"tool-7"');
  expect(delta.split("unique-answer")).toHaveLength(2);
  expect(delta).toContain("/private/1");
  expect(files).toEqual(["abc"]);
  const large =
    handoffPromptOf(`${transcript}\n${turn("long", "assistant", "λ".repeat(HANDOFF_LIMIT))}`, { save }) ?? "";
  expect(large).toContain("/private/3");
  expect(files.at(-1)).toContain("unique-answer");
  expect(files.at(-1)).toContain("/private/2");
  expect(files.at(-1)).toEndWith("λ".repeat(HANDOFF_LIMIT));
  const prior = openHandoffOf(transcript, {
    save,
    resumeId: "old",
    isResumed: true,
    lastSyncedUuid: "prior",
    agySessionId: "native",
  });
  const recovered = handoffAfterReopen(prior.pendingHandoff, {
    isResumed: true,
    pendingHandoff: undefined,
    save,
  });
  expect(prior.pendingHandoff?.text).toContain("/private/4");
  expect(recovered?.text).toContain("/private/5");
  expect(recovered?.text).not.toContain("/private/4");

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

function peerQueued(operation: "enqueue" | "dequeue" | "remove", uuid: string, content?: string): string {
  return JSON.stringify({
    type: "queue-operation",
    operation,
    commandUuid: uuid,
    content,
    origin: { kind: "peer", id: "splice" },
  });
}

/** A user row with what seatd's inbox noted on it, in `marks`. */
function noted(uuid: string, text: string, marks: object): string {
  return JSON.stringify({ type: "user", uuid, message: { role: "user", content: text }, ...marks });
}

/** The note in the origin of a row the bridge writes now: a typed message that came through the SDK. */
function sdkNote(note: object): JsonRecord {
  return { promptSource: "sdk", origin: { kind: "human", seatdInbox: true, ...note } };
}

/**
 * Rows seatd's inbox noted, as the bridge writes one now (`sdkNote`) and as rows already on disk hold the note, in
 * an origin of no kind: one whose intake was confirmed after it was written, two never confirmed, two the resumed
 * conversation ("native") was given itself, and one another conversation was given.
 */
const NOTED_ROWS: readonly string[] = [
  noted("n-1", "confirmed later", sdkNote({ agySessionId: "other", inboxIntake: "pending" })),
  noted("n-2", "never confirmed, as written now", sdkNote({ inboxIntake: "pending" })),
  noted("n-3", "never confirmed, with no kind", { origin: { seatdInbox: true, inboxIntake: "pending" } }),
  noted("n-4", "resumed already, as written now", sdkNote({ agySessionId: "native" })),
  noted("n-5", "resumed already, with no kind", { origin: { seatdInbox: true, agySessionId: "native" } }),
  noted("n-6", "given to another conversation", sdkNote({ agySessionId: "other" })),
  JSON.stringify({
    type: "queue-operation",
    operation: "remove",
    commandUuid: "n-1",
    reason: "inbox_entered",
  }),
];

test("a handoff replays only confirmed inbox and delivered peer messages, once even if shown later", () => {
  const [enqueue] = records.steeredDuringTool;
  expect(handoffPromptOf(JSON.stringify(enqueue))).toBeUndefined();
  const absorbed = records.steeredDuringTool.map((record) => JSON.stringify(record));
  expect(handoffPromptOf(absorbed.join("\n"), { isResumed: true })).toBeUndefined();

  const transcript = [
    turn("u-1", "user", "run the build"),
    ...absorbed,
    queued("enqueue", "typed", "shown later"),
    queued("enqueue", "pending", "still pending"),
    queued("enqueue", "removed", "taken back"),
    queued("remove", "removed"),
    peerQueued("enqueue", "p-1", "the cache is stale"),
    peerQueued("dequeue", "p-1"),
    peerQueued("enqueue", "held", "held by a permission"),
    peerQueued("enqueue", "p-2", "shown peer"),
    peerQueued("dequeue", "p-2"),
    peerQueued("enqueue", "p-3", "withdrawn peer"),
    peerQueued("remove", "p-3"),
    turn("a-1", "assistant", "Build is running."),
    turn("typed", "user", "shown later"),
    turn("p-2", "user", "shown peer"),
  ].join("\n");
  const handoff = handoffPromptOf(transcript) ?? "";
  expect(handoff).toContain(`User: ${records.words}`);
  expect(handoff.split(records.words)).toHaveLength(2);
  expect(handoff).not.toContain("still pending");
  expect(handoff).not.toContain("taken back");
  expect(handoff.split("shown later")).toHaveLength(2);

  // Once the absorbed message is shown too, a recovery including owed peer turns still gives each only once.
  const shown = turn(records.uuid, "user", records.words);
  const recovery = handoffPromptOf(`${transcript}\n${shown}`, { shouldIncludeOwedPeerTurns: true }) ?? "";
  expect(recovery.split(records.words)).toHaveLength(2);
  expect(recovery.split("shown peer")).toHaveLength(2);
  expect(recovery).not.toContain("held by a permission");
  expect(recovery).not.toContain("withdrawn peer");
  expect(recovery).toContain("run the build");
  expect(recovery).toContain("User: the cache is stale");
  expect(recovery.indexOf("run the build")).toBeLessThan(recovery.indexOf("the cache is stale"));
  expect(recovery.indexOf("the cache is stale")).toBeLessThan(recovery.indexOf("Build is running."));

  const resumed = handoffPromptOf(NOTED_ROWS.join("\n"), { resumedAgySessionId: "native" }) ?? "";
  expect(resumed).toContain("User: confirmed later");
  expect(resumed).toContain("User: given to another conversation");
  expect(resumed).not.toContain("never confirmed");
  expect(resumed).not.toContain("resumed already");
});

function transferFixture(): { readonly transcript: string; readonly call: object } {
  const call = { type: "tool_use", id: "tool-7", name: "compile", input: { target: "kernel" } };
  const attachment = { type: "document", source: { type: "base64", data: "YWJj" } };
  const receipt = {
    type: "tool_result",
    ...wireObject([
      ["tool_use_id", "tool-7"],
      ["is_error", false],
    ]),
    content: [{ type: "text", text: "unique-answer" }, attachment],
  };
  const transcript = [
    turn("prior", "user", "already synchronized"),
    JSON.stringify({ type: "assistant", message: { content: [call] } }),
    JSON.stringify({ type: "user", message: { content: [receipt] } }),
  ].join("\n");
  return { transcript, call };
}
