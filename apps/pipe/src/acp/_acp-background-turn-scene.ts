import { updateOf } from "./_acp-fake-connection.ts";
import type { SteerWorld } from "./_acp-steer-scene.ts";
import { wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * `agy` (1.5.32) running commands in the background inside a person's turn, told on its two channels: its
 * transcript, in lines of the shape it writes (`step_index`, `source`, `type`, `status`, and for a command it sent to
 * the background the task id, `Task Description:` and `Task logs are available at:` lines), and its stream. The
 * two come in any order: the transcript may say a command went to the background seconds before the stream announces
 * it. The commands are made up, and so are the words of a backgrounding result the translator has never seen.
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
  /** A step that calls `commands`, with the text `agy` wrote before its calls, if any. */
  plan(commands: readonly string[], text?: string): string;
  /** A step that sets a schedule whose prompt is `prompt`, recurring when `cron` is given. */
  planSchedule(prompt: string, cron?: string): string;
  /** A step that makes `calls` (`commandCall`, `scheduleCall`), with the text `agy` wrote before them. */
  planCalls(calls: readonly JsonRecord[], text: string): string;
  /** The result of a command `agy` sent to the background: it is still running. */
  background(command: string): string;
  /** The result of a schedule `agy` set, in the words its scheduler uses (`Timer: ...` or `Cron: ...`). */
  scheduled(words: string): string;
  /** A result that says a command still runs, in words the translator has never seen. */
  detached(command: string): string;
  /** The result of a command that ran in the foreground and finished with `output`. */
  finish(output: string): string;
  /** `agy`'s reply: a step with no calls. */
  reply(text: string): string;
}

function plannerLine(step: number, calls: readonly JsonRecord[], text: string): string {
  return lineOf(step, [
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", "DONE"],
    ["thinking", "Running the commands."],
    ["content", text],
    ["tool_calls", calls],
  ]);
}

/** A `run_command` call of `command`, as a step lists it. */
function commandCall(command: string): JsonRecord {
  return wireObject([
    ["name", "run_command"],
    ["args", wireObject([["CommandLine", command]])],
  ]);
}

/** A `schedule` call whose prompt is `prompt`, as a step lists it: a timer, or a cron when `cron` is given. */
function scheduleCall(prompt: string, cron?: string): JsonRecord {
  return wireObject([
    ["name", "schedule"],
    ["args", scheduleArgs(prompt, cron)],
  ]);
}

function planLine(step: number, commands: readonly string[], text: string): string {
  return plannerLine(step, commands.map(commandCall), text);
}

function scheduleArgs(prompt: string, cron: string | undefined): JsonRecord {
  if (cron === undefined) {
    return wireObject([
      ["Prompt", prompt],
      ["DurationSeconds", "240"],
    ]);
  }
  return wireObject([
    ["Prompt", prompt],
    ["CronExpression", cron],
  ]);
}

function runningLine(step: number, content: string): string {
  return lineOf(step, [
    ["source", "MODEL"],
    ["type", "GENERIC"],
    ["status", "RUNNING"],
    ["content", content],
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
  return runningLine(step, content);
}

/** A command still running, told in words no `agy` version this translator knows has used. */
function detachedLine(step: number, command: string): string {
  return runningLine(step, `Detached \`${command}\` as job ${step}; it keeps going after this step.`);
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
    plan: (commands: readonly string[], text = ""): string => planLine(next(), commands, text),
    planSchedule: (prompt: string, cron?: string): string =>
      plannerLine(next(), [scheduleCall(prompt, cron)], ""),
    planCalls: (calls: readonly JsonRecord[], text: string): string => plannerLine(next(), calls, text),
    background: (command: string): string => backgroundLine(next(), command),
    scheduled: (words: string): string => backgroundLine(next(), words),
    detached: (command: string): string => detachedLine(next(), command),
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

/** `agy` announces a command on its stream. */
function announcement(callId: string, command: string): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    title: "run_command",
    kind: "execute",
    rawInput: wireObject([["CommandLine", command]]),
  });
}

/** `agy` answers a command on its stream: it finished, with `output`. */
function answer(callId: string, output: string): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "completed",
    rawOutput: output,
  });
}

/** `agy` announces a `schedule` call on its stream whose prompt is `prompt`, recurring when `cron` is given. */
function scheduleAnnouncement(callId: string, prompt: string, cron?: string): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    name: "schedule",
    title: "schedule",
    kind: "other",
    rawInput: scheduleArgs(prompt, cron),
  });
}

/** `agy` announces a command on its stream, and Desktop is shown its card. */
async function announced(world: SteerWorld, callId: string, command: string): Promise<void> {
  world.agy.emit(announcement(callId, command));
  await waitUntil(() => wasDrawn(world, `"id":"${callId}"`), `the card of ${callId}`);
}

/** `agy` answers a command on its stream: it finished, with `output`. */
function answered(world: SteerWorld, callId: string, output: string): void {
  world.agy.emit(answer(callId, output));
}

/** `agy` streams its reply and then writes it to its transcript. */
async function replied(world: SteerWorld, lines: TranscriptLines, text: string): Promise<void> {
  world.agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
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
  commandCall,
  replied,
  resultsOf,
  scheduleAnnouncement,
  scheduleCall,
  transcriptLines,
  written,
};
