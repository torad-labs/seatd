import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, updateOf } from "./_acp-fake-connection.ts";
import {
  agyReads,
  createSteerableAgy,
  emitReply,
  promptCalls,
  type SteerWorld,
  startTurn,
  transcriptRecords,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { compareText, wireObject } from "./acp-json.policy.ts";
import { openHandoffOf } from "./acp-open-handoff.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const A = "5eed0000-0000-4000-8000-000000000001";
const WORDS = "Also write a report";
const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const FAILED: AgentAnswer = { kind: "refused", message: "Internal error" };
const SECOND = 2;
const REPLY_SETTLE_MS = 5;

function submit(world: SteerWorld, uuid: string, marks: JsonRecord = {}): void {
  world.stdin.push({
    type: "user",
    uuid,
    seatdInbox: true,
    ...marks,
    message: { role: "user", content: WORDS },
  });
}

function removal(world: SteerWorld, uuid: string): JsonRecord | undefined {
  return transcriptRecords(world).find(
    (line) => line.type === "queue-operation" && line.operation === "remove" && line.commandUuid === uuid,
  );
}

function desktopHasEnded(world: SteerWorld): boolean {
  return world.harness.emitted.some((line) => line.type === "result");
}

async function close(world: SteerWorld): Promise<void> {
  world.stdin.end();
  await world.running;
}

test("an inbox message sent for later starts its own turn after the running one and enters on read", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const secondPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, replySettleMs: REPLY_SETTLE_MS });
  submit(world, A, { priority: "later" });
  await emitReply(world, "Finishing first turn.");
  firstPrompt.resolve(END);
  await waitUntil(() => promptCalls(agy).length === SECOND, "queued inbox message started its own turn");
  agyReads(world, SECOND);
  await waitUntil(() => removal(world, A) !== undefined);
  secondPrompt.resolve(END);
  await close(world);

  expect(removal(world, A)?.reason).toBe("inbox_entered");
  expect(promptCalls(agy)).toHaveLength(SECOND);
});

/**
 * What an inbox message's line says of its author, and what its transcript row then says, with seatd's note in its
 * origin. Claude Desktop reads the row when the session is opened again: it counts an origin of the kind `human` with
 * `promptSource` `sdk` as the person's own turn, and any other origin as a message nobody typed.
 */
const INBOX_AUTHORS: readonly { readonly marks: JsonRecord; readonly recorded: JsonRecord }[] = [
  // The person's own words, sent through the seat: a typed message that came through the SDK.
  { marks: {}, recorded: { origin: { kind: "human", seatdInbox: true }, promptSource: "sdk" } },
  {
    marks: { isSynthetic: true },
    recorded: { isMeta: true, origin: { kind: "unclassified", seatdInbox: true } },
  },
  // Another session's message as Desktop and the daemon hand it over: an origin and no mark beside it.
  {
    marks: { origin: { kind: "peer", from: "local_sender" } },
    recorded: { isMeta: true, origin: { kind: "peer", from: "local_sender", seatdInbox: true } },
  },
];
const AUTHOR_MARKS: readonly string[] = ["isSynthetic", "isMeta", "origin", "wakeupSource", "promptSource"];

/** What a frame or a transcript row says of its message's author. */
function authorMarksOf(line: JsonRecord | undefined): JsonRecord {
  return wireObject(AUTHOR_MARKS.map((mark) => [mark, line?.[mark]] as const));
}

test("an inbox message is shown and recorded under the author its line names, with seatd's note in the row's origin", async () => {
  for (const { marks, recorded } of INBOX_AUTHORS) {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const secondPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
    const world = await startTurn(agy, { firstPrompt, replySettleMs: REPLY_SETTLE_MS });
    submit(world, A, { ...marks, priority: "later" });
    await emitReply(world, "Finishing first turn.");
    firstPrompt.resolve(END);
    await waitUntil(() => promptCalls(agy).length === SECOND, "the message started its own turn");
    agyReads(world, SECOND);
    await waitUntil(() => removal(world, A) !== undefined);
    secondPrompt.resolve(END);
    await close(world);

    const shown = world.harness.emitted.find((line) => line.type === "user" && line.uuid === A);
    const [typed, sent] = transcriptRecords(world).filter((line) => line.type === "user");
    expect(authorMarksOf(shown)).toEqual(marks);
    expect(sent).toMatchObject({ uuid: A, ...recorded });
    // The row bears those marks of its author and no other, and seatd's note nowhere but in its origin.
    const marked = Object.keys(authorMarksOf(sent)).toSorted(compareText);
    expect(marked).toEqual(Object.keys(recorded).toSorted(compareText));
    expect(sent).not.toHaveProperty("seatd");
    expect(authorMarksOf(typed)).toEqual({});
  }
});

test("a native open failure publishes a rejection in the bridge transcript before it has a drawer", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return FAILED;
    }
    return { kind: "result", result: {} };
  });
  const sessionId = "6eed0000-0000-4000-8000-000000000001";
  const harness = createSessionHarness({ argv: [`--session-id=${sessionId}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: A, seatdInbox: true, message: { role: "user", content: WORDS } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result" && line.is_error === true));
  const barrier = "after-native-open-failure";
  stdin.push(controlLine(barrier, { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(harness.emitted, barrier) !== undefined);
  stdin.end();
  await running;

  expect(promptCalls(agy)).toEqual([]);
  expect(harness.transcriptLines.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({
      type: "queue-operation",
      operation: "remove",
      commandUuid: A,
      reason: "inbox_rejected",
      sessionId,
    }),
  );
});

async function idleInbox(): Promise<{
  readonly world: SteerWorld;
  readonly submitted: PromiseWithResolvers<AgentAnswer>;
}> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const submitted = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => submitted.promise);
  const world = await startTurn(agy, { firstPrompt });
  firstPrompt.resolve(END);
  await waitUntil(() => desktopHasEnded(world));
  submit(world, A);
  await waitUntil(() => promptCalls(agy).length === SECOND);
  return { world, submitted };
}

test("the standalone user line precedes its tool and becomes history only after native intake", async () => {
  const { world, submitted } = await idleInbox();
  const toolCallId = "inbox-tool";
  world.agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId, title: "run_command", kind: "execute" }));
  world.agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" }));
  await waitUntil(() => world.harness.transcriptLines.some((line) => line.includes("tool_result")));
  const before = world.harness.transcriptLines.join("\n");
  submitted.resolve(END);
  await waitUntil(() => removal(world, A) !== undefined);
  await close(world);

  const lines = world.harness.transcriptLines;
  const userAt = transcriptRecords(world).findIndex((line) => line.uuid === A);
  const toolAt = lines.findIndex((line) => line.includes("tool_use") && line.includes(toolCallId));
  const resultAt = lines.findIndex((line) => line.includes("tool_result") && line.includes(toolCallId));
  expect(userAt).toBeGreaterThanOrEqual(0);
  expect(toolAt).toBeGreaterThan(userAt);
  expect(resultAt).toBeGreaterThan(toolAt);
  expect(removal(world, A)?.reason).toBe("inbox_entered");
  const handoff = { resumeId: "s-1", agySessionId: "agy-sess-1", lastSyncedUuid: null };
  const textOf = (jsonl: string, isResumed: boolean): string =>
    openHandoffOf(jsonl, { ...handoff, isResumed }).pendingHandoff?.text ?? "";
  expect(textOf(before, false)).not.toContain(WORDS);
  const after = lines.join("\n");
  expect(textOf(after, false)).toContain(WORDS);
  expect(textOf(after, true)).not.toContain(WORDS);
});
