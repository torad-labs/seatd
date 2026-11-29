import { expect, test } from "bun:test";
import { handoffPromptOf } from "./acp-handoff.policy.ts";
import { pendingHandoffOf } from "./acp-open-handoff.policy.ts";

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
  turn("a-1", "assistant", "Build is running."),
].join("\n");

function resumed(jsonl: string, lastSyncedUuid: string | null | undefined, acpSessionId = "agy-1"): string {
  return (
    pendingHandoffOf(jsonl, { resumeId: "s-1", isResumed: true, lastSyncedUuid, acpSessionId })?.text ?? ""
  );
}

test("a resumed conversation with no session map cursor is still handed the peer message it owes", () => {
  expect(resumed(DEQUEUED, undefined)).toContain("the cache is stale");
});

test("a resumed conversation is handed a peer message its cursor was written past", () => {
  const handoff = resumed(DEQUEUED, "a-1");

  expect(handoff).toContain("the cache is stale");
  expect(handoff.split("the cache is stale")).toHaveLength(2);
});

const READ = [DEQUEUED, peerQueued("remove", "p-1", undefined, "absorbed_mid_turn")].join("\n");

test("a resumed conversation that agy showed it read the message in is handed nothing of it", () => {
  expect(resumed(READ, undefined)).not.toContain("the cache is stale");
  expect(resumed(READ, "u-1")).not.toContain("the cache is stale");
});

test("a read in one native conversation does not settle the message in another", () => {
  expect(resumed(READ, "a-1", "agy-replacement")).toContain("the cache is stale");
});

test("a conversation agy refused is handed the message even where agy had read it, since it holds nothing", () => {
  const handoff = handoffPromptOf(READ, { shouldIncludeOwedPeerTurns: true }) ?? "";

  expect(handoff).toContain("the cache is stale");
  expect(handoff.split("the cache is stale")).toHaveLength(2);
});

/** The mark a conversation leaves once the turn that was handed the message has ended with its reply. */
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
  const handoff = pendingHandoffOf(jsonl, {
    resumeId: "s-1",
    isResumed: false,
    lastSyncedUuid: undefined,
    acpSessionId: "agy-replacement",
  });
  return { text: handoff?.text ?? "", peerUuids: handoff?.peerUuids ?? [] };
}

test("a peer message agy only read before the crash is still handed, as unanswered, to a conversation agy refused", () => {
  expect(refused(READ).peerUuids).toEqual(["p-1"]);
  expect(refused(READ).text).toContain("Unanswered messages");
});

test("a peer message a conversation answered is owed to no later conversation, taken back or refused", () => {
  expect(refused(ANSWERED).peerUuids).toEqual([]);
  expect(refused(ANSWERED).text).not.toContain("Unanswered messages");
  expect(resumed(ANSWERED, "a-2", "agy-replacement")).not.toContain("the cache is stale");
  expect(resumed(ANSWERED, "a-2")).not.toContain("the cache is stale");
});

test("a conversation agy refused reads an answered peer message as history, once, in the place it arrived", () => {
  const { text } = refused(ANSWERED);

  expect(text.split("the cache is stale")).toHaveLength(2);
  expect(text.indexOf("the cache is stale")).toBeGreaterThan(text.indexOf("run the build"));
  expect(text.indexOf("the cache is stale")).toBeLessThan(text.indexOf("carry on"));
});

test("a resumed conversation is not handed its own earlier turns again, only what came after its cursor", () => {
  const handoff = resumed(DEQUEUED, "u-1");

  expect(handoff).not.toContain("run the build");
  expect(handoff).toContain("the cache is stale");
});

test("a peer message still waiting is owed to no resumed conversation, since agy was never given it", () => {
  const waiting = [
    turn("u-1", "user", "run the build"),
    peerQueued("enqueue", "p-1", "held by a permission"),
  ].join("\n");

  expect(resumed(waiting, undefined)).not.toContain("held by a permission");
});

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

test.each([
  ["warm", true],
  ["cold", false],
] as const)(
  "a %s handoff budgets JSON bytes, carries only complete peer payloads and leaves the rest owed",
  (_name, isResumed) => {
    const options = { resumeId: "s-1", isResumed, lastSyncedUuid: undefined, acpSessionId: "agy-1" };
    const transcript = budgetTranscriptOf();
    const first = pendingHandoffOf(transcript, options);
    expect(first?.peerUuids).toEqual(["peer-1", "peer-2", "peer-3"]);
    for (const { uuid, text } of BUDGET_MESSAGES) {
      expect(first?.text.includes(text)).toBe(first?.peerUuids.includes(uuid));
    }
    expect(first?.text).not.toContain("intact suffix for peer-4");

    const confirmations = (first?.peerUuids ?? []).map((uuid) =>
      peerQueued("remove", uuid, undefined, "absorbed_mid_turn"),
    );
    const next = pendingHandoffOf([transcript, ...confirmations].join("\n"), { ...options, isResumed: true });
    expect(next?.peerUuids).toEqual(["peer-4", "peer-5"]);
    for (const { uuid, text } of BUDGET_MESSAGES) {
      expect(next?.text.includes(text)).toBe(next?.peerUuids.includes(uuid));
    }
  },
);
