import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { announced, replied, transcriptLines, written } from "./_acp-background-turn-scene.ts";
import { quiet, settled } from "./_acp-background-turn-world.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { END_TURN } from "./_acp-model-answers.ts";
import { drawnTextOf } from "./_acp-model-trace.ts";
import { agyReads, createSteerableAgy, promptCalls, type SteerWorld, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * What `agy` says after a turn ended at its reply while its background work runs, when what it says next begins as that
 * reply began. Nothing it streams is dropped on a guess: its next words are drawn whole, in the person's next turn or
 * in the turn its task's report wakes it to (`acp-wakeup-copies.service.ts`).
 */

const SLEEP = "sleep 420";
const REPLY = "The tests are running in the background.";
/** The reply's settle wait, on the scene's manual clock. */
const SETTLE_MS = 2000;

interface Scene {
  readonly world: SteerWorld;
  readonly secondPrompt: PromiseWithResolvers<AgentAnswer>;
  /** The id of the background task `agy` started in the first turn. */
  readonly task: string;
}

function thought(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

function said(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

/** A person's turn in which `agy` sends a command to the background and replies; the turn ends at the reply. */
async function endFirstTurnAtTheReply(): Promise<Scene> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const secondPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: SETTLE_MS,
    turnTimer,
  });
  const lines = transcriptLines();
  written(world, lines.plan([SLEEP]));
  await announced(world, "call-bg", SLEEP);
  const task = lines.nextTask();
  written(world, lines.background(SLEEP));
  await replied(world, lines, REPLY);
  await quiet(world);
  await waitUntil(
    () => world.harness.emitted.some((line) => line.type === "result"),
    "the turn's end at the reply",
  );
  return { world, secondPrompt, task };
}

/** The texts Desktop was shown after its first frame that `isFrom` names, in order. */
function drawnFrom(world: SteerWorld, isFrom: (line: JsonRecord) => boolean): readonly string[] {
  const { emitted } = world.harness;
  return emitted
    .slice(emitted.findIndex(isFrom))
    .map(drawnTextOf)
    .filter((text): text is string => text !== undefined);
}

async function close(scene: Scene): Promise<void> {
  scene.secondPrompt.resolve(END_TURN);
  scene.world.firstPrompt.resolve(END_TURN);
  await settled(scene.world);
  scene.world.stdin.end();
  await scene.world.running;
}

test("A: the person asks again after a reply over background work, and agy's answer, which begins as that reply began, is drawn whole in their turn", async () => {
  const scene = await endFirstTurnAtTheReply();
  const { world } = scene;
  try {
    world.stdin.push({
      type: "user",
      uuid: "u-2",
      message: { role: "user", content: [{ type: "text", text: "what about lint?" }] },
    });
    await waitUntil(() => promptCalls(world.agy).length === 2, "the next message given to agy");
    agyReads(world, 2);
    world.agy.emit(thought("Lint ran with the tests."));
    for (const piece of ["The ", "tests ", "and lint both passed."]) {
      world.agy.emit(said(piece));
    }
    await settled(world);
    const isFollowUp = (line: JsonRecord): boolean => line.type === "user" && line.uuid === "u-2";
    expect(drawnFrom(world, isFollowUp)).toEqual([
      "Lint ran with the tests.",
      "The ",
      "tests ",
      "and lint both passed.",
    ]);
  } finally {
    await close(scene);
  }
});

test("B: the background task's report wakes agy, and what it says, which begins as its last reply began, is drawn whole in its own turn", async () => {
  const scene = await endFirstTurnAtTheReply();
  const { world } = scene;
  const ended = world.harness.emitted.length;
  try {
    world.wakeup.emit({
      kind: "wakeup_message",
      sender: scene.task,
      taskId: scene.task,
      status: "completed",
      summary: "Command exited with code 0.",
    });
    for (const piece of ["The ", "tests ", "finished: 120 passed."]) {
      world.agy.emit(said(piece));
    }
    await settled(world);
    const isAfterTheEnd = (line: JsonRecord): boolean => world.harness.emitted.indexOf(line) >= ended;
    expect(drawnFrom(world, isAfterTheEnd)).toEqual(["The ", "tests ", "finished: 120 passed."]);
  } finally {
    await close(scene);
  }
});
