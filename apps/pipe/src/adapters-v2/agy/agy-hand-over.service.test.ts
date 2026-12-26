import { expect, test } from "bun:test";
import { wireObject } from "../../acp/acp-json.policy.ts";
import {
  CARBON,
  COMMAND_STEP,
  ends,
  handedOver,
  LATER_REPLY_STEP,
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
  goingOnBesideCommand,
  leftInBackground,
  leftRunning,
  over,
  planner,
  REPLY_STEP,
  settled,
  text,
} from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";
import { WORD_CAME } from "./agy-hand-over-words.policy.ts";

/*
 * A model or an effort chosen while `agy` has work in the background (`agy-hand-over.service.ts`): it is taken there
 * and then, the next message is answered by it, and what ran goes on running.
 */

/** A turn that left a command running, a model chosen in it, and a message sent before `agy` said that it would stop. */
async function sentBeforeStop(): Promise<{ readonly agy: AgyWorld; readonly turn: Promise<unknown> }> {
  const agy = new AgyWorld({ model: NEON });
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "start the server" });
  await agy.hook("PreToolUse", { call: COMMAND, step: COMMAND_STEP });
  agy.pipe.step(leftInBackground(COMMAND_STEP, TASK));
  agy.pipe.step(planner(REPLY_STEP, "Started."));
  await agy.hook("PreInvocation");
  agy.pipe.configure({ model: CARBON });
  agy.give("and now?");
  return { agy, turn };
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

test("folders and turned off servers chosen while a command runs are taken in the same way, once each", async () => {
  const { agy } = await leftRunning();
  const moved = { cwd: "/work/other", folders: ["/data/notes"], serversOff: ["docs"] };
  agy.pipe.configure(moved);
  agy.give("and now?");
  await settled();
  expect(programAt(agy, 1).settings).toMatchObject(moved);
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
  // The same again starts no other.
  agy.pipe.configure({ ...moved, folders: [...moved.folders] });
  await agy.say(DONE);
  agy.give("go on");
  await settled();
  expect(agy.programs).toHaveLength(2);
});

test("the new agy is told what still runs, since agy itself says that all of it was stopped", async () => {
  const agy = await handedOver("and now?");
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).toContain(TASK);
});

test("the settings agy already runs under leave the conversation where it is", async () => {
  const { agy, held } = await leftRunning();
  agy.pipe.configure({});
  await agy.look(QUIET);
  await agy.say(over(COMMAND_STEP));
  expect(agy.programs).toHaveLength(1);
  expect(held.reply).toEqual({ decision: "" });
});

test("a reply is streamed as it is written while a command runs, and the command goes on", async () => {
  const { agy } = await leftRunning();
  const turn = agy.pipe.send({ text: "tell me a story" });
  await settled();
  expect(programAt(agy, 1)).toMatchObject({ conversation: ROOT, said: ["tell me a story"] });
  await agy.say(text(LATER_REPLY_STEP, "Once "));
  expect(agy.said()).toBe("Started.Once ");
  await agy.say(text(LATER_REPLY_STEP, "upon a time"));
  expect(agy.said()).toBe("Started.Once upon a time");
  await agy.say(DONE);
  expect((await turn).kind).toBe("done");
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
});

test("a message sent in a turn that left a command running is answered where the reply is streamed", async () => {
  const { agy, turn } = await goingOnBesideCommand();
  const steered = agy.pipe.send({ text: "do the docs first" });
  // What the old one is in the middle of is over by its next model call, and it makes no other.
  expect((await agy.hook("PreInvocation")).reply).toEqual({ terminationBehavior: "terminate" });
  await agy.hook("Stop");
  await settled();
  expect(programAt(agy, 1).said).toEqual(["do the docs first"]);
  await agy.say(text(LATER_REPLY_STEP, "The docs "));
  expect(agy.said()).toBe("The docs ");
  await agy.say(DONE);
  expect([(await turn).kind, (await steered).kind]).toEqual(["done", "done"]);
  expect(programAt(agy, 0)).toMatchObject({ isInterrupted: false, isKilled: false });
});

test("once the command is over, the next messages stay with the agy that has the conversation", async () => {
  const agy = await handedOver("and now?");
  await agy.say(DONE);
  agy.give("go on");
  await settled();
  expect(agy.programs).toHaveLength(2);
  expect(programAt(agy, 1).said).toEqual(["and now?", "go on"]);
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
  await ends(agy, 0, COMMAND_STEP, TASK);
  await agy.hook("Stop");
  await settled();
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
  agy.words = [];
  await agy.say(DONE);
  await agy.look(QUIET);
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
  expect(programAt(agy, 0).isKilled).toBe(true);
});

test("the old agy, called again before it stops, goes no further, and the message is not lost to it", async () => {
  const { agy } = await sentBeforeStop();
  expect((await agy.hook("PreInvocation")).reply).toEqual({ terminationBehavior: "terminate" });
  await agy.hook("Stop");
  await settled();
  expect(programAt(agy, 0).said).toEqual(["start the server"]);
  expect(programAt(agy, 1).said).toEqual(["and now?"]);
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

  // It is about to report, which nobody can read before its call has run.
  const input = wireObject([["Recipient", ROOT]]);
  const report = { id: "sub-call", name: "send_message", input };
  await agy.hook("PreToolUse", { conversation: CHILD, call: report, step: 2 });
  await agy.look();
  expect(givenTo(agy)).toEqual(["ask a helper", "write a poem"]);
  agy.words = [{ id: "report", sender: CHILD, content: "The parser is fixed." }];
  await agy.look();
  await settled();
  expect(agy.programs.at(-1)?.said).toEqual([WORD_CAME]);
});

test("what a subagent of the old agy starts after the change goes on, though the new agy was stopped", async () => {
  const agy = await handedOver("write a poem");
  await agy.pipe.stop();
  const later = { conversation: CHILD, from: 0 };
  expect((await agy.hook("PreInvocation", later)).reply).toEqual({});
  await sayFrom(agy, 0, over(COMMAND_STEP));
  await agy.look(QUIET);
  expect(programAt(agy, 0).isKilled).toBe(false);
  // The new one's own, which ended with it, goes no further.
  const own = await agy.hook("PreInvocation", { conversation: "conversation-3", from: 1 });
  expect(own.reply).toEqual({ terminationBehavior: "terminate" });
});

test("a new agy that is lost does not end the commands of the old one, which are the next connection's", async () => {
  const agy = await handedOver("write a poem");
  programAt(agy, 1).close();
  await settled();
  expect(agy.losses).toBe(1);
  // Killed, it ends nothing it runs; asked to end, it would.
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

test("closing the session ends every agy with what it runs, as it would with one", async () => {
  const agy = await handedOver("and now?");
  agy.pipe.close();
  await Promise.all(agy.programs.map((program) => program.exited));
  expect(agy.programs.map(({ isKilled }) => isKilled)).toEqual([false, false]);
});
