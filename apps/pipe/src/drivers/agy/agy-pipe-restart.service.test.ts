import { expect, test } from "bun:test";
import { COMMAND, DONE, givenTo, goingOnBesideCommand, over, settled } from "./_agy-pipe-records.ts";
import { AgyWorld } from "./_agy-pipe-world.ts";

/* What comes while one `agy` process ends and the next one has yet to take messages (`agy-pipe.service.ts`). */

/** An idle conversation whose next message needs another process, and whose process takes a while to end. */
async function changing(): Promise<AgyWorld> {
  const agy = new AgyWorld({ model: "gemini-4-neon" });
  await agy.pipe.open(undefined);
  const [program] = agy.programs;
  if (program !== undefined) {
    program.isSlowToEnd = true;
  }
  agy.pipe.configure({ model: "gemini-4-carbon" });
  return agy;
}

test("a message stopped while the process before it ends is not given, and the next one can be stopped too", async () => {
  const agy = await changing();
  const first = agy.pipe.send({ text: "stopped one" });
  await agy.pipe.stop();
  expect(await first).toEqual({ kind: "stopped", isUngiven: true });
  const second = agy.pipe.send({ text: "the next one" });
  agy.programs[0]?.close();
  await settled();
  expect(givenTo(agy)).toEqual(["the next one"]);
  await agy.pipe.stop();
  expect(await second).toEqual({ kind: "stopped" });
  expect(agy.programs[1]?.isInterrupted).toBe(false);
});

test("a message stopped before it reached agy is not given, and leaves agy as it was", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const first = agy.pipe.send({ text: "stopped one" });
  await agy.pipe.stop();
  expect(await first).toEqual({ kind: "stopped", isUngiven: true });
  const second = agy.pipe.send({ text: "the next one" });
  await settled();
  expect(givenTo(agy)).toEqual(["the next one"]);
  await agy.pipe.stop();
  expect(await second).toEqual({ kind: "stopped" });
});

test("one process alone takes the conversation up, however many messages were stopped as the last one ended", async () => {
  const agy = await changing();
  for (const text of ["one", "two", "three"]) {
    agy.give(text);
    await agy.pipe.stop();
  }
  agy.give("four");
  agy.programs[0]?.close();
  await settled();
  expect(agy.programs).toHaveLength(2);
  expect(givenTo(agy)).toEqual(["four"]);
});

test("a conversation agy does not find from the folder it is started in now is lost, and its message is not given", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.pipe.runner.deps.start = (): never => {
    throw new Error('conversation "conversation-1" not found');
  };
  agy.pipe.configure({ cwd: "/work/other" });
  expect(await agy.pipe.send({ text: "go on" })).toMatchObject({ kind: "lost" });
  expect(agy.losses).toBe(1);
  expect(givenTo(agy)).toEqual([]);
});

test("a session closed while its process ends starts no other", async () => {
  const agy = await changing();
  const turn = agy.pipe.send({ text: "too late" });
  agy.pipe.close();
  agy.programs[0]?.close();
  expect(await turn).toMatchObject({ kind: "failed", isUngiven: true });
  expect(agy.programs).toHaveLength(1);
});

test("a call made as its turn is stopped is refused, and nobody is asked about it", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("list the files");
  await settled();
  const call = agy.hook("PreToolUse", { call: COMMAND, step: 2 });
  const stopping = agy.pipe.stop();
  expect((await call).reply?.decision).toBe("deny");
  await stopping;
  expect(agy.events.filter((event) => event.kind === "ask")).toEqual([]);
});

test("a turn that ends as it is stopped does not end the one sent after it", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const [program] = agy.programs;
  if (program !== undefined) {
    program.isSlowToEnd = true;
  }
  agy.give("list the files");
  await settled();
  const ended = agy.say(DONE);
  const stopping = agy.pipe.stop();
  const next = agy.pipe.send({ text: "and now this" });
  await ended;
  await stopping;
  await settled();
  await agy.say(DONE);
  expect((await next).kind).toBe("done");
  expect(givenTo(agy)).toEqual(["list the files", "and now this"]);
});

test("a stop that outlives the background work it spared does not reach the next process", async () => {
  const { agy } = await goingOnBesideCommand();
  await agy.pipe.stop();
  await agy.say(over(2));
  await agy.pipe.stop();
  agy.give("start again");
  expect(JSON.stringify((await agy.hook("PreInvocation")).reply)).toContain("start again");
  await settled();
  const call = await agy.hook("PreToolUse", { call: { ...COMMAND, id: "call-3" }, step: 9 });
  expect(call.reply).toBeUndefined();
});
