import { expect, test } from "bun:test";
import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { FakeProgram } from "./_agy-fake-program.ts";
import {
  CHILD,
  COMMAND,
  DONE,
  givenTo,
  leftInBackground,
  leftRunning,
  over,
  planner,
  REPLY_STEP,
  settled,
} from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";
import { WORD_CAME } from "./agy-hand-over-words.policy.ts";

/*
 * A model or an effort chosen while `agy` has work in the background (`agy-hand-over.service.ts`): it is taken there
 * and then, the next message is answered by it, and what ran goes on running and is heard of when it ends.
 */

const CARBON = "gemini-4-carbon";
const NEON = "gemini-4-neon";
const COMMAND_STEP = 2;
const TASK = "task-2";
const WORD_STEP = 5;
const LATER_STEP = 6;
const LATER_REPLY_STEP = 7;
const LATER_TASK = "task-6";

function programAt(agy: AgyWorld, index: number): FakeProgram {
  const program = agy.programs[index];
  if (program === undefined) {
    throw new Error(`agy was not started ${index + 1} times`);
  }
  return program;
}

/** The process at `index` writes a line, whichever is the newest. */
async function sayFrom(agy: AgyWorld, index: number, record: ReturnType<typeof over>): Promise<void> {
  programAt(agy, index).write(record);
  await agy.pipe.chain;
  await settled();
}

/** The newest `agy` read the message that the task ended. */
const readEnd = (task: string): WakeupTranscriptStep => ({
  kind: "wakeup_message",
  stepIndex: WORD_STEP,
  sender: task,
  taskId: task,
  status: "completed",
  summary: "",
});

/** A command left running, and another model chosen: the conversation is with a second `agy`, given `text`. */
async function handedOver(text: string): Promise<AgyWorld> {
  const { agy } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  agy.give(text);
  await settled();
  return agy;
}

test("a model chosen while a command runs answers the next message, and the command goes on", async () => {
  const agy = await handedOver("and now?");
  expect(programAt(agy, 1)).toMatchObject({ conversation: ROOT, settings: { model: CARBON } });
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
});

test("an effort chosen while a command runs is taken in the same way", async () => {
  const { agy } = await leftRunning();
  agy.pipe.configure({ effort: "low" });
  agy.give("and now?");
  await settled();
  expect(programAt(agy, 1).settings.effort).toBe("low");
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
});

test("the new agy is told what still runs, since agy itself says that all of it was stopped", async () => {
  const agy = await handedOver("and now?");
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).toContain(TASK);
});

test("the settings agy already runs under leave the conversation where it is", async () => {
  const { agy, held } = await leftRunning();
  agy.pipe.configure({});
  agy.give("go on");
  await settled();
  expect(agy.programs).toHaveLength(1);
  expect(held.reply?.decision).toBe("continue");
});

test("a model chosen in the middle of a turn holds once that turn leaves its command running", async () => {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "start the server" });
  await agy.hook("PreToolUse", { call: COMMAND, step: COMMAND_STEP });
  agy.pipe.configure({ model: CARBON });
  expect(agy.programs).toHaveLength(1);
  agy.unread.push(leftInBackground(COMMAND_STEP, TASK), planner(REPLY_STEP, "Started."));
  await agy.hook("Stop");
  expect((await turn).kind).toBe("done");
  agy.give("and now?");
  await settled();
  expect(programAt(agy, 1).settings.model).toBe(CARBON);
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
});

/** A turn that left a command running, a model chosen in it, and a message sent before `agy` said that it would stop. */
async function sentBeforeStop(): Promise<{ readonly agy: AgyWorld; readonly turn: Promise<unknown> }> {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "start the server" });
  await agy.hook("PreToolUse", { call: COMMAND, step: COMMAND_STEP });
  agy.unread.push(leftInBackground(COMMAND_STEP, TASK), planner(REPLY_STEP, "Started."));
  await agy.hook("PreInvocation");
  agy.pipe.configure({ model: CARBON });
  agy.give("and now?");
  return { agy, turn };
}

test("a message sent before agy stops, after a model was chosen, is answered by that model", async () => {
  const { agy, turn } = await sentBeforeStop();
  const stop = await agy.hook("Stop");
  await settled();
  expect(stop.reply).toBeUndefined();
  expect(programAt(agy, 0)).toMatchObject({
    said: ["start the server"],
    isInterrupted: false,
    isKilled: false,
  });
  expect(programAt(agy, 1)).toMatchObject({ settings: { model: CARBON }, said: ["and now?"] });
  await agy.say(DONE);
  expect(await turn).toMatchObject({ kind: "done" });
});

test("the same holds when the command ended first: the new agy reads its end with the message", async () => {
  const { agy } = await sentBeforeStop();
  await sayFrom(agy, 0, over(COMMAND_STEP));
  await agy.hook("Stop");
  await settled();
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
  agy.pipe.step(readEnd(TASK));
  await agy.say(DONE);
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
  expect(programAt(agy, 0).isKilled).toBe(true);
});

test("the same holds with nothing left running, and one agy follows the other", async () => {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  agy.give("say hello");
  await agy.hook("PreInvocation");
  agy.pipe.configure({ model: CARBON });
  agy.give("and now?");
  await agy.hook("Stop", { isIdle: true });
  await agy.say(DONE);
  await settled();
  expect(programAt(agy, 0)).toMatchObject({ said: ["say hello"], isInterrupted: true });
  expect(programAt(agy, 1)).toMatchObject({ settings: { model: CARBON }, said: ["and now?"] });
});

test("the new agy goes on by itself when the command ends, and the old one is ended once that was read", async () => {
  const { agy } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  await sayFrom(agy, 0, over(COMMAND_STEP));
  expect(programAt(agy, 1).said).toEqual([WORD_CAME]);
  await agy.say(DONE);
  expect(programAt(agy, 0).isKilled).toBe(true);
  expect(agy.losses).toBe(0);
});

test("the end of a command the new agy reads while it works is not brought up a second time", async () => {
  const agy = await handedOver("and now?");
  await sayFrom(agy, 0, over(COMMAND_STEP));
  agy.pipe.step(readEnd(TASK));
  await agy.say(DONE);
  await settled();
  expect(givenTo(agy)).toEqual(["start the server", "and now?"]);
  expect(programAt(agy, 0).isKilled).toBe(true);
});

test("the end of a command that comes too late for the turn begins the next one", async () => {
  const agy = await handedOver("and now?");
  await sayFrom(agy, 0, over(COMMAND_STEP));
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
  await agy.say(DONE);
  await settled();
  expect(programAt(agy, 1).said).toEqual(["and now?", WORD_CAME]);
});

test("a word that is never read brings the new agy back once, not for ever", async () => {
  const agy = await handedOver("and now?");
  await sayFrom(agy, 0, over(COMMAND_STEP));
  await agy.say(DONE);
  await agy.say(DONE);
  await agy.say(DONE);
  await settled();
  expect(programAt(agy, 1).said).toEqual(["and now?", WORD_CAME]);
});

test("a stop ends the new agy's turn, and neither the command nor the process that runs it", async () => {
  const { agy } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  const turn = agy.pipe.send({ text: "write a poem" });
  await settled();
  await agy.pipe.stop();
  expect((await turn).kind).toBe("stopped");
  expect(programAt(agy, 1).isInterrupted).toBe(true);
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
  agy.give("go on");
  await settled();
  expect(programAt(agy, 2)).toMatchObject({ conversation: ROOT, said: ["go on"] });
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).toContain(TASK);
});

test("a second change leaves both commands running, each heard of when it ends", async () => {
  const agy = await handedOver("start another");
  await agy.hook("PreInvocation");
  await agy.hook("PreToolUse", { call: { ...COMMAND, id: "call-6" }, step: LATER_STEP });
  agy.unread.push(leftInBackground(LATER_STEP, LATER_TASK), planner(LATER_REPLY_STEP, "Started."));
  await agy.hook("Stop");
  agy.pipe.configure({ model: NEON });
  agy.give("and now?");
  await settled();
  expect(programAt(agy, 2).settings.model).toBe(NEON);
  const told = JSON.stringify((await agy.hook("PreInvocation")).reply);
  expect([told.includes(TASK), told.includes(LATER_TASK)]).toEqual([true, true]);
  expect(agy.programs.some((program) => program.isKilled || program.isInterrupted)).toBe(false);

  await sayFrom(agy, 1, over(LATER_STEP));
  await agy.say(DONE);
  await settled();
  expect(programAt(agy, 2).said).toEqual(["and now?", WORD_CAME]);
  await agy.say(DONE);
  expect([programAt(agy, 0).isKilled, programAt(agy, 1).isKilled]).toEqual([false, true]);
});

test("a subagent goes on across the change: its calls are asked about, and its report is brought up", async () => {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  await agy.hook("Stop");
  agy.pipe.configure({ model: CARBON });

  // No other `agy` runs yet, and the subagent's call is asked about all the same.
  const call = await agy.hook("PreToolUse", { conversation: CHILD, call: COMMAND, step: 1 });
  expect(agy.events.at(-1)).toMatchObject({ kind: "ask", subagent: CHILD });
  agy.give("write a poem");
  await settled();
  await agy.pipe.stop();
  agy.pipe.decide(COMMAND.id, { kind: "allow" });
  expect(call.reply).toEqual({ decision: "allow" });

  const input = wireObject([["Recipient", ROOT]]);
  const report = { id: "sub-call", name: "send_message", input };
  await agy.hook("PreToolUse", { conversation: CHILD, call: report, step: 2 });
  await settled();
  expect(agy.programs.at(-1)?.said).toEqual([WORD_CAME]);
  expect(programAt(agy, 0).isKilled).toBe(false);
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  expect(programAt(agy, 0).isKilled).toBe(true);
});

test("a subagent of the old agy can still be stopped", async () => {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  await agy.hook("Stop");
  agy.pipe.configure({ model: CARBON });
  expect(agy.pipe.handOver.stopSubagent(CHILD)).toBe(true);
  expect((await agy.hook("PreToolUse", { conversation: CHILD, call: COMMAND, step: 1 })).reply).toMatchObject(
    { decision: "deny" },
  );
});

test("an old agy that dies does not lose the conversation, which is told what may have ended with it", async () => {
  const { agy } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  programAt(agy, 0).close();
  await settled();
  expect(agy.losses).toBe(0);
  agy.give("and now?");
  await settled();
  const told = JSON.stringify((await agy.hook("PreInvocation")).reply);
  expect(told).toContain("ended unexpectedly");
  expect(told).toContain(TASK);
});

test("closing the session ends every agy it has", async () => {
  const agy = await handedOver("and now?");
  agy.pipe.close();
  await Promise.all(agy.programs.map((program) => program.exited));
  expect(agy.programs).toHaveLength(2);
});
