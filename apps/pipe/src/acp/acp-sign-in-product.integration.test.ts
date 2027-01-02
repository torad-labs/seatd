import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import { layFakeAgy, messagesGivenIn, signedOutIn, stallStore } from "./_acp-fake-agy-control.adapter.ts";
import type { FakeAgyPlan } from "./_acp-fake-agy-wire.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { type End, endEach } from "./_acp-owned-processes.ts";
import { openWorld, type ProductWorld } from "./_acp-product-world.adapter.ts";
import { replyTo, resultsIn } from "./_acp-stop-frames.ts";
import { userLine } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A Gemini session in Claude Desktop whose `agy` cannot sign in, through the packaged launcher: the message is answered
 * with the reason, and the same session runs it once the person has done what the reason says and pressed Try again.
 */

const TEST_TIMEOUT_MS = 180_000;
const REPLY = "Here you are.";
const ANSWERS: FakeAgyPlan = { reply: REPLY };

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

async function inWorld(plan: FakeAgyPlan, body: (world: ProductWorld) => Promise<void>): Promise<void> {
  const ends: End[] = [];
  try {
    const world = await openWorld(ends, { plan });
    world.send(controlLine("init", { subtype: "initialize" }));
    await body(world);
  } finally {
    endEach(ends);
  }
}

/** Sends the message, and waits for the result Desktop is given for it. */
async function resultOf(world: ProductWorld, message: JsonRecord): Promise<JsonRecord | undefined> {
  const before = resultsIn(world.frames);
  world.send(message);
  await world.until({
    what: "the message's result",
    settled: () => resultsIn(world.frames) > before,
  });
  return world.frames.findLast((frame) => frame.type === "result");
}

const RAN = wireObject([
  ["subtype", "success"],
  ["is_error", false],
]);

/** How many times Desktop was given the reply, which comes as a message of its own before the result. */
function repliesIn(world: ProductWorld): number {
  return world.frames.filter((frame) => frame.type === "assistant" && JSON.stringify(frame).includes(REPLY))
    .length;
}

test("a message sent while signed out is run by the same session once the person signed in, sent again or anew", async () => {
  await inWorld({ isSignedOut: true }, async (world) => {
    const message = userLine("Start the work.");
    const refused = JSON.stringify(await resultOf(world, message));
    expect(refused).toContain("agy is signed in to no Google account");
    expect(refused).toContain("press Try again");
    expect(refused).not.toContain("new session");
    await layFakeAgy(world.root, ANSWERS);
    expect(await resultOf(world, message)).toMatchObject(RAN);
    expect(await resultOf(world, userLine("And then this."))).toMatchObject(RAN);
    expect(repliesIn(world)).toBe(2);
    expect((await messagesGivenIn(world.root)).map(({ text }) => text)).toEqual([
      "Start the work.",
      "And then this.",
    ]);
    expect(await world.close()).toBe(0);
  });
});

test("a session whose password store goes silent at a model change says so, and runs the message once it answers", async () => {
  await inWorld(ANSWERS, async (world) => {
    expect(await resultOf(world, userLine("Start the work."))).toMatchObject(RAN);
    await stallStore(world.root, Number.POSITIVE_INFINITY);
    world.send(controlLine("model", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" }));
    const message = userLine("And then this.");
    const refused = JSON.stringify(await resultOf(world, message));
    expect(refused).toContain("agy could not reach the password store");
    expect(refused).not.toContain("signed in to no");
    await stallStore(world.root, 1);
    expect(await resultOf(world, message)).toMatchObject(RAN);
    expect(repliesIn(world)).toBe(2);
    const given = await messagesGivenIn(world.root);
    expect(given.map(({ text }) => text)).toEqual(["Start the work.", "And then this."]);
    expect(new Set(given.map(({ conversation }) => conversation)).size).toBe(1);
    expect(await world.close()).toBe(0);
  });
});

test("a side question is answered though the agy started for it found the password store silent", async () => {
  await inWorld(ANSWERS, async (world) => {
    expect(await resultOf(world, userLine("Start the work."))).toMatchObject(RAN);
    await stallStore(world.root, 1);
    world.send(controlLine("side", { subtype: "side_question", question: "What are you doing?" }));
    await world.until({
      what: "the side question's answer",
      settled: () => replyTo(world.frames, "side") !== undefined,
    });
    expect(replyTo(world.frames, "side")).toMatchObject({
      response: { subtype: "success", response: { response: REPLY } },
    });
    expect(await signedOutIn(world.root)).toBe(1);
    expect(await world.close()).toBe(0);
  });
});
