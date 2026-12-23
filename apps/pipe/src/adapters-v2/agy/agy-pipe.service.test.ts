import { expect, test } from "bun:test";
import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { arrayField, isJsonRecord, wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";
import type { AgyAnswer } from "./agy-pipe.types.ts";

/* The driver of `agy`'s own pipe (`agy-pipe.service.ts`). */

const CHILD = "conversation-2";
const CHECKPOINT_STEP = 9;
const REPLY_STEP = 3;
const EDITED = wireObject([["CommandLine", "ls -a"]]);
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
const leftInBackground = (stepIndex: number, task: string): WakeupTranscriptStep => ({
  kind: "tool_result",
  stepIndex,
  status: "RUNNING",
  content: "running",
  backgroundTaskId: task,
  backgroundDescription: undefined,
});

/** A turn that left a command running in the background and is over but for it. */
async function leftRunning(): Promise<{
  readonly agy: AgyWorld;
  readonly held: { reply: JsonRecord | undefined };
  readonly answer: AgyAnswer;
}> {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send("start the server");
  await agy.hook("PreInvocation");
  await agy.hook("PreToolUse", { call: COMMAND, step: 2 });
  agy.pipe.asks.decide("call-1", { kind: "allow" });
  agy.unread.push(leftInBackground(2, "task-2"), planner(REPLY_STEP, "Started."));
  const held = await agy.hook("Stop");
  return { agy, held, answer: await turn };
}

test("a reply is told as it is written, and once", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send("hello");
  await agy.say(text(1, "Hi "));
  await agy.say(text(1, "there."));
  agy.unread.push(planner(1, "Hi there."));
  await agy.say(DONE);
  expect((await turn).kind).toBe("done");
  expect(agy.programs[0]?.said).toEqual(["hello"]);
  expect(agy.words()).toBe("Hi there.");
});

test("a call waits for leave, after the thinking that led to it", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("list them");
  agy.unread.push(planner(1, "", "Which folder?"));
  const run = await agy.hook("PreToolUse", { call: COMMAND, step: 2 });
  expect(agy.events.map((event) => event.kind)).toEqual(["thinking", "call", "ask"]);
  expect(run.reply).toBeUndefined();
  agy.pipe.asks.decide("call-1", { kind: "allow", input: EDITED });
  expect(run.reply).toEqual({ decision: "allow", overwrite: EDITED });
});

test("a message sent while agy works goes in before its next model call", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("first");
  agy.give("second");
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "second" }] });
  expect(agy.programs[0]?.said).toEqual(["first"]);
});

test("a message sent after the turn's last hook is the next one given", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("first");
  await agy.hook("Stop", { isIdle: true });
  agy.give("second");
  await agy.say(DONE);
  expect(agy.programs[0]?.said).toEqual(["first", "second"]);
});

test("a turn ends while its background command runs, and the next message goes in at once", async () => {
  const { agy, held, answer } = await leftRunning();
  expect(answer.kind).toBe("done");
  expect(held.reply).toBeUndefined();
  agy.give("what is 2+2?");
  expect(held.reply?.decision).toBe("continue");
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "what is 2+2?" }] });
});

test("agy goes on by itself once its background command ends", async () => {
  const { agy, held } = await leftRunning();
  await agy.say(over(2));
  expect(held.reply).toEqual({ decision: "" });
});

test("agy goes on by itself once its subagent is done", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  const held = await agy.hook("Stop");
  expect(held.reply).toBeUndefined();
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  expect(held.reply).toEqual({ decision: "" });
});

test("a stop ends the process, and the next message takes the conversation up again", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send("count to a million");
  await agy.pipe.stop();
  expect((await turn).kind).toBe("stopped");
  expect(agy.programs[0]?.isInterrupted).toBe(true);
  agy.give("go on");
  await agy.pipe.ready?.promise;
  await agy.pipe.chain;
  expect(agy.programs[1]?.conversation).toBe(ROOT);
  expect(agy.programs[1]?.said).toEqual(["go on"]);
});

test("a stop leaves a background command running", async () => {
  const { agy } = await leftRunning();
  const turn = agy.pipe.send("now run the tests");
  await agy.hook("PreInvocation");
  const waiting = await agy.hook("PreToolUse", { call: { ...COMMAND, id: "call-2" }, step: 6 });
  await agy.pipe.stop();
  expect((await turn).kind).toBe("stopped");
  expect(agy.programs[0]?.isInterrupted).toBe(false);
  expect(waiting.reply?.decision).toBe("deny");
  expect(agy.foregroundStops).toBe(1);
  expect((await agy.hook("PostInvocation")).reply).toEqual({ terminationBehavior: "terminate" });
});

test("the instructions are given again after a compaction, and never as the person's words", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.pipe.intake.instruct("Use the tools.");
  agy.give("hello", "earlier talk");
  const first = arrayField((await agy.hook("PreInvocation")).reply, "injectSteps").filter(isJsonRecord);
  expect(first.map((step) => Object.keys(step))).toEqual([["systemMessage"], ["systemMessage"]]);
  expect((await agy.hook("PreInvocation")).reply).toEqual({});
  agy.pipe.step({
    kind: "checkpoint",
    summary: "s",
    isTruncated: false,
    preTokens: 1,
    createdAtMs: undefined,
    stepIndex: CHECKPOINT_STEP,
  });
  const again = (await agy.hook("PreInvocation")).reply?.injectSteps;
  expect(JSON.stringify(again)).toContain("Use the tools.");
  expect(JSON.stringify(again)).not.toContain("earlier talk");
});

test("a new model starts on the same conversation, but not while background work would be lost", async () => {
  const idle = new AgyWorld({ model: "gemini-4-neon" });
  await idle.pipe.open(undefined);
  expect(idle.pipe.configure({ model: "gemini-4-carbon" })).toBe(true);
  idle.give("hello");
  await Bun.sleep(0);
  await idle.pipe.chain;
  expect(idle.programs[1]).toMatchObject({ conversation: ROOT, settings: { model: "gemini-4-carbon" } });
  const { agy } = await leftRunning();
  expect(agy.pipe.configure({ model: "gemini-4-carbon" })).toBe(false);
});

test("an agy that ends by itself loses the turn, and says so", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send("hello");
  agy.programs[0]?.close();
  expect((await turn).kind).toBe("lost");
  expect(agy.losses).toBe(1);
});

test("one subagent is stopped at its next step, and the conversation goes on", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  const held = await agy.hook("Stop");
  expect(agy.pipe.subagents.stop(CHILD)).toBe(true);
  const call = await agy.hook("PreToolUse", { conversation: CHILD, call: COMMAND, step: 1 });
  expect(call.reply?.decision).toBe("deny");
  expect((await agy.hook("PreInvocation", { conversation: CHILD })).reply).toEqual({
    terminationBehavior: "terminate",
  });
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  expect(held.reply).toEqual({ decision: "" });
  expect(agy.pipe.subagents.stop(CHILD)).toBe(false);
});
