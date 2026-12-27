import { expect, test } from "bun:test";
import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import { CHILD, leftInBackground, leftRunning, over, planner, settled } from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";

/*
 * What `agy` leaves running in the background (`agy-background.service.ts`). Its `Stop` hook waits meanwhile, which
 * is how a message reaches it, and is let go as soon as `agy` has word to read, never before.
 */

const GOES_ON = { decision: "" };
const LATER = { id: "call-2", name: "run_command", input: wireObject([["CommandLine", "make"]]) };
const SERVER_STEP = 2;
const BUILD_STEP = 3;
const REPLY_STEP = 4;
const NEXT_STEP = 5;
const LAST_STEP = 6;
const SERVER = "conversation-1/task-2";
const BUILD = "conversation-1/task-3";
const HELPER = "5f0c6a52-0000-4000-8000-000000000001";

/** `agy` read a message that the task is over, or one a subagent sent. */
function read(from: string, step: number): WakeupTranscriptStep {
  if (from === HELPER) {
    return {
      kind: "wakeup_message",
      stepIndex: step,
      sender: from,
      taskId: undefined,
      status: "completed",
      summary: "",
    };
  }
  return {
    kind: "wakeup_message",
    stepIndex: step,
    sender: from,
    taskId: from,
    status: "completed",
    summary: "",
  };
}

/** A server left running, then a build beside it, whose end the test tells. */
async function twoRunning(): Promise<{
  readonly agy: AgyWorld;
  readonly build: PromiseWithResolvers<boolean>;
}> {
  const agy = new AgyWorld();
  const build = Promise.withResolvers<boolean>();
  agy.commands.set(LATER.id, build);
  await agy.pipe.open(undefined);
  agy.give("start the server, then build");
  await agy.hook("PreToolUse", { call: { ...LATER, id: "call-1" }, step: SERVER_STEP });
  await agy.hook("PreToolUse", { call: LATER, step: BUILD_STEP });
  agy.unread.push(
    leftInBackground(SERVER_STEP, SERVER),
    leftInBackground(BUILD_STEP, BUILD),
    planner(REPLY_STEP, "Started."),
  );
  return { agy, build };
}

test("agy goes on by itself once its background command ends", async () => {
  const { agy, held } = await leftRunning();
  await agy.say(over(SERVER_STEP));
  expect(held.reply).toEqual(GOES_ON);
});

test("a command that ends while an earlier one still runs lets agy go on, though the pipe says nothing of it", async () => {
  const { agy, build } = await twoRunning();
  const held = await agy.hook("Stop");
  expect(held.reply).toBeUndefined();
  build.resolve(true);
  await settled();
  expect(held.reply).toEqual(GOES_ON);

  // It read that, and the server still runs: it is held again, and the pipe's late word of the build changes nothing.
  agy.unread.push(read(BUILD, NEXT_STEP), planner(LAST_STEP, "Built."));
  const again = await agy.hook("Stop");
  await agy.say(over(BUILD_STEP));
  expect(again.reply).toBeUndefined();
  await agy.say(over(SERVER_STEP));
  expect(again.reply).toEqual(GOES_ON);
});

test("a command that ended just before agy asks to stop is not kept from it", async () => {
  const { agy } = await twoRunning();
  await agy.pipe.deps.readTranscript();
  await agy.say(over(SERVER_STEP));
  expect((await agy.hook("Stop")).reply).toEqual(GOES_ON);
});

test("an end agy has read already does not let it go, so a message still reaches it at once", async () => {
  const { agy } = await twoRunning();
  await agy.pipe.deps.readTranscript();
  await agy.say(over(SERVER_STEP));
  agy.unread.push(read(SERVER, NEXT_STEP), planner(LAST_STEP, "The server is down."));
  const held = await agy.hook("Stop");
  expect(held.reply).toBeUndefined();
  agy.give("start it again");
  await settled();
  expect(held.reply?.decision).toBe("continue");
  expect((await agy.hook("PreInvocation")).reply).toEqual({
    injectSteps: [{ userMessage: "start it again" }],
  });
  expect(agy.programs).toHaveLength(1);
});

test("agy goes on by itself once its subagent is done", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  const held = await agy.hook("Stop");
  expect(held.reply).toBeUndefined();
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  expect(held.reply).toEqual(GOES_ON);
});

test("beside a running command, a subagent's message lets agy go on, and its end with nothing to say does not", async () => {
  const { agy } = await twoRunning();
  const first = await agy.hook("Stop");
  const message = { id: "sub-call", name: "send_message", input: wireObject([["Recipient", ROOT]]) };
  await agy.hook("PreToolUse", { conversation: HELPER, call: message, step: 1 });
  expect(first.reply).toEqual(GOES_ON);

  agy.unread.push(read(HELPER, NEXT_STEP), planner(LAST_STEP, "The helper says hi."));
  const second = await agy.hook("Stop");
  await agy.hook("Stop", { conversation: HELPER, isIdle: true });
  expect(second.reply).toBeUndefined();
});

test("what subagents tell each other does not let agy go", async () => {
  const { agy } = await twoRunning();
  const held = await agy.hook("Stop");
  const message = { id: "sub-call", name: "send_message", input: wireObject([["Recipient", CHILD]]) };
  await agy.hook("PreToolUse", { conversation: HELPER, call: message, step: 1 });
  expect(held.reply).toBeUndefined();
});

test("what an agy that died had left running is not waited for in the next one", async () => {
  const { agy } = await twoRunning();
  await agy.hook("Stop");
  agy.programs[0]?.close();
  await settled();
  agy.give("start again");
  await settled();
  const held = await agy.hook("Stop", { isIdle: true });
  expect(held.reply).toEqual(GOES_ON);
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).not.toContain(SERVER);
});

test("a subagent's calls are told to be over as it takes its next step, ends, or is lost with agy, and not as it calls", async () => {
  const agy = new AgyWorld();
  const oversOf = (): readonly string[] =>
    agy.events.flatMap((event) => {
      if (event.kind === "calls_over") {
        return [event.subagent];
      }
      return [];
    });
  await agy.pipe.open(undefined);
  agy.give("ask two helpers");
  await agy.hook("PreToolUse", { conversation: CHILD, call: LATER, step: 1 });
  await agy.hook("PreToolUse", { conversation: HELPER, call: { ...LATER, id: "call-3" }, step: 1 });
  expect(oversOf()).toEqual([]);
  await agy.hook("PreInvocation", { conversation: CHILD });
  expect(oversOf()).toEqual([CHILD]);
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  expect(oversOf()).toEqual([CHILD, CHILD]);
  agy.programs[0]?.close();
  await settled();
  expect(oversOf()).toEqual([CHILD, CHILD, HELPER]);
});
