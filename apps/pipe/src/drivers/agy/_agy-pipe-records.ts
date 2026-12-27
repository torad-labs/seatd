import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AgyWorld } from "./_agy-pipe-world.ts";
import type { AgyAnswer } from "./agy-pipe.types.ts";

/* What `agy` writes on its pipe and in its transcript, for the tests of its driver. */

const CHILD = "conversation-2";
const REPLY_STEP = 3;
const COMMAND = {
  id: "call-1",
  name: "run_command",
  input: wireObject([["CommandLine", "ls"]]),
};
const update = (fields: readonly (readonly [string, string | number])[]): JsonRecord =>
  wireObject([
    ["event", "step_update"],
    ["step_update", wireObject(fields)],
  ]);
const text = (step: number, delta: string): JsonRecord =>
  update([
    ["step_index", step],
    ["state", "ACTIVE"],
    ["step_type", "agent_response"],
    ["text_delta", delta],
  ]);
/** The end of a reply's step, with the line break `agy` prints after each reply. */
const replied = (step: number, delta = ""): JsonRecord =>
  update([
    ["step_index", step],
    ["state", "DONE"],
    ["step_type", "agent_response"],
    ["text_delta", `${delta}\n`],
  ]);
const over = (step: number): JsonRecord =>
  update([
    ["step_index", step],
    ["state", "DONE"],
    ["step_type", "tool"],
  ]);
const DONE = { event: "result", result: { status: "SUCCESS" } };
const planner = (stepIndex: number, content: string, thinking = ""): WakeupTranscriptStep => ({
  kind: "planner",
  stepIndex,
  content,
  thinking,
  toolCalls: [],
  usage: undefined,
});
const leftInBackground = (
  stepIndex: number,
  task: string,
): Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }> => ({
  kind: "tool_result",
  stepIndex,
  status: "RUNNING",
  content: "running",
  backgroundTaskId: task,
  backgroundDescription: undefined,
});

const COMPACTED: WakeupTranscriptStep = {
  kind: "checkpoint",
  summary: "s",
  isTruncated: false,
  preTokens: 1,
  createdAtMs: undefined,
  stepIndex: 9,
};

/** A turn that left a command running in the background and is over but for it; `log` as `AgyWorld` takes it. */
async function leftRunning(log?: (line: string) => void): Promise<{
  readonly agy: AgyWorld;
  readonly held: { reply: JsonRecord | undefined };
  readonly answer: AgyAnswer;
}> {
  const agy = new AgyWorld({}, log);
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "start the server" });
  await agy.hook("PreInvocation");
  await agy.hook("PreToolUse", { call: COMMAND, step: 2 });
  agy.pipe.decide("call-1", { kind: "allow" });
  agy.unread.push(leftInBackground(2, "task-2"), planner(REPLY_STEP, "Started."));
  const held = await agy.hook("Stop");
  return { agy, held, answer: await turn };
}

/** A turn that left a command running in the background and goes on. */
async function goingOnBesideCommand(): Promise<{
  readonly agy: AgyWorld;
  readonly turn: Promise<AgyAnswer>;
}> {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "start the server, then run the tests" });
  await agy.hook("PreInvocation");
  await agy.hook("PreToolUse", { call: COMMAND, step: 2 });
  agy.pipe.decide("call-1", { kind: "allow" });
  agy.unread.push(leftInBackground(2, "task-2"));
  await agy.pipe.deps.readTranscript();
  return { agy, turn };
}

/** What every process was given, in order. */
const givenTo = (agy: AgyWorld): readonly string[] => agy.programs.flatMap((program) => program.said);

/** Once what is under way has been taken in. */
const settled = (): Promise<void> => Bun.sleep(1);

export {
  CHILD,
  COMMAND,
  COMPACTED,
  DONE,
  givenTo,
  goingOnBesideCommand,
  leftInBackground,
  leftRunning,
  over,
  planner,
  REPLY_STEP,
  replied,
  settled,
  text,
};
