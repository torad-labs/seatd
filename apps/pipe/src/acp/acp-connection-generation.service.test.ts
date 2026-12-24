import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * One value names a connection in every diagnostic of it: the one its channel gave it (`AgyConnection.generation`),
 * its translator's own name and which of that translator's connections it is. A stop's line, a task decision's line
 * and the line of an `agy` message that changed no task are written by three parts of the session, and a reader ties
 * them by that value, so none of them may count connections on its own.
 */

/** Not the first connection of anything, so a part that counted for itself would say another value. */
const GENERATION = "00000000000000000000000000000000.7";
const SAYS_GENERATION = / generation=(?<generation>\S+)/u;

/** The connection number each of the session's diagnostic lines of a kind carries. */
function generationsOf(logs: readonly string[], kind: string): readonly string[] {
  return logs
    .filter((line) => line.startsWith(`seatd-pipe: ${kind}`))
    .flatMap((line) => SAYS_GENERATION.exec(line)?.groups?.generation ?? []);
}

test("a stop, a task decision and an agy message that changed no task name their connection by the one number it was given", async () => {
  const turnEnd = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy(async (method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return await turnEnd.promise;
    }
    return { kind: "result", result: {} };
  });
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: { ...agy, connection: { ...agy.connection, generation: GENERATION } },
    wakeupWatch: transcript.port,
  });
  const stdin = createLineStream();
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const running = runAcpSession({ ...harness.deps, log }, stdin.iterable);
  try {
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Go" } });
    await waitUntil(() => agy.calls.some((call) => call.method === "prompt"), "the prompt");
    // A stop of a row that is no task's, and a request to move work to the background when none runs.
    stdin.push(
      controlLine(
        "stop-1",
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", "no-such-row"],
        ]),
      ),
    );
    stdin.push(controlLine("background-1", { subtype: "background_tasks" }));
    await waitUntil(() => findControlReply(harness.emitted, "background-1") !== undefined, "the replies");
    // `agy` reports a task this connection never showed.
    transcript.emit({
      kind: "wakeup_message",
      sender: "conv-1/task-9",
      taskId: "conv-1/task-9",
      status: "completed",
      summary: "Command completed.",
    });
    await waitUntil(() => generationsOf(logs, "an agy message").length > 0, "the message's line");

    expect(generationsOf(logs, "stop_task answered")).toEqual([GENERATION]);
    expect(generationsOf(logs, "task-lifecycle")).toEqual([GENERATION]);
    expect(generationsOf(logs, "an agy message changed no task")).toEqual([GENERATION]);
  } finally {
    turnEnd.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    stdin.end();
    await running;
  }
});
