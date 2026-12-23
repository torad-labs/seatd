import { expect, test } from "bun:test";
import { openHandoffOf } from "./acp-open-handoff.policy.ts";

function turn(uuid: string, role: "user" | "assistant", text: string): string {
  return JSON.stringify({ type: role, uuid, message: { role, content: text } });
}

function peerQueued(
  operation: "enqueue" | "dequeue" | "remove",
  uuid: string,
  content?: string,
  reason?: string,
): string {
  return JSON.stringify({
    type: "queue-operation",
    operation,
    commandUuid: uuid,
    content,
    reason,
    origin: { kind: "peer", id: "splice", agySessionId: "agy-1" },
  });
}

/*
 * A conversation `agy` took back by `session/resume` already holds its own turns, so it is handed only what it is
 * missing: a peer message the bridge answered `delivered` and `agy` never showed it read. That holds with no session
 * map cursor at all, and with one written past the message, since the cursor moves whenever a reply is flushed.
 */

const DEQUEUED = [
  turn("u-1", "user", "run the build"),
  peerQueued("enqueue", "p-1", "the cache is stale"),
  peerQueued("dequeue", "p-1"),
  peerQueued("enqueue", "pending", "held by a permission"),
  turn("a-1", "assistant", "Build is running."),
].join("\n");

function resumed(jsonl: string, lastSyncedUuid: string | null | undefined, acpSessionId = "agy-1"): string {
  return (
    openHandoffOf(jsonl, { resumeId: "s-1", isResumed: true, lastSyncedUuid, acpSessionId }).pendingHandoff
      ?.text ?? ""
  );
}

const READ = [DEQUEUED, peerQueued("remove", "p-1", undefined, "absorbed_mid_turn")].join("\n");

function peerAnswered(uuid: string, agySessionId: string): string {
  return JSON.stringify({
    type: "queue-operation",
    operation: "remove",
    commandUuid: uuid,
    reason: "absorbed_mid_turn",
    origin: { kind: "peer", agySessionId, answered: true },
  });
}

const ANSWERED = [
  DEQUEUED,
  turn("u-2", "user", "carry on"),
  peerAnswered("p-1", "agy-1"),
  turn("a-2", "assistant", "The cache is cleared."),
].join("\n");

function refused(jsonl: string): { readonly text: string; readonly peerUuids: readonly string[] } {
  const { pendingHandoff } = openHandoffOf(jsonl, {
    resumeId: "s-1",
    isResumed: false,
    lastSyncedUuid: undefined,
    acpSessionId: "agy-replacement",
  });
  return { text: pendingHandoff?.text ?? "", peerUuids: pendingHandoff?.peerUuids ?? [] };
}

test("a cursor never settles an unread peer message; a read settles it locally and an answer everywhere", () => {
  const delta = resumed(DEQUEUED, "u-1");
  expect(delta).not.toContain("run the build");
  expect(delta).toContain("the cache is stale");
  expect(delta).not.toContain("held by a permission");
  const past = resumed(DEQUEUED, "a-1");
  expect(past.split("the cache is stale")).toHaveLength(2);
  const unmapped = resumed(DEQUEUED, undefined);
  expect(unmapped).toContain("the cache is stale");
  expect(unmapped).not.toContain("held by a permission");

  expect(resumed(READ, undefined)).not.toContain("the cache is stale");
  expect(resumed(READ, "u-1")).not.toContain("the cache is stale");
  expect(resumed(READ, "a-1", "agy-replacement")).toContain("the cache is stale");
  const replacement = refused(READ);
  expect(replacement.peerUuids).toEqual(["p-1"]);
  expect(replacement.text).toContain("Unanswered messages");
  expect(replacement.text.split("the cache is stale")).toHaveLength(2);

  const { text, peerUuids } = refused(ANSWERED);
  expect(peerUuids).toEqual([]);
  expect(text).not.toContain("Unanswered messages");
  expect(text.split("the cache is stale")).toHaveLength(2);
  expect(text.indexOf("the cache is stale")).toBeGreaterThan(text.indexOf("run the build"));
  expect(text.indexOf("the cache is stale")).toBeLessThan(text.indexOf("carry on"));
  expect(resumed(ANSWERED, "a-2", "agy-replacement")).not.toContain("the cache is stale");
  expect(resumed(ANSWERED, "a-2")).not.toContain("the cache is stale");
});

for (const { what, jsonl, conversation, held } of [
  { what: "read and not answered", jsonl: READ, conversation: "agy-1", held: ["p-1"] },
  { what: "read by another conversation", jsonl: READ, conversation: "agy-replacement", held: [] },
  { what: "never read", jsonl: DEQUEUED, conversation: "agy-1", held: [] },
  { what: "answered", jsonl: ANSWERED, conversation: "agy-1", held: [] },
  {
    what: "read and shown since",
    jsonl: [READ, turn("p-1", "user", "the cache is stale")].join("\n"),
    conversation: "agy-1",
    held: [],
  },
]) {
  test(`a conversation agy took back still has to answer only what it read: a message ${what}`, () => {
    const options = { resumeId: "s-1", isResumed: true, lastSyncedUuid: undefined };
    expect(openHandoffOf(jsonl, { ...options, acpSessionId: conversation }).unansweredPeers).toEqual(held);
  });
}

const BUDGET_ESCAPE_COUNT = 20_000;
const BUDGET_MESSAGES = ["peer-1", "peer-2", "peer-3", "peer-4", "peer-5"].map((uuid) => ({
  uuid,
  text: `${"\\".repeat(BUDGET_ESCAPE_COUNT)} intact suffix for ${uuid}`,
}));

function budgetTranscriptOf(): string {
  return BUDGET_MESSAGES.flatMap(({ uuid, text }) => [
    peerQueued("enqueue", uuid, text),
    peerQueued("dequeue", uuid),
  ]).join("\n");
}

test("warm and cold handoffs carry the same complete peer payloads; the next resume takes the overflow", () => {
  const options = { resumeId: "s-1", isResumed: true, lastSyncedUuid: undefined, acpSessionId: "agy-1" };
  const transcript = budgetTranscriptOf();
  const { pendingHandoff: first } = openHandoffOf(transcript, options);
  expect(openHandoffOf(transcript, { ...options, isResumed: false }).pendingHandoff).toEqual(first);
  expect(first?.peerUuids).toEqual(["peer-1", "peer-2", "peer-3"]);
  for (const { uuid, text } of BUDGET_MESSAGES) {
    expect(first?.text.includes(text)).toBe(first?.peerUuids.includes(uuid));
  }
  expect(first?.text).not.toContain("intact suffix for peer-4");

  const confirmations = (first?.peerUuids ?? []).map((uuid) =>
    peerQueued("remove", uuid, undefined, "absorbed_mid_turn"),
  );
  const { pendingHandoff: next } = openHandoffOf([transcript, ...confirmations].join("\n"), options);
  expect(next?.peerUuids).toEqual(["peer-4", "peer-5"]);
  for (const { uuid, text } of BUDGET_MESSAGES) {
    expect(next?.text.includes(text)).toBe(next?.peerUuids.includes(uuid));
  }
});
