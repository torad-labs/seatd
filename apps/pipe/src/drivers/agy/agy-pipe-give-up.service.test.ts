import { expect, test } from "bun:test";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { COMMAND, DONE, goingOnBesideCommand, leftRunning, over, settled } from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";

/*
 * `agy` gives a turn up, as when its backend stays unreachable or a quota is spent: it says why on its pipe, says
 * beside it whether the same may work later, and either ends (agy 1.6.3, or before a step) or stays open on
 * `stream-json` once the turn has written a step (agy 1.6.4).
 */

const WHY = "There was a network issue connecting to the server, please try again.";
const QUOTA = "Individual quota reached. Resets in 55m9s.";
const TOOL_STEP = 2;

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

/** The newest process gives its turn up after a step and stays open on `stream-json` (agy 1.6.4). */
async function giveUpOpen(
  agy: AgyWorld,
  options: { readonly message: string; readonly canRetry: boolean },
): Promise<void> {
  const program = agy.programs.at(-1);
  program?.onLine(`AGY_ERROR: ${JSON.stringify({ retryable: options.canRetry })}`);
  program?.write(failure(options.message, "error"));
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
  const openAgy = new AgyWorld();
  await openAgy.pipe.open(undefined);
  const first = openAgy.pipe.send({ text: "send the status" });
  await openAgy.hook("PreInvocation");
  await openAgy.hook("PreToolUse", { call: COMMAND, step: TOOL_STEP });
  openAgy.pipe.decide("call-1", { kind: "allow" });
  await openAgy.say(over(TOOL_STEP));
  await giveUpOpen(openAgy, { message: QUOTA, canRetry: false });
  expect(await first).toEqual({ kind: "failed", message: QUOTA, canRetry: false });
  expect(openAgy.losses).toBe(0);
  const afterReset = openAgy.pipe.send({ text: "go on after reset" });
  await settled();
  expect(openAgy.programs).toHaveLength(1);
  expect(openAgy.programs[0]?.said).toEqual(["send the status", "go on after reset"]);
  await openAgy.say(DONE);
  expect((await afterReset).kind).toBe("done");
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

  // The launcher can see the process disappear before the driver finishes draining its output.
  const racing = new AgyWorld();
  await racing.pipe.open(undefined);
  const first = racing.pipe.send({ text: "check quota" });
  await settled();
  await giveUpOpen(racing, { message: QUOTA, canRetry: true });
  expect((await first).kind).toBe("failed");
  racing.programs[0]?.close();
  const next = racing.pipe.send({ text: "new turn" });
  await settled();
  expect(racing.programs.map((program) => program.said)).toEqual([["check quota"], ["new turn"]]);
  expect(racing.losses).toBe(0);
  await racing.say(DONE);
  expect((await next).kind).toBe("done");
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
  await agy.say(over(TOOL_STEP));
  expect(held.reply).toEqual({ decision: "" });
  await giveUp(agy, true);
  expect(agy.said()).toContain(WHY);

  const openWakeup = await leftRunning();
  await openWakeup.agy.say(over(TOOL_STEP));
  await giveUpOpen(openWakeup.agy, { message: QUOTA, canRetry: false });
  expect(openWakeup.agy.said()).toContain(QUOTA);
  expect(openWakeup.agy.losses).toBe(0);
});

test("a failed wakeup on exit cannot consume the first message queued behind it", async () => {
  const { agy } = await leftRunning();
  await agy.say(over(2));
  const turn = agy.pipe.send({ text: "what is 2+2?" });
  await giveUp(agy, true);
  expect(agy.programs[1]?.conversation).toBe(ROOT);
  expect(agy.programs[1]?.said).toEqual(["what is 2+2?"]);
  await agy.say(DONE);
  expect((await turn).kind).toBe("done");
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
  agy.pipe.stop();
  await agy.hook("Stop", { isIdle: true });
  agy.give("instead");
  await agy.say(failure("interrupted", "interrupted"));
  await settled();
  expect(agy.programs).toHaveLength(1);
  expect(agy.programs[0]?.said).toEqual(["start", "instead"]);

  // An open error result arriving after Stop still dispatches the queued message, and a later idle exit repeats nothing.
  const stoppedOpen = new AgyWorld();
  await stoppedOpen.pipe.open(undefined);
  const first = stoppedOpen.pipe.send({ text: "first" });
  await stoppedOpen.say(over(TOOL_STEP));
  stoppedOpen.pipe.stop();
  expect((await first).kind).toBe("stopped");
  const second = stoppedOpen.pipe.send({ text: "instead" });
  await giveUpOpen(stoppedOpen, { message: QUOTA, canRetry: false });
  expect(stoppedOpen.programs[0]?.said).toEqual(["first", "instead"]);
  await stoppedOpen.say(DONE);
  expect((await second).kind).toBe("done");

  const closedIdle = new AgyWorld();
  await closedIdle.pipe.open(undefined);
  const quotaTurn = closedIdle.pipe.send({ text: "check quota" });
  await closedIdle.say(over(TOOL_STEP));
  await giveUpOpen(closedIdle, { message: QUOTA, canRetry: true });
  expect(await quotaTurn).toEqual({ kind: "failed", message: QUOTA, canRetry: true });
  closedIdle.pipe.stop();
  closedIdle.programs[0]?.close();
  await settled();
  expect(closedIdle.said()).toBe("");
  expect(closedIdle.losses).toBe(0);
});
