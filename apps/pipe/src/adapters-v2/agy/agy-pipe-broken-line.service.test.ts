import { expect, test } from "bun:test";
import { DONE, planner, replied, settled, text } from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT } from "./_agy-pipe-world.ts";

/*
 * A line of `agy`'s pipe that is no JSON record, as one cut short or run into another is. It is reported once and what
 * follows is still read; what it said of a reply comes from the transcript. One that says `agy` is ready or done is
 * told nowhere else, so it fails what waits on it instead of leaving it to wait for good.
 */

const CUT_SHORT = '{"event":"step_update","step_update":{"step_index":1,"text_delta":"the';
const REPORT_LIMIT = 400;
const LONG = 50_000;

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
