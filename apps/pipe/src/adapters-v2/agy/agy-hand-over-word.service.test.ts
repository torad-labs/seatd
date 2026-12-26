import { expect, test } from "bun:test";
import {
  CARBON,
  COMMAND_STEP,
  ends,
  handedOver,
  LATER_REPLY_STEP,
  LATER_STEP,
  LATER_TASK,
  NEON,
  programAt,
  QUIET,
  sayFrom,
  TASK,
} from "./_agy-hand-over-scene.ts";
import {
  CHILD,
  COMMAND,
  DONE,
  givenTo,
  leftInBackground,
  leftRunning,
  over,
  planner,
  settled,
} from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";
import { WORD_CAME } from "./agy-hand-over-words.policy.ts";

/*
 * What ends in an `agy` that left the conversation (`agy-hand-over.service.ts`): the `agy` that has it is woken once
 * the word of it lies in the conversation's folder, and what is left with nothing to run is ended.
 */

test("the new agy goes on by itself once the command's word is there, and the old one is ended later", async () => {
  const { agy } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  await sayFrom(agy, 0, over(COMMAND_STEP));
  await agy.look();
  // The command is over, and its word is still being written.
  expect(agy.programs).toHaveLength(1);
  agy.words = [{ id: "word", sender: TASK, content: "Check the build." }];
  await agy.look();
  await settled();
  expect(programAt(agy, 1).said).toEqual([WORD_CAME]);
  expect(programAt(agy, 0).isKilled).toBe(false);
  agy.words = [];
  await agy.say(DONE);
  await agy.look(QUIET);
  expect(programAt(agy, 0).isKilled).toBe(true);
  expect(agy.losses).toBe(0);
});

test("an old agy with a command running is kept, however long that takes", async () => {
  const agy = await handedOver("and now?");
  await agy.say(DONE);
  await agy.look(QUIET * 2);
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
});

test("the end of a command the new agy reads while it works is not brought up a second time", async () => {
  const agy = await handedOver("and now?");
  await ends(agy, 0, COMMAND_STEP, TASK);
  await agy.look();
  agy.words = [];
  await agy.say(DONE);
  await agy.look(QUIET);
  expect(givenTo(agy)).toEqual(["start the server", "and now?"]);
});

test("the end of a command that comes too late for the turn begins the next one, and only one", async () => {
  const agy = await handedOver("and now?");
  await ends(agy, 0, COMMAND_STEP, TASK);
  await agy.look();
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
  await agy.say(DONE);
  await agy.look();
  expect(programAt(agy, 1).said).toEqual(["and now?", WORD_CAME]);
  // It never reads the word, and is not woken for it for ever.
  await agy.say(DONE);
  await agy.look(QUIET);
  expect(programAt(agy, 1).said).toEqual(["and now?", WORD_CAME]);
});

test("the end of a command is brought up after a turn that was stopped", async () => {
  const agy = await handedOver("write a poem");
  await ends(agy, 0, COMMAND_STEP, TASK);
  await agy.look();
  await agy.pipe.stop();
  await agy.look();
  await settled();
  expect(programAt(agy, 2)).toMatchObject({ conversation: ROOT, said: [WORD_CAME] });
});

test("the new agy waiting on its own command goes on with the word of the old one's", async () => {
  const agy = await handedOver("start another");
  await agy.hook("PreToolUse", { call: { ...COMMAND, id: "call-6" }, step: LATER_STEP });
  agy.unread.push(leftInBackground(LATER_STEP, LATER_TASK), planner(LATER_REPLY_STEP, "Started."));
  const held = await agy.hook("Stop");
  await agy.look();
  expect(held.reply).toBeUndefined();
  await ends(agy, 0, COMMAND_STEP, TASK);
  await agy.look();
  expect(held.reply?.decision).toBe("continue");
});

test("the end of a later command is brought up though the pipe holds it back behind an earlier one", async () => {
  const { agy } = await leftRunning();
  agy.pipe.step(leftInBackground(LATER_STEP, LATER_TASK));
  agy.pipe.configure({ model: CARBON });
  agy.words = [{ id: "later", sender: LATER_TASK, content: `Task id "${LATER_TASK}" finished.` }];
  await agy.look();
  await settled();
  expect(programAt(agy, 1).said).toEqual([WORD_CAME]);
  expect(programAt(agy, 0).isKilled).toBe(false);
  // Its word is its end, though the old agy has yet to say so: only the earlier one still runs.
  const told = JSON.stringify((await agy.hook("PreInvocation")).reply);
  expect([told.includes(TASK), told.includes(LATER_TASK)]).toEqual([true, false]);
  // The old agy says it at last: nothing is brought up a second time.
  await sayFrom(agy, 0, over(COMMAND_STEP));
  await sayFrom(agy, 0, over(LATER_STEP));
  agy.words = [];
  await agy.say(DONE);
  await agy.look(QUIET);
  expect(programAt(agy, 1).said).toEqual([WORD_CAME]);
  expect(programAt(agy, 0).isKilled).toBe(true);
});

test("a subagent that wrote to the conversation still runs, and the next agy is told so", async () => {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  await agy.hook("Stop");
  agy.pipe.configure({ model: CARBON });
  agy.words = [{ id: "report", sender: CHILD, content: "Half of it is done." }];
  await agy.look();
  await settled();
  expect(programAt(agy, 1).said).toEqual([WORD_CAME]);
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).toContain(CHILD);
});

test("a new agy that gives up the turn a word began does not take the conversation, or the old one, with it", async () => {
  const { agy } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  await sayFrom(agy, 0, over(COMMAND_STEP));
  agy.words = [{ id: "word", sender: TASK, content: "Check the build." }];
  await agy.look();
  await settled();
  await agy.say({ event: "result", result: { status: "ERROR", error: "over quota" } });
  programAt(agy, 1).close();
  await settled();
  expect(agy.losses).toBe(0);
  expect(agy.said()).toContain("over quota");
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
});

test("a new agy that does not start for a word says why, once", async () => {
  const { agy } = await leftRunning();
  agy.pipe.runner.deps.start = (): never => {
    throw new Error("not signed in");
  };
  agy.pipe.configure({ model: CARBON });
  await sayFrom(agy, 0, over(COMMAND_STEP));
  agy.words = [{ id: "word", sender: TASK, content: "Check the build." }];
  await agy.look(QUIET);
  expect(agy.said().split("not signed in")).toHaveLength(2);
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

  await ends(agy, 1, LATER_STEP, LATER_TASK);
  await agy.say(DONE);
  await agy.look();
  expect(programAt(agy, 2).said).toEqual(["and now?", WORD_CAME]);
  agy.words = [];
  await agy.say(DONE);
  await agy.look(QUIET);
  expect([programAt(agy, 0).isKilled, programAt(agy, 1).isKilled]).toEqual([false, true]);
});

test("a subagent that ends with no report is heard of by the message agy writes of it", async () => {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  await agy.hook("Stop");
  agy.pipe.configure({ model: CARBON });
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  await agy.look();
  expect(programAt(agy, 0).isKilled).toBe(false);
  agy.words = [{ id: "idle", sender: "system", content: `Subagent ${CHILD} has gone idle.` }];
  await agy.look();
  await settled();
  expect(programAt(agy, 1).said).toEqual([WORD_CAME]);
});

test("an old agy that dies does not lose the conversation, which hears of it there and then", async () => {
  const { agy, held } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  programAt(agy, 0).close();
  await settled();
  // The hook it waited in ends with it.
  expect(held.reply).toEqual({ decision: "" });
  await agy.look();
  await settled();
  expect(agy.losses).toBe(0);
  expect(programAt(agy, 1).said).toEqual([WORD_CAME]);
  const told = JSON.stringify((await agy.hook("PreInvocation")).reply);
  expect(told).toContain("ended unexpectedly");
  expect(told).toContain(TASK);
});
