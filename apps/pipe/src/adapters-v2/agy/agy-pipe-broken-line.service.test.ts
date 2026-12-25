import { expect, test } from "bun:test";
import { DONE, leftRunning, over, planner, replied, settled, text } from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";

/*
 * A line of `agy`'s pipe that is no JSON record, as one cut short or run into another is. It is reported once and what
 * follows is still read; what it said of a reply comes from the transcript. One that says that a background command
 * ended still lets a waiting `agy` go on, for `agy` says it once. One that says `agy` is ready or done is told nowhere
 * else, so it fails what waits on it instead of leaving it to wait for good.
 */

const CUT_SHORT = '{"event":"step_update","step_update":{"step_index":1,"text_delta":"the';
const REPORT_LIMIT = 400;
const LONG = 50_000;
/** The step that left the command running (`leftRunning`), and one of the turn after. */
const COMMAND_STEP = 2;
const NEXT_REPLY = 5;

test("each broken line is reported once, cut to a bound, and the turn goes on to its end with its whole reply", async () => {
  const reports: string[] = [];
  const agy = new AgyWorld({}, (line) => reports.push(line));
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "hello" });
  await agy.say(text(1, "Hi "));
  await agy.sayRaw(`${CUT_SHORT}${"x".repeat(LONG)}`);
  await agy.say(text(1, " now?"));
  await agy.sayRaw("null");
  await agy.say(replied(1));
  agy.unread.push(planner(1, "Hi there. What now?"));
  await agy.say(DONE);
  expect((await turn).kind).toBe("done");
  expect(agy.words()).toBe("Hi there. What now?");
  expect(reports).toEqual([expect.stringContaining("no JSON record"), expect.stringContaining("null")]);
  expect(reports[0]?.length).toBeLessThan(REPORT_LIMIT);

  agy.give("again");
  await agy.say(text(2, "Streamed"));
  expect(agy.words()).toEndWith("Streamed");
});

test("a broken result fails its turn, and the next message goes to another agy on the same conversation", async () => {
  const agy = new AgyWorld({}, () => undefined);
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "hello" });
  await agy.sayRaw(`${CUT_SHORT}{"event":"result","result":{"status":"SUCCESS"}}`);
  expect(await turn).toMatchObject({ kind: "failed", message: expect.stringContaining("no JSON record") });
  expect(agy.losses).toBe(0);
  agy.give("go on");
  await settled();
  expect(agy.programs.map((program) => program.conversation)).toEqual([undefined, ROOT]);
  expect(agy.programs[1]?.said).toEqual(["go on"]);
});

test("a broken record of the error agy ends with leaves its own words standing", async () => {
  const agy = new AgyWorld({}, () => undefined);
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "hello" });
  await agy.say({ event: "result", result: { status: "ERROR", error: "no network" } });
  await agy.sayRaw('AGY_ERROR: {"retryable":');
  agy.programs[0]?.close();
  expect(await turn).toEqual({ kind: "failed", message: "no network", canRetry: false });
});

test("a message sent after a broken line in what agy says by itself neither loses nor repeats a word", async () => {
  const { agy } = await leftRunning(() => undefined);
  await agy.say(over(COMMAND_STEP));
  await agy.say(text(NEXT_REPLY, "AB"));
  await agy.sayRaw(CUT_SHORT);
  agy.give("how is it going?");
  await agy.say(text(NEXT_REPLY, "EF"));
  agy.unread.push(planner(NEXT_REPLY, "ABCDEF"));
  await agy.hook("Stop");
  expect(agy.words()).toBe("Started.ABCDEF");
});

const STEP = '{"event":"step_update","step_update":{"step_index"';

test.each([
  ["the end of the command", `${STEP}:2,"state":"DONE","step_ty`],
  ["the end of a step it was cut before it named", '{"event":"step_update","step_up'],
  ["the end of a step whose number it was cut in", `${STEP}:2`],
  [
    "the end of the command, run into another",
    `${STEP}:2,"state":"ACTIVE",${JSON.stringify(over(COMMAND_STEP))}`,
  ],
])("a broken line that told %s lets a waiting agy go on", async (_what, line) => {
  const { agy, held } = await leftRunning(() => undefined);
  await agy.sayRaw(line);
  expect(held.reply).toEqual({ decision: "" });
});

test.each([
  ["the command goes on", `${STEP}:2,"state":"ACTIVE","step_ty`],
  ["another step is over", `${STEP}:9,"state":"DONE","step_ty`],
  ["nothing of a step", '{"level":"info"'],
])("a broken line that told %s leaves a waiting agy held", async (_what, line) => {
  const { agy, held } = await leftRunning(() => undefined);
  await agy.sayRaw(line);
  expect(held.reply).toBeUndefined();
});
