import { updateEnvelope } from "./_acp-fake.ts";
import type { SteerWorld } from "./_acp-steer-scene.ts";
import { wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * `agy` (1.5.32) running commands in the background inside a person's turn, told on its two channels: its
 * transcript, in lines of the shape it writes (`step_index`, `source`, `type`, `status`, and for a command it sent to
 * the background the task id, `Task Description:` and `Task logs are available at:` lines), and its ACP stream. The
 * two come in any order: the transcript may say a command went to the background seconds before the ACP `tool_call`
 * announces it. The commands are made up.
 */

const CONVERSATION = "5b0e9d7a-3c1f-4e62-9a8d-7f2c6b1e4a90";
const CREATED_AT = "2026-12-16T10:00:00Z";
/** The first step a scene's transcript writes: the steps before it are the conversation's earlier ones. */
const FIRST_STEP = 3;

/** The task `agy` makes of the command whose result it writes at `step`. */
function taskOf(step: number): string {
  return `${CONVERSATION}/task-${step}`;
}

function lineOf(step: number, fields: readonly (readonly [string, unknown])[]): string {
  return JSON.stringify(Object.fromEntries([["step_index", step], ["created_at", CREATED_AT], ...fields]));
}

/** `agy`'s transcript of the turn, each line numbered as `agy` numbers its steps. */
interface TranscriptLines {
  /** The task the next command `agy` sends to the background becomes: its result is the next step. */
  nextTask(): string;
  /** `agy` read the person's message, whose text is `content`. */
  read(content: string): string;
  /** A step that calls `commands`. */
  plan(commands: readonly string[]): string;
  /** The result of a command `agy` sent to the background: it is still running. */
  background(command: string): string;
  /** The result of a command that ran in the foreground and finished with `output`. */
  finish(output: string): string;
  /** `agy`'s reply: a step with no calls. */
  reply(text: string): string;
}

function planLine(step: number, commands: readonly string[]): string {
  const calls = commands.map((command) =>
    wireObject([
      ["name", "run_command"],
      ["args", wireObject([["CommandLine", command]])],
    ]),
  );
  return lineOf(step, [
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", "DONE"],
    ["thinking", "Running the commands."],
    ["content", ""],
    ["tool_calls", calls],
  ]);
}

function backgroundLine(step: number, command: string): string {
  const content = [
    "Created At: 2026-12-16T04:00:00-06:00",
    `Tool is running as a background task with task id: ${taskOf(step)}`,
    `Task Description: ${command}`,
    `Task logs are available at: file:///tmp/agy/${CONVERSATION}/.system_generated/tasks/task-${step}.log`,
    "YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work (if any) " +
      "or, B) simply update the user with a short message and end the turn.",
  ].join("\n");
  return lineOf(step, [
    ["source", "MODEL"],
    ["type", "GENERIC"],
    ["status", "RUNNING"],
    ["content", content],
  ]);
}

/** A line of one of `agy`'s own kinds, done, that says `content`. */
function doneLine(
  step: number,
  kind: { readonly source: string; readonly type: string },
  content: string,
): string {
  return lineOf(step, [
    ["source", kind.source],
    ["type", kind.type],
    ["status", "DONE"],
    ["content", content],
  ]);
}

function transcriptLines(): TranscriptLines {
  const steps = { last: FIRST_STEP };
  const next = (): number => {
    steps.last += 1;
    return steps.last;
  };
  return {
    nextTask: (): string => taskOf(steps.last + 1),
    read: (content: string): string =>
      doneLine(next(), { source: "USER_EXPLICIT", type: "USER_INPUT" }, content),
    plan: (commands: readonly string[]): string => planLine(next(), commands),
    background: (command: string): string => backgroundLine(next(), command),
    finish: (output: string): string => doneLine(next(), { source: "MODEL", type: "GENERIC" }, output),
    reply: (text: string): string => doneLine(next(), { source: "MODEL", type: "PLANNER_RESPONSE" }, text),
  };
}

/** The step a transcript line is read as, as the watcher reads it from the file. */
function stepOf(line: string): WakeupTranscriptStep {
  const [step] = parseWakeupStepsFromChunk(line);
  if (step === undefined) {
    throw new Error("the line is no transcript step");
  }
  return step;
}

/** The transcript shows `line`, and the translator has read it. */
function written(world: SteerWorld, line: string): void {
  world.wakeup.emit(stepOf(line));
}

/** `agy` announces a command over ACP. */
function announcement(callId: string, command: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    title: "run_command",
    kind: "execute",
    rawInput: wireObject([["CommandLine", command]]),
  });
}

/** `agy` answers a command over ACP: it finished, with `output`. */
function answer(callId: string, output: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "completed",
    rawOutput: output,
  });
}

/** `agy` announces a command over ACP, and Desktop is shown its card. */
async function announced(world: SteerWorld, callId: string, command: string): Promise<void> {
  world.agy.emit(announcement(callId, command));
  await waitUntil(() => wasDrawn(world, `"id":"${callId}"`), `the card of ${callId}`);
}

/** `agy` answers a command over ACP: it finished, with `output`. */
function answered(world: SteerWorld, callId: string, output: string): void {
  world.agy.emit(answer(callId, output));
}

/** `agy` streams its reply over ACP and then writes it to its transcript. */
async function replied(world: SteerWorld, lines: TranscriptLines, text: string): Promise<void> {
  world.agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  await waitUntil(() => wasDrawn(world, text), "the reply drawn");
  written(world, lines.reply(text));
}

/** Every answer Desktop was shown for the card of `callId`, in order. */
function answersTo(emitted: readonly JsonRecord[], callId: string): readonly string[] {
  return emitted
    .filter((line) => line.type === "user" && JSON.stringify(line).includes(`"tool_use_id":"${callId}"`))
    .map((line) => JSON.stringify(line));
}

function resultsOf(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted.filter((line) => line.type === "result");
}

export type { TranscriptLines };
export {
  announced,
  announcement,
  answer,
  answered,
  answersTo,
  CONVERSATION,
  replied,
  resultsOf,
  transcriptLines,
  written,
};
