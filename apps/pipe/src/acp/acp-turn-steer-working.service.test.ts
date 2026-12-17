import { expect, test } from "bun:test";
import { updateEnvelope } from "./_acp-fake.ts";
import {
  agyReads,
  countOf,
  createSteerableAgy,
  isReplayOf,
  promptCalls,
  queueFollowUp,
  startTurn,
  transcriptRecords,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * A peer message sent while `agy` is in the middle of a command goes to `agy` at once, and Desktop is shown it after
 * that command's result, once `agy` reads it: never between the call and its result, nor before the read.
 */

test("a message sent while a command runs reaches agy at once and is shown after that command's result and agy's read", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    return secondPrompt.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("cmd-1"));
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === 2);
  const shownWhileRunning = countOf(world.harness.emitted, isReplayOf("u-2"));
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      rawOutput: "ok",
    }),
  );
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes('"tool_use_id":"cmd-1"'));
  const shownBeforeTheRead = countOf(world.harness.emitted, isReplayOf("u-2"));
  agyReads(world, 2);
  await waitUntil(() => countOf(world.harness.emitted, isReplayOf("u-2")) === 1);
  secondPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"));
  world.stdin.end();
  await world.running;

  const records = transcriptRecords(world).filter(
    (line) => line.type === "user" || line.type === "assistant",
  );
  const callAt = records.findIndex((line) => JSON.stringify(line.message).includes('"id":"cmd-1"'));
  const resultAt = records.findIndex((line) =>
    JSON.stringify(line.message).includes('"tool_use_id":"cmd-1"'),
  );
  const followUpAt = records.findIndex((line) => line.uuid === "u-2");
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Also check linux");
  expect(shownWhileRunning).toBe(0);
  expect(shownBeforeTheRead).toBe(0);
  expect(callAt).toBeGreaterThanOrEqual(0);
  expect(resultAt).toBe(callAt + 1);
  expect(followUpAt).toBeGreaterThan(resultAt);
  expect(countOf(world.harness.emitted, isReplayOf("u-2"))).toBe(1);
  expect(countOf(world.harness.emitted, (line) => line.type === "result")).toBe(1);
  expect(agy.calls.some((call) => call.method === "session/cancel")).toBe(false);
});
