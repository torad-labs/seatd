import { expect, test } from "bun:test";
import { arrayField, isJsonRecord, recordField, stringField } from "../../acp/acp-json.policy.ts";
import {
  COMMAND,
  COMPACTED,
  DONE,
  leftInBackground,
  leftRunning,
  planner,
  replied,
  settled,
  text,
} from "./_agy-pipe-records.ts";
import { AgyWorld, ROOT, UNKNOWN_EFFORT } from "./_agy-pipe-world.ts";
import { marksInForce } from "./agy-pipe-context.policy.ts";

/* The driver of `agy`'s own pipe (`agy-pipe.service.ts`). */

const LONG_CHARS = 50_000;

/** The system messages the next model call is given. */
async function toldNext(agy: AgyWorld): Promise<string> {
  const { reply } = await agy.hook("PreInvocation");
  return arrayField(reply, "injectSteps")
    .filter(isJsonRecord)
    .map((step) => stringField(recordField(step, "systemMessage"), "systemMessage") ?? "NOT A SYSTEM MESSAGE")
    .join("\n");
}

test("a reply is told as it is written, once, and with none of the pipe's own line breaks", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "hello" });
  await agy.say(text(1, "Hi "));
  await agy.say(text(1, "there.\n\nWhat now?"));
  await agy.say(replied(1));
  agy.unread.push(planner(1, "Hi there.\n\nWhat now?"));
  await agy.say(DONE);
  expect((await turn).kind).toBe("done");
  expect(agy.programs[0]?.said).toEqual(["hello"]);
  expect(agy.words()).toBe("Hi there.\n\nWhat now?");
});

test("a call waits for leave, after the thinking that led to it", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("list them");
  agy.unread.push(planner(1, "", "Which folder?"));
  const run = await agy.hook("PreToolUse", { call: COMMAND, step: 2 });
  expect(agy.events.map((event) => event.kind)).toEqual(["thinking", "call", "ask"]);
  expect(run.reply).toBeUndefined();
  agy.pipe.decide("call-1", { kind: "allow" });
  expect(run.reply).toEqual({ decision: "allow" });
});

test("a message sent while agy works goes in before its next model call", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("first");
  agy.give("second");
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "second" }] });
  expect(agy.programs[0]?.said).toEqual(["first"]);
});

test("a message sent after the turn's last hook is the next one given", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("first");
  await agy.hook("Stop", { isIdle: true });
  agy.give("second");
  await agy.say(DONE);
  expect(agy.programs[0]?.said).toEqual(["first", "second"]);
});

test("a turn ends while its background command runs, and the next message goes in at once", async () => {
  const { agy, held, answer } = await leftRunning();
  expect(answer.kind).toBe("done");
  expect(held.reply).toBeUndefined();
  agy.give("what is 2+2?");
  expect(held.reply?.decision).toBe("continue");
  expect((await agy.hook("PreInvocation")).reply).toEqual({ injectSteps: [{ userMessage: "what is 2+2?" }] });
});

test("the instructions are given once, and again after a compaction, never as the person's words", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.pipe.intake.instruct("# Session\n## Tools\nUse the tools.\n");
  agy.give("hello", [{ text: "earlier talk" }]);
  const first = await toldNext(agy);
  expect(first).toContain("Use the tools.");
  expect(first).toContain("earlier talk");
  expect(first).not.toContain("NOT A SYSTEM MESSAGE");
  expect(await toldNext(agy)).toBe("");
  agy.pipe.step(COMPACTED);
  const again = await toldNext(agy);
  expect(again).toContain("Use the tools.");
  expect(again).not.toContain("earlier talk");
});

test("changed instructions give only the passages that changed, and end the ones that are gone", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.pipe.intake.instruct("## Kept\nkept words\n## Old\nold words\n");
  const first = await toldNext(agy);
  agy.pipe.intake.instruct("## Kept\nkept words\n## New\nnew words\n");
  const second = await toldNext(agy);
  expect(second).toContain("new words");
  expect(second).not.toContain("kept words");
  const [kept, old] = marksInForce(first) ?? [];
  expect(marksInForce(second)).toContain(kept);
  expect(marksInForce(second)).not.toContain(old);
});

test("a conversation taken up again is not given the instructions it holds", async () => {
  const before = new AgyWorld();
  await before.pipe.open(undefined);
  const brief = `## One\n${"é".repeat(LONG_CHARS)}\n## Two\nmore\n`;
  before.pipe.intake.instruct(brief);
  const held = marksInForce(await toldNext(before));
  const after = new AgyWorld();
  await after.pipe.open(ROOT);
  after.pipe.intake.held = new Set(held);
  after.pipe.intake.instruct(brief);
  expect(await toldNext(after)).toBe("");
});

test("a question is answered with the person's words, as the call's result", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("ask me");
  const run = await agy.hook("PreToolUse", { call: { ...COMMAND, name: "ask_question" }, step: 2 });
  agy.pipe.decide("call-1", { kind: "answer", text: "Blue." });
  expect(run.reply).toEqual({ decision: "deny", reason: "Blue." });
  // What `agy` records of it later is the refusal its hook had to give.
  agy.pipe.step({
    ...leftInBackground(2, "t"),
    kind: "tool_result",
    status: "ERROR",
    backgroundTaskId: undefined,
  });
  expect(agy.events.filter((event) => event.kind === "result")).toEqual([
    { kind: "result", id: "call-1", status: "completed", text: "Blue." },
  ]);
});

test("a model that does not take the effort runs at its usual one, and that is said", async () => {
  const agy = new AgyWorld({ effort: UNKNOWN_EFFORT });
  await agy.pipe.open(undefined);
  expect(agy.programs.map((program) => program.settings.effort)).toEqual([UNKNOWN_EFFORT, undefined]);
  expect(agy.effortsRefused).toEqual([UNKNOWN_EFFORT]);
  expect(agy.losses).toBe(0);
});

test("a planned turn asks agy to plan", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "add a page", isPlan: true });
  await agy.say(DONE);
  await turn;
  expect(agy.programs[0]?.said).toEqual(["/plan add a page"]);
});

test("a new model starts on the same conversation, but not while background work would be lost", async () => {
  const idle = new AgyWorld({ model: "gemini-4-neon" });
  await idle.pipe.open(undefined);
  expect(idle.pipe.configure({ model: "gemini-4-carbon" })).toBe(true);
  idle.give("hello");
  await Bun.sleep(0);
  expect(idle.programs[1]).toMatchObject({ conversation: ROOT, settings: { model: "gemini-4-carbon" } });
  const { agy } = await leftRunning();
  expect(agy.pipe.configure({ model: "gemini-4-carbon" })).toBe(false);
});

test("settings agy already has are taken at any time, and restart nothing", async () => {
  const idle = new AgyWorld({ model: "gemini-4-neon", effort: "low" });
  await idle.pipe.open(undefined);
  expect(idle.pipe.configure({ model: "gemini-4-neon" })).toBe(true);
  idle.give("go on");
  await Bun.sleep(0);
  expect(idle.programs).toHaveLength(1);
  const { agy } = await leftRunning();
  expect(agy.pipe.configure({})).toBe(true);
});

test("an agy that ends by itself loses the turn, and says so", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const turn = agy.pipe.send({ text: "hello" });
  agy.programs[0]?.close();
  expect((await turn).kind).toBe("lost");
  expect(agy.losses).toBe(1);
});

test("a call agy waits for no more is withdrawn, and an answer that comes later runs nothing", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  agy.give("list them");
  const gone = Promise.withResolvers<void>();
  const run = await agy.hook("PreToolUse", { call: COMMAND, step: 2, gone: gone.promise });
  gone.resolve();
  await settled();
  expect(agy.events.at(-1)).toEqual({ kind: "withdrawn", id: "call-1" });
  agy.pipe.decide("call-1", { kind: "allow" });
  expect(run.reply).toBeUndefined();
});
