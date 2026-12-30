import { expect, test } from "bun:test";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { announceLaunchSync } from "../../adapters/host-files/launch-witness-files.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { session, tool } from "../../translators/_desktop-samples.ts";
import { type Exchange, exchange } from "./_owner-exchanges.adapter.ts";
import { panel } from "./_terminal-input.adapter.ts";

const task: string = `${session}/task-1`;
const command = "printf synthetic";
const privateMode = 0o700;
const generic = { type: "GENERIC", source: "MODEL", [wireNames.stepIndex]: 1 };

async function announce(s: Exchange): Promise<void> {
  const answers = s.hook({
    hookEventName: "PreToolUse",
    stepIdx: 1,
    toolCall: { name: "run_command", id: tool, args: { [wireNames.commandLine]: command } },
  });
  const frame = s.frames.at(-1);
  const request = recordField(frame, "request");
  const id = stringField(frame, "request_id");
  if (
    id === undefined ||
    frame?.type !== "control_request" ||
    request?.subtype !== "can_use_tool" ||
    request[wireNames.nativeToolUseId] !== tool
  ) {
    throw new Error("Expected a permission request for the announced tool");
  }
  const dispatch = await s.reply(id, { behavior: "allow", [wireNames.toolUseId]: tool });
  if (dispatch !== "answered" || !Bun.deepEquals(answers, [{ decision: "allow" }])) {
    throw new Error("The launch must have an explicit Desktop approval");
  }

  for (const child of ["names", "launches", "unsignalled"]) {
    fixture.mkdirSync(fixture.join(s.dir, child), { mode: privateMode });
  }
  const token = announceLaunchSync(s.dir, {
    conversationId: session,
    callId: tool,
    names: [tool, task],
    command,
  });
  if (
    fixture.readFileSync(fixture.join(s.dir, "launches", token), "utf8") !== "" ||
    s.wall.queries.actions?.matches(task, tool) !== true ||
    s.frames.some((f) => f.subtype === "task_started")
  ) {
    throw new Error("Expected a launch witness without a task announcement");
  }
}

test("[ELI-07] a launch announcement and a later invocation cannot turn foreground work into a task", () =>
  exchange(async (s) => {
    await announce(s);
    s.hook({ hookEventName: "PreInvocation", stepIdx: 2 });
    expect(s.frames.some((f) => f.subtype === "hook_started")).toBe(true);
    s.append({ ...generic, status: "DONE", content: "synthetic" });
    s.show(panel([]));
    expect(s.frames.filter((f) => f.subtype === "task_started" || f.subtype === "task_notification")).toEqual(
      [],
    );
  }));

test("[ELI-07] an AGY background envelope starts the announced task once", () =>
  exchange(async (s) => {
    await announce(s);
    s.append({
      ...generic,
      status: "RUNNING",
      content: `Created At: now\nTool is running as a background task with task id: ${task}\n`,
    });
    s.show(panel([]));
    s.hook({ hookEventName: "PreInvocation", stepIdx: 2 });
    expect(s.frames.filter((f) => f.subtype === "task_started")).toMatchObject([
      { [wireNames.taskId]: task, [wireNames.nativeToolUseId]: tool },
    ]);
  }));
