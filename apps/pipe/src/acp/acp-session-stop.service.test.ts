import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";

/*
 * Desktop's `stop_task` of a command `agy` runs, as a native session does it: the command's process is stopped, the
 * tool call keeps the result `agy` reports, and the task ends as stopped. The process table is the fake at the edge.
 */

function commandRun(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: "bash-1",
    name: "run_command",
    title: "Run tests",
    kind: "execute",
    rawInput: wireObject([["CommandLine", "bun test"]]),
  });
}

function commandEnd(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: "bash-1",
    status: "failed",
    content: [{ type: "content", content: { type: "text", text: "Terminated" } }],
  });
}

async function stopScenario(outcome: CommandStop): Promise<{
  readonly harness: SessionHarness;
  readonly stopped: readonly string[];
}> {
  const gate = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(commandRun());
      return await gate.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stopped: string[] = [];
  const stopCommand = (command: string): Promise<CommandStop> => {
    stopped.push(command);
    return Promise.resolve(outcome);
  };
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, stopCommand }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run tests" } });
  await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_started"));
  stdin.push(
    controlLine(
      "stop-1",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "bash-1"],
      ]),
    ),
  );
  stdin.push(
    controlLine(
      "stop-2",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "nothing-here"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-2") !== undefined);
  agy.emit(commandEnd());
  await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_notification"));
  gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  return { harness, stopped };
}

function notificationsOf(emitted: readonly JsonRecord[]): readonly unknown[] {
  return emitted.filter((line) => line.subtype === "task_notification").map((line) => line.status);
}

test("stopping a running command stops its process, keeps agy's result on the call, and ends the task stopped", async () => {
  const { harness, stopped } = await stopScenario("stopped");
  expect(stopped).toEqual(["bun test"]);
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({ response: { subtype: "success" } });
  expect(JSON.stringify(harness.emitted.filter((line) => line.type === "user"))).toContain("Terminated");
  expect(notificationsOf(harness.emitted)).toEqual(["stopped"]);
  expect(findControlReply(harness.emitted, "stop-2")).toMatchObject({
    response: { subtype: "error", error: "stop_task: no running task nothing-here" },
  });
});

test("a command whose process is already gone is answered as not stopped, and ends as agy reports it", async () => {
  const { harness } = await stopScenario("none");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: { subtype: "error", error: "stop_task: the command is no longer running" },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});

test("when two running commands match, neither is signalled and the stop says why", async () => {
  const { harness } = await stopScenario("ambiguous");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: {
      subtype: "error",
      error: "stop_task: two running commands match this one, so neither was stopped",
    },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});
