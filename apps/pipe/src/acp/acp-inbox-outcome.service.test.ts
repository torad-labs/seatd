import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  updateEnvelope,
} from "./_acp-fake.ts";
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
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { pendingHandoffOf } from "./acp-open-handoff.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const A = "5eed0000-0000-4000-8000-000000000001";
const WORDS = "Also write a report";
const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const REJECTED: AcpAnswer = { kind: "refused", code: -32_602, message: "Invalid params" };
const AMBIGUOUS: AcpAnswer = { kind: "refused", code: -32_603, message: "Internal error" };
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

test("an inbox message submitted during a steerable turn steers immediately and records absorbed_mid_turn on read", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve(END);
    return secondPrompt.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, replySettleMs: REPLY_SETTLE_MS });
  submit(world, A);
  await waitUntil(() => promptCalls(agy).length === SECOND, "inbox message steered mid-turn");
  agyReads(world, SECOND);
  await waitUntil(() => removal(world, A) !== undefined);
  secondPrompt.resolve(END);
  await close(world);

  expect(removal(world, A)?.reason).toBe("absorbed_mid_turn");
  expect(promptCalls(agy)).toHaveLength(SECOND);
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain(WORDS);
});

test("an inbox message queued when turn steering is disabled starts its own turn after turn end and enters on read", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: false, replySettleMs: REPLY_SETTLE_MS });
  submit(world, A);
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

test("an inbox message its line says no person wrote is recorded as Claude Code records one", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: false, replySettleMs: REPLY_SETTLE_MS });
  submit(world, A, { isSynthetic: true });
  await emitReply(world, "Finishing first turn.");
  firstPrompt.resolve(END);
  await waitUntil(() => promptCalls(agy).length === SECOND, "the program's message started its own turn");
  agyReads(world, SECOND);
  await waitUntil(() => removal(world, A) !== undefined);
  secondPrompt.resolve(END);
  await close(world);

  const [typed, sent] = transcriptRecords(world).filter((line) => line.type === "user");
  expect(sent).toMatchObject({ uuid: A, origin: { kind: "unclassified", seatdInbox: true } });
  expect(typed).not.toHaveProperty("origin");
});

test("a native open failure publishes a rejection in the bridge transcript before it has a drawer", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return AMBIGUOUS;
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
  readonly submitted: PromiseWithResolvers<AcpAnswer>;
}> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const submitted = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => submitted.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  firstPrompt.resolve(END);
  await waitUntil(() => desktopHasEnded(world));
  submit(world, A);
  await waitUntil(() => promptCalls(agy).length === SECOND);
  return { world, submitted };
}

test("a standalone rejection before execution is terminal even when nobody cancels", async () => {
  const { world, submitted } = await idleInbox();
  submitted.resolve(REJECTED);
  await waitUntil(() => removal(world, A) !== undefined);
  await close(world);

  expect(removal(world, A)?.reason).toBe("inbox_rejected");
  expect(promptCalls(world.agy)).toHaveLength(SECOND);
});

test("the standalone user line precedes its tool and becomes history only after native intake", async () => {
  const { world, submitted } = await idleInbox();
  const toolCallId = "inbox-tool";
  world.agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId, title: "run_command", kind: "execute" }),
  );
  world.agy.emit(updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" }));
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
  const handoff = { resumeId: "s-1", acpSessionId: "agy-sess-1", lastSyncedUuid: null };
  expect(pendingHandoffOf(before, { ...handoff, isResumed: false })?.text ?? "").not.toContain(WORDS);
  const after = lines.join("\n");
  expect(pendingHandoffOf(after, { ...handoff, isResumed: false })?.text).toContain(WORDS);
  expect(pendingHandoffOf(after, { ...handoff, isResumed: true })?.text ?? "").not.toContain(WORDS);
});
