import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A workflow run of agy's (`run_workflow`). Recorded from agy 1.6.1: its call opens when the run starts and is
 * answered over ACP only when the run ends, which may be long after agy's reply. That it went to the background is
 * said in agy's transcript alone, under a name of its own. Either way it is one task, and its turn's end ends nothing.
 */

const RUN = {
  toolCallId: "call-1",
  name: "run_workflow",
  kind: "other",
  title: "Run run_workflow",
  rawInput: wireObject([
    ["Description", "Sleep check"],
    ["Script", "print(2)"],
  ]),
};

async function whileRunning(
  check: (scene: { readonly emitted: readonly JsonRecord[]; ask(line: JsonRecord): void }) => Promise<void>,
): Promise<readonly JsonRecord[]> {
  const prompt = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const { deps, emitted } = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
  agy.emit(updateEnvelope({ sessionUpdate: "tool_call", status: "in_progress", ...RUN }));
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"));
  prompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => emitted.some((line) => line.type === "result"));
  await check({ emitted, ask: (line: JsonRecord): void => stdin.push(line) });
  agy.emit(updateEnvelope({ sessionUpdate: "tool_call_update", status: "completed", ...RUN }));
  await waitUntil(() => emitted.some((line) => line.subtype === "task_notification"));
  stdin.end();
  await running;
  return emitted;
}

test("a workflow run is a task that its turn's end does not end", async () => {
  const emitted = await whileRunning(({ emitted: soFar }) => {
    expect(soFar.some((line) => line.subtype === "task_notification")).toBe(false);
    return Promise.resolve();
  });
  const rows = emitted.filter((line) => String(line.subtype).startsWith("task_"));
  expect(rows[0]).toMatchObject(
    wireObject([
      ["subtype", "task_started"],
      ["task_type", "local_workflow"],
      ["description", "Sleep check"],
      ["is_backgrounded", false],
    ]),
  );
  expect(rows.at(-1)).toMatchObject({ subtype: "task_notification", status: "completed" });
});

test("a stop of one workflow run is refused with why, and the run goes on", async () => {
  await whileRunning(async ({ emitted, ask }) => {
    const row = emitted.find((line) => line.subtype === "task_started")?.task_id ?? "";
    ask(
      controlLine(
        "stop-1",
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", row],
        ]),
      ),
    );
    await waitUntil(() => findControlReply(emitted, "stop-1") !== undefined);
    const reply = JSON.stringify(findControlReply(emitted, "stop-1"));
    expect(reply).toContain("unsupported_request");
    expect(reply).toContain("cannot stop workflow run");
  });
});
