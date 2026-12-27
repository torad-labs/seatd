import { expect, test } from "bun:test";
import {
  CHILD,
  COMMAND,
  DONE,
  givenTo,
  goingOnBesideCommand,
  leftRunning,
  over,
  settled,
} from "./_agy-pipe-records.ts";
import { AgyWorld } from "./_agy-pipe-world.ts";

/* A stop of `agy`'s turn, or of one subagent, and what is sent around it (`agy-pipe.service.ts`). */

test("stopping a turn leaves the owner ready to take a new instruction", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "count to a million" });
  await settled();
  await agy.pipe.stop();
  expect((await turn).kind).toBe("stopped");
  expect(agy.programs[0]?.isInterrupted).toBe(false);
  agy.give("go on");
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "go on" }] });
  expect(agy.programs).toHaveLength(1);
});

test("a stop leaves a background command running", async () => {
  const { agy, turn } = await goingOnBesideCommand();
  const waiting = await agy.hook("PreToolUse", { call: { ...COMMAND, id: "call-2" }, step: 6, from: 0 });
  await agy.pipe.stop();
  expect((await turn).kind).toBe("stopped");
  expect(agy.programs[0]?.isInterrupted).toBe(false);
  expect(waiting.reply?.decision).toBe("deny");
  expect(agy.stoppedCalls).toEqual(["call-2"]);
  expect((await agy.hook("PostInvocation")).reply).toEqual({ terminationBehavior: "terminate" });
});

test("one subagent is stopped at its next step, and the conversation goes on", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  const held = await agy.hook("Stop");
  expect(agy.pipe.background.subagents.stop(CHILD)).toBe(true);
  const call = await agy.hook("PreToolUse", { conversation: CHILD, call: COMMAND, step: 1 });
  expect(call.reply?.decision).toBe("deny");
  expect((await agy.hook("PreInvocation", { conversation: CHILD })).reply).toEqual({
    terminationBehavior: "terminate",
  });
  await agy.hook("Stop", { conversation: CHILD, isIdle: true });
  expect(held.reply).toEqual({ decision: "" });
  expect(agy.pipe.background.subagents.stop(CHILD)).toBe(false);
});

test("a message sent as a turn agy began itself is stopped is given to agy, not answered as stopped", async () => {
  const { agy } = await leftRunning();
  await agy.say(over(2));
  const stopping = agy.pipe.stop();
  const turn = agy.pipe.send({ text: "sent now" });
  await stopping;
  await settled();
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "sent now" }] });
  expect(givenTo(agy)).toEqual(["start the server"]);
  await agy.say(DONE);
  expect((await turn).kind).toBe("done");
});

test("a message stopped while agy starts is not given with the next one", async () => {
  const agy = new AgyWorld({ model: "gemini-4-neon" });
  await agy.pipe.open(undefined);
  agy.pipe.configure({ model: "gemini-4-carbon" });
  const first = agy.pipe.send({ text: "stopped one" });
  while (agy.pipe.runner.starting === undefined) {
    await Promise.resolve();
  }
  await agy.pipe.stop();
  agy.give("the next one");
  expect((await first).kind).toBe("stopped");
  await settled();
  expect(givenTo(agy)).toEqual(["the next one"]);
});

test("a subagent stopped while its call waits for leave does not run the call once it is allowed", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("ask a helper");
  await agy.hook("PreInvocation", { conversation: CHILD });
  const call = await agy.hook("PreToolUse", { conversation: CHILD, call: COMMAND, step: 1 });
  expect(agy.pipe.background.subagents.stop(CHILD)).toBe(true);
  agy.pipe.decide("call-1", { kind: "allow" });
  expect(call.reply?.decision).toBe("deny");
});

test("the context of a message given again after a stop is told once", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("first");
  agy.give("second", [{ text: "a hook's note" }]);
  await agy.pipe.stop();
  agy.give("second", [{ text: "a hook's note" }]);
  await settled();
  const told = JSON.stringify((await agy.hook("PreInvocation")).reply);
  expect(told.split("a hook's note")).toHaveLength(2);
});

test("agy is told what came with a message once its model is called, though that is for a later message", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  let told = 0;
  const context = {
    text: "earlier talk",
    onTold: (): void => {
      told += 1;
    },
  };
  agy.give("first", [context]);
  await settled();
  await agy.pipe.stop();
  expect(told).toBe(0);
  agy.give("second");
  await settled();
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).toContain("earlier talk");
  expect(told).toBe(1);
  await agy.hook("PreInvocation");
  expect(told).toBe(1);
});
