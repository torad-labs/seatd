import { expect, test } from "bun:test";
import { DONE, DROP, FIRST_DELAY, type Scene, startSession } from "./_acp-backend-drop-scene.ts";
import { assistantTexts, emitPlannerReply, emitText } from "./_acp-end-turn-helpers.ts";
import { promptsOf } from "./_acp-steer-read-scene.ts";
import { readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { WakeupTranscriptStep } from "./acp.types.ts";

/*
 * A reply may open with the sign `agy` puts before its own notices, and `agy` may go on past a dropped call by itself.
 * Neither is a turn that ended on one: what Desktop shows, and when, is as if no notice were ever looked for.
 */

const STARTING = "⚠ The dev server is still starting.";
const REPLY_SETTLE = 2000;
/** How long `agy` is given to try a call again once an attempt at it failed. */
const RETRY_WAIT = 90_000;
const DISCARDED_ATTEMPT: WakeupTranscriptStep = {
  kind: "planner",
  thinking: "",
  content: "",
  toolCalls: [],
  usage: undefined,
  isDiscarded: true,
};

/** What Desktop was shown, in order: each message of `agy`'s, and each of the person's by its uuid. */
function shown(scene: Scene): readonly string[] {
  return scene.harness.emitted.flatMap((line) => {
    if (line.type === "user" && line.isReplay === true) {
      return [`<${String(line.uuid)}>`];
    }
    return assistantTexts([line]);
  });
}

function endedTurn(scene: Scene): unknown {
  return scene.facts.findLast((fact) => fact.kind === "turn" && fact.status === "ended");
}

/** The person sends a second message, which `agy` is given while it works on the first. */
async function steer(scene: Scene): Promise<void> {
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  scene.stdin.push({ type: "user", uuid: "second", message: { role: "user", content: "And check lint" } });
  await waitUntil(() => scene.answers.length === 2);
}

test("a reply that opens with the sign is drawn once when its turn ends at agy's transcript", async () => {
  const scene = await startSession();
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  emitText(scene.agy, STARTING);
  await Bun.sleep(0);
  emitPlannerReply(scene.wakeup, STARTING);
  scene.clock.advance(REPLY_SETTLE);
  await waitUntil(() => scene.results().length === 1);
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", STARTING]);
  expect(endedTurn(scene)).toMatchObject({ outcome: "succeeded", reply: { text: STARTING } });
});

test("a message agy reads after such a reply is shown after it, and before the next", async () => {
  const scene = await startSession();
  await steer(scene);
  emitText(scene.agy, STARTING);
  await Bun.sleep(0);
  emitPlannerReply(scene.wakeup, STARTING);
  scene.answers[0]?.resolve(DONE);
  scene.wakeup.emit(readStepOf(scene.agy, 2));
  await scene.finish("Lint is clean.");
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", STARTING, "<second>", "Lint is clean."]);
});

const readSeen = (scene: Scene): void => scene.wakeup.emit(readStepOf(scene.agy, 2));
const droppedToo = (scene: Scene): Promise<void> => scene.finish(DROP);

test.each([
  { seen: "before", steps: [readSeen, droppedToo] },
  { seen: "after", steps: [droppedToo, readSeen] },
])(
  "a message read after a dropped call can be dropped too, its read seen $seen, and the turn goes on",
  async ({ steps }) => {
    const scene = await startSession();
    await steer(scene);
    emitText(scene.agy, DROP);
    scene.answers[0]?.resolve(DONE);
    await Bun.sleep(0);
    for (const step of steps) {
      await step(scene);
    }
    expect(scene.results()).toEqual([]);
    scene.clock.advance(FIRST_DELAY);
    await waitUntil(() => scene.answers.length > 2);
    await scene.finish("Both done.");
    await scene.close();
    expect(shown(scene)).toEqual(["<first>", "<second>", "Both done."]);
    expect(scene.results().map((line) => line.is_error)).toEqual([false]);
  },
);

test("a turn given up on ends with the notice of its last call, below the message that call was for", async () => {
  const scene = await startSession();
  await steer(scene);
  emitText(scene.agy, DROP);
  scene.answers[0]?.resolve(DONE);
  await Bun.sleep(0);
  readSeen(scene);
  await scene.finish(DROP);
  scene.agy.closeIncoming();
  await waitUntil(() => scene.results().length === 1);
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", "<second>", DROP]);
  expect(scene.results()[0]?.is_error).toBe(true);
});

test("agy lost right after a dropped call is not given the message again", async () => {
  const scene = await startSession();
  emitText(scene.agy, DROP);
  scene.agy.closeIncoming();
  scene.answers[0]?.resolve({ kind: "ended" });
  await waitUntil(() => scene.results().length === 1);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
  expect(shown(scene)).toEqual(["<first>", DROP]);
});

test("agy goes on past a dropped call with the next message: the notice stays above it, out of its reply", async () => {
  const scene = await startSession();
  await steer(scene);
  emitText(scene.agy, DROP);
  scene.answers[0]?.resolve(DONE);
  await Bun.sleep(0);
  readSeen(scene);
  emitText(scene.agy, "Lint is clean.");
  await Bun.sleep(0);
  emitPlannerReply(scene.wakeup, "Lint is clean.");
  scene.answers[1]?.resolve(DONE);
  await waitUntil(() => scene.results().length === 1);
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", DROP, "<second>", "Lint is clean."]);
  expect(scene.results()[0]?.is_error).toBe(false);
  expect(endedTurn(scene)).toMatchObject({ outcome: "succeeded", reply: { text: "Lint is clean." } });
});

test("agy that gave a call up is at work on the next message, however long that takes", async () => {
  const scene = await startSession();
  await steer(scene);
  scene.wakeup.emit(DISCARDED_ATTEMPT);
  emitText(scene.agy, DROP);
  scene.answers[0]?.resolve(DONE);
  await Bun.sleep(0);
  readSeen(scene);
  scene.clock.advance(RETRY_WAIT);
  await Bun.sleep(0);
  expect(scene.results()).toEqual([]);
  await scene.finish("Lint is clean.");
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", DROP, "<second>", "Lint is clean."]);
  expect(scene.results()).toHaveLength(1);
});

test("a reply agy's transcript holds before ACP streams it is past the notice too", async () => {
  const scene = await startSession();
  await steer(scene);
  emitText(scene.agy, DROP);
  scene.answers[0]?.resolve(DONE);
  await Bun.sleep(0);
  readSeen(scene);
  emitPlannerReply(scene.wakeup, "Lint is clean.");
  scene.clock.advance(REPLY_SETTLE);
  await waitUntil(() => scene.results().length === 1);
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", DROP, "<second>", "Lint is clean."]);
  expect(endedTurn(scene)).toMatchObject({
    outcome: "succeeded",
    reply: { text: "Lint is clean.", evidence: "transcript" },
  });
});

/** The prompts `agy` is given when two calls in a row are dropped, by their order: the last is the second message. */
const ASKED_ONCE = 2;
const ASKED_TWICE = 3;
const SECOND_GIVEN = 4;

test("agy's reads of what it was asked to go on with, seen late, are not the read of a message behind them", async () => {
  const scene = await startSession();
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  await scene.finish(DROP);
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.answers.length === 2);
  await scene.finish(DROP);
  scene.stdin.push({ type: "user", uuid: "second", message: { role: "user", content: "And check lint" } });
  await waitUntil(() => scene.harness.transcriptLines.join("").includes("And check lint"));
  scene.clock.advance(2 * FIRST_DELAY);
  await waitUntil(() => scene.answers.length === SECOND_GIVEN);
  scene.wakeup.emit(readStepOf(scene.agy, ASKED_ONCE));
  scene.wakeup.emit(readStepOf(scene.agy, ASKED_TWICE));
  emitText(scene.agy, "Fixed it.");
  scene.answers[ASKED_TWICE - 1]?.resolve(DONE);
  await Bun.sleep(0);
  scene.wakeup.emit(readStepOf(scene.agy, SECOND_GIVEN));
  await scene.finish("Lint is clean.");
  await scene.close();
  expect(shown(scene)).toEqual(["<first>", "Fixed it.", "<second>", "Lint is clean."]);
});

test("agy at work by itself during the wait is a turn of its own, and the dropped one is no success", async () => {
  const scene = await startSession();
  await scene.finish(DROP);
  emitText(scene.agy, "The suite ");
  emitText(scene.agy, "passed.");
  await waitUntil(() => scene.results().length === 1);
  await scene.close();
  expect(scene.results()[0]?.user_message_uuid).toBe("first");
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.facts.find((fact) => fact.kind === "turn" && fact.status === "ended")).toMatchObject({
    opener: "first",
    outcome: "failed",
  });
  expect(shown(scene)).toEqual(["<first>", DROP, "The suite passed."]);
  expect(scene.clock.pending()).toBe(0);
});
