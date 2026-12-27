import { expect, test } from "bun:test";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { goingOnBesideCommand, leftRunning, over, settled } from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";

/*
 * `agy` gives a turn up, as when its backend stays unreachable: it says why on its pipe, says beside it whether the
 * same may work later, and its process ends (agy 1.6.3).
 */

const WHY = "There was a network issue connecting to the server, please try again.";

const failure = (error: string, reason: string): JsonRecord => ({
  event: "result",
  result: wireObject([
    ["status", "ERROR"],
    ["error", error],
    ["finished_reason", reason],
  ]),
});

/** The newest process gives its turn up, and ends. */
async function giveUp(agy: AgyWorld, canRetry: boolean): Promise<void> {
  const program = agy.programs.at(-1);
  program?.write(failure(WHY, "error"));
  program?.onLine(`AGY_ERROR: ${JSON.stringify({ retryable: canRetry })}`);
  program?.close();
  await settled();
}

test("a turn agy gives up fails in its own words, retryable as agy says, and agy is not lost", async () => {
  for (const canRetry of [true, false]) {
    const agy = new AgyWorld();
    await agy.pipe.open(undefined);
    const turn = agy.pipe.send({ text: "hello" });
    await giveUp(agy, canRetry);
    expect(await turn).toEqual({ kind: "failed", message: WHY, canRetry });
    expect(agy.losses, `retryable: ${canRetry}`).toBe(0);
  }
});

test("the message after a turn agy gave up goes to another agy on the same conversation", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("hello");
  await giveUp(agy, true);
  agy.give("go on");
  await settled();
  expect(agy.programs.map((program) => program.conversation)).toEqual([undefined, ROOT]);
  expect(agy.programs.map((program) => program.said)).toEqual([["hello"], ["go on"]]);
});

test("a message agy had not read when it gave the turn up is left to whoever gave it", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("hello");
  const second = agy.pipe.send({ text: "and this" });
  await giveUp(agy, true);
  expect(await second).toMatchObject({ kind: "failed", isUngiven: true });
  agy.give("go on");
  await settled();
  expect(agy.programs[1]?.said).toEqual(["go on"]);
});

test("a turn agy began itself and gave up says why", async () => {
  const { agy, held } = await leftRunning();
  await agy.say(over(2));
  expect(held.reply).toEqual({ decision: "" });
  await giveUp(agy, true);
  expect(agy.said()).toContain(WHY);
});

test("a message sent as agy works on what it began itself is known not to be given when agy gives that up", async () => {
  const { agy } = await leftRunning();
  await agy.say(over(2));
  const turn = agy.pipe.send({ text: "what is 2+2?" });
  await giveUp(agy, true);
  expect(await turn).toEqual({ kind: "failed", message: WHY, canRetry: true, isUngiven: true });
  expect(agy.losses).toBe(0);
});

test("an agy that gives a turn up beside background work is lost, with the work it took with it", async () => {
  const { agy, turn } = await goingOnBesideCommand();
  await giveUp(agy, true);
  expect((await turn).kind).toBe("failed");
  expect(agy.losses).toBe(1);
});

test("only an unexpected interruption loses the owner", async () => {
  {
    const agy = new AgyWorld();
    await agy.pipe.open(undefined);
    const turn = agy.pipe.send({ text: "hello" });
    await agy.say(failure("interrupted", "interrupted"));
    agy.programs[0]?.close();
    expect((await turn).kind).toBe("lost");
    expect(agy.losses).toBe(1);
  }
  // An interrupted result after an idle Stop leaves the same owner ready.
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("start");
  await settled();
  await agy.pipe.stop();
  await agy.hook("Stop", { isIdle: true });
  agy.give("instead");
  await agy.say(failure("interrupted", "interrupted"));
  await settled();
  expect(agy.programs).toHaveLength(1);
  expect(agy.programs[0]?.said).toEqual(["start", "instead"]);
});
