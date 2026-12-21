import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { assistantTexts, emitText, replayUuids } from "./_acp-end-turn-helpers.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { promptsOf, promptTextOf } from "./_acp-steer-read-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

const DROP = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";
const DONE: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const FIRST_DELAY = 2000;

interface Scene {
  readonly agy: ReturnType<typeof createFakeAgy>;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly clock: ReturnType<typeof manualPipeTimer>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly answers: PromiseWithResolvers<AcpAnswer>[];
  results(): JsonRecord[];
  finish(text: string, answer?: AcpAnswer): Promise<void>;
  close(): Promise<void>;
}

async function startSession(canRetryAgyDrops = true): Promise<Scene> {
  const answers: PromiseWithResolvers<AcpAnswer>[] = [];
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    const pending = Promise.withResolvers<AcpAnswer>();
    answers.push(pending);
    return pending.promise;
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const clock = manualPipeTimer();
  const stdin = createLineStream();
  const deps = { ...harness.deps, canSteerTurns: true, canRetryAgyDrops, turnTimer: clock };
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  stdin.push({ type: "user", uuid: "first", message: { role: "user", content: "Do this exactly once" } });
  await waitUntil(() => answers.length === 1);
  const results = (): JsonRecord[] => harness.emitted.filter((line) => line.type === "result");
  const finish = async (text: string, answer: AcpAnswer = DONE): Promise<void> => {
    emitText(agy, text);
    answers.at(-1)?.resolve(answer);
    await waitUntil(() => clock.pending() > 0 || results().length > 0);
  };
  const close = async (): Promise<void> => {
    stdin.end();
    await running;
  };
  return { agy, harness, clock, stdin, answers, results, finish, close };
}

test("a terminal agy 404 resumes in the same conversation without replay or a second Desktop turn", async () => {
  const scene = await startSession();
  const { agy, harness, clock, results } = scene;
  await scene.finish(DROP);
  expect(results()).toEqual([]);
  expect(harness.records.at(-1)?.isBusy).toBe(true);
  expect(JSON.stringify(harness.emitted)).not.toContain("NOT_FOUND");
  clock.advance(FIRST_DELAY - 1);
  expect(promptsOf(agy)).toHaveLength(1);
  clock.advance(1);
  await waitUntil(() => promptsOf(agy).length === 2);
  expect(promptsOf(agy)[1]?.sessionId).toBe(promptsOf(agy)[0]?.sessionId);
  expect(promptTextOf(agy, 2)).toContain("Continue");
  expect(promptTextOf(agy, 2)).not.toContain("Do this exactly once");
  await scene.finish("Recovered");
  await scene.close();
  expect(results()).toHaveLength(1);
  expect(results()[0]?.user_message_uuid).toBe("first");
  expect(results()[0]?.is_error).toBe(false);
  expect(assistantTexts(harness.emitted)).toEqual(["Recovered"]);
  expect(replayUuids(harness.emitted)).toEqual(["first"]);
  expect(harness.transcriptLines.filter((line) => line.includes("Do this exactly once"))).toHaveLength(1);
  expect(harness.transcriptLines.join("")).not.toContain("NOT_FOUND");
});

const RETRIES = 6;
const TWO_MINUTES = 120_000;
const MULTIPLIER = 2;

test("exponential waits span a two-minute outage, then report one failure and release the turn", async () => {
  const scene = await startSession();
  const exhaust = async (index: number): Promise<void> => {
    await scene.finish("\n⚠ UNAVAILABLE (code 503): backend unavailable\n");
    if (index === RETRIES) {
      return;
    }
    expect(scene.results()).toEqual([]);
    expect(JSON.stringify(scene.harness.emitted)).not.toContain("UNAVAILABLE");
    const before = scene.answers.length;
    scene.clock.advance(FIRST_DELAY * MULTIPLIER ** index);
    await waitUntil(() => scene.answers.length > before);
    await exhaust(index + 1);
  };
  await exhaust(0);
  await scene.close();
  expect(scene.clock.now()).toBeGreaterThanOrEqual(TWO_MINUTES);
  expect(scene.clock.pending()).toBe(0);
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.user_message_uuid).toBe("first");
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.results()[0]?.result).toContain("UNAVAILABLE");
  expect(assistantTexts(scene.harness.emitted)).toHaveLength(1);
  expect(replayUuids(scene.harness.emitted)).toEqual(["first"]);
  expect(scene.harness.records.at(-1)?.isBusy).toBe(false);
});

test("a split 500 after a completed tool keeps the tool pair and original user entry exactly once", async () => {
  const scene = await startSession();
  const { agy, harness, clock } = scene;
  agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "call", title: "read_file", kind: "read" }),
  );
  agy.emit(updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed" }));
  await waitUntil(() => JSON.stringify(harness.emitted).includes("tool_result"));
  emitText(agy, "\n⚠ INTER");
  await scene.finish("NAL (code 500): routing failed\n");
  expect(scene.results()).toEqual([]);
  clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.answers.length === 2);
  await scene.finish("Already read");
  await scene.close();
  expect(harness.transcriptLines.filter((line) => line.includes('"type":"tool_use"'))).toHaveLength(1);
  expect(harness.transcriptLines.filter((line) => line.includes('"type":"tool_result"'))).toHaveLength(1);
  expect(harness.transcriptLines.join("")).not.toContain("INTERNAL");
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.user_message_uuid).toBe("first");
  expect(scene.results()[0]?.is_error).toBe(false);
});

test("Stop ends backoff immediately and the old timer cannot prompt into the next turn", async () => {
  const scene = await startSession();
  const { clock, stdin, agy, results } = scene;
  await scene.finish("\n⚠ DEADLINE_EXCEEDED (code 504): upstream timeout\n");
  expect(results()).toEqual([]);
  stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => results().length === 1);
  expect(results()[0]?.user_message_uuid).toBe("first");
  expect(results()[0]?.stop_reason).toBe("cancelled");
  expect(clock.pending()).toBe(0);
  stdin.push({ type: "user", uuid: "next", message: { role: "user", content: "A new turn" } });
  await waitUntil(() => scene.answers.length === 2);
  clock.advance(TWO_MINUTES);
  expect(promptTextOf(agy, 2)).toContain("A new turn");
  scene.answers.at(-1)?.resolve(DONE);
  await scene.close();
  expect(results()[1]?.user_message_uuid).toBe("next");
  expect(results()[1]?.is_error).toBe(false);
  expect(promptsOf(agy)).toHaveLength(2);
});

for (const message of [
  "INVALID_ARGUMENT (code 400)",
  "UNAUTHENTICATED (code 401)",
  "PERMISSION_DENIED (code 403)",
  "RESOURCE_EXHAUSTED (code 429): quota exceeded",
  "INTERNAL (code 500): PERMISSION_DENIED (code 403)",
  "NOT_FOUND (code 404): invalid model name",
]) {
  test(`no retry for ${message}`, async () => {
    const scene = await startSession();
    await scene.finish(`\n⚠ ${message}\n`);
    expect(scene.clock.pending()).toBe(0);
    await scene.close();
    expect(assistantTexts(scene.harness.emitted).join("")).toContain(message);
    expect(scene.results()).toHaveLength(1);
  });
}

test("a banner followed by normal text is preserved, and another ACP server's output is untouched", async () => {
  const scene = await startSession();
  emitText(scene.agy, DROP);
  await scene.finish("That was an example.");
  await scene.close();
  expect(assistantTexts(scene.harness.emitted).join("")).toContain(DROP.trim());
  expect(assistantTexts(scene.harness.emitted).join("")).toContain("That was an example.");
  const other = await startSession(false);
  await other.finish(DROP);
  expect(other.clock.pending()).toBe(0);
  await other.close();
  expect(assistantTexts(other.harness.emitted).join("")).toContain(DROP.trim());
});

test("a cancelled native answer never retries and an unsettled call is never repeated", async () => {
  const cancelled = await startSession();
  await cancelled.finish(DROP, { kind: "result", result: { stopReason: "cancelled" } });
  expect(cancelled.clock.pending()).toBe(0);
  await cancelled.close();
  expect(cancelled.results()[0]?.stop_reason).toBe("cancelled");

  const busy = await startSession();
  busy.agy.emit(updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "tool", title: "run_command" }));
  await waitUntil(() => JSON.stringify(busy.harness.emitted).includes("tool_use"));
  await busy.finish(DROP);
  expect(busy.clock.pending()).toBe(0);
  await busy.close();
  expect(busy.results()[0]?.is_error).toBe(true);
});

test("a stream reset can recover, but Stop while continuing wins over a second normal answer", async () => {
  const scene = await startSession();
  await scene.finish("\n⚠ upstream stream reset by peer\n", { kind: "result", result: {} });
  expect(scene.results()).toEqual([]);
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.answers.length === 2);
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop") !== undefined);
  await scene.finish(DROP);
  expect(scene.clock.pending()).toBe(0);
  await scene.close();
  expect(scene.results()[0]?.stop_reason).toBe("cancelled");
  expect(promptsOf(scene.agy)).toHaveLength(2);
});

test("a lost connection retires a pending retry without replaying the original prompt", async () => {
  const scene = await startSession();
  await scene.finish(DROP);
  expect(scene.results()).toEqual([]);
  scene.agy.closeIncoming();
  await waitUntil(() => scene.results().length > 0);
  expect(scene.clock.pending()).toBe(0);
  scene.clock.advance(TWO_MINUTES);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
  expect(scene.results()[0]?.is_error).toBe(true);
});
