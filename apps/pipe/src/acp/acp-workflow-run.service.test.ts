import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import { stopOutcomeIn } from "./_acp-stop-outcome.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A workflow run of agy's (`run_workflow`). Recorded from agy 1.6.1: its call opens when the run starts and is
 * answered only when the run ends, which may be long after agy's reply. That it went to the background is
 * said in agy's transcript alone, under a name of its own. Either way it is one task, and its turn's end ends nothing.
 * Only `agy` can end one, so a Stop asks it to, and is made once `agy` says that the run is over.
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

interface RunScene {
  readonly agy: FakeAgy;
  readonly emitted: readonly JsonRecord[];
  readonly logs: readonly string[];
  /** Desktop's Stop of the run's row, sent and not waited for. */
  stop(requestId: string): void;
  /** `agy` says that the run is over. */
  over(): void;
}

/** A run that goes on past its turn, with each Stop of it waiting `stopConfirmMs` for its end. */
async function whileRunning(
  stopConfirmMs: number,
  check: (scene: RunScene) => Promise<void>,
): Promise<readonly JsonRecord[]> {
  const prompt = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const { deps, emitted, logs } = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...deps, stopConfirmMs }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "prompt"));
  agy.emit(updateOf({ sessionUpdate: "tool_call", status: "in_progress", ...RUN }));
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"));
  prompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => emitted.some((line) => line.type === "result"));
  const row = emitted.find((line) => line.subtype === "task_started")?.task_id ?? "";
  const over = (): void =>
    agy.emit(updateOf({ sessionUpdate: "tool_call_update", status: "completed", ...RUN }));
  const stop = (requestId: string): void =>
    stdin.push(
      controlLine(
        requestId,
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", row],
        ]),
      ),
    );
  await check({ agy, emitted, logs, stop, over });
  over();
  await waitUntil(() => emitted.some((line) => line.subtype === "task_notification"));
  stdin.end();
  await running;
  return emitted;
}

const AT_ONCE_MS = 20;
const LONG_MS = 60_000;

function actsOf(agy: FakeAgy): readonly JsonRecord[] {
  return agy.calls.filter((call) => call.method === "act").map((call) => call.params);
}

test("a workflow outlives its turn, and after a Stop agy has not made in time its row is listed again, until agy reports the end", async () => {
  const stream = await whileRunning(AT_ONCE_MS, async ({ agy, emitted, logs, stop }) => {
    expect(emitted.some((line) => line.subtype === "task_notification")).toBe(false);
    stop("stop-1");
    await waitUntil(() => findControlReply(emitted, "stop-1") !== undefined);
    expect(findControlReply(emitted, "stop-1")).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        ...wireObject([["request_id", "stop-1"]]),
        response: {},
      },
    });
    expect(stopOutcomeIn(logs, "stop-1")).toBe("asked");
    // Desktop ends the row on success: the list after the reply shows it running still.
    const answeredAt = emitted.findIndex((line) => findControlReply([line], "stop-1") !== undefined);
    const row = emitted.find((line) => line.subtype === "task_started")?.task_id;
    expect(listedRowsOf(emitted.slice(answeredAt))).toEqual([String(row)]);
    expect(actsOf(agy)).toEqual([{ text: expect.stringContaining('Action "kill", TaskId "call-1"') }]);
    expect(emitted.some((line) => line.subtype === "task_notification")).toBe(false);
  });
  const rows = stream.filter((line) => String(line.subtype).startsWith("task_"));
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

test("a workflow agy ends while its Stop waits was stopped by it, and a second Stop meanwhile asks agy nothing more", async () => {
  const stream = await whileRunning(LONG_MS, async ({ agy, emitted, stop, over }) => {
    stop("stop-1");
    stop("stop-2");
    await waitUntil(() => actsOf(agy).length > 0, "agy asked to end the run");
    expect(findControlReply(emitted, "stop-1")).toBeUndefined();
    over();
    await waitUntil(() => findControlReply(emitted, "stop-2") !== undefined);
    for (const requestId of ["stop-1", "stop-2"]) {
      expect(findControlReply(emitted, requestId)).toMatchObject({ response: { subtype: "success" } });
    }
    expect(actsOf(agy)).toHaveLength(1);
  });
  // `agy` says once more that the run is over, late: the row has ended, and once.
  expect(stream.filter((line) => line.subtype === "task_notification")).toHaveLength(1);
});
