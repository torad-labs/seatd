import { expect, test } from "bun:test";
import { leftRunning, settled } from "./_agy-pipe-records.ts";
import { AgyWorld } from "./_agy-pipe-world.ts";
import { PERSON_ACTED } from "./agy-hand-over-words.policy.ts";

/*
 * `agy` told to act on what the person did in Desktop, as a Stop only it can make: it hears it before its next model
 * call, whatever it is doing, as nothing the person said, and hears it once.
 */

const STOPPED = "The user pressed Stop on the background task.";
const STOPPED_ANOTHER = "The user pressed Stop on another task.";

test("an agy in no turn is given one of its own for it", async () => {
  const agy = new AgyWorld({});
  await agy.pipe.open(undefined);
  agy.pipe.handOver.act(STOPPED);
  await settled();
  const told = await agy.hook("PreInvocation");
  const again = await agy.hook("PreInvocation");

  expect(agy.programs[0]?.said).toEqual([PERSON_ACTED]);
  expect(JSON.stringify(told.reply)).toContain(STOPPED);
  expect(JSON.stringify(again.reply)).not.toContain(STOPPED);
});

test("an agy in a turn hears it in that turn, and each of two in the order they were made", async () => {
  const agy = new AgyWorld({});
  await agy.pipe.open(undefined);
  agy.give("say hello");
  await agy.hook("PreInvocation");
  agy.pipe.handOver.act(STOPPED);
  agy.pipe.handOver.act(STOPPED_ANOTHER);
  const told = JSON.stringify((await agy.hook("PreInvocation")).reply);

  expect(told.indexOf(STOPPED)).toBeGreaterThan(-1);
  expect(told.indexOf(STOPPED_ANOTHER)).toBeGreaterThan(told.indexOf(STOPPED));
  expect(agy.programs[0]?.said).toEqual(["say hello"]);
});

test("an agy that only waits on background work goes on to hear it, and what it runs is left to it", async () => {
  const { agy, held } = await leftRunning();
  agy.pipe.handOver.act(STOPPED);
  await settled();
  const told = await agy.hook("PreInvocation");

  expect(held.reply?.decision).toBe("continue");
  expect(JSON.stringify(told.reply)).toContain(STOPPED);
  expect(agy.programs).toHaveLength(1);
  expect(agy.programs[0]).toMatchObject({ isInterrupted: false, isKilled: false });
});
