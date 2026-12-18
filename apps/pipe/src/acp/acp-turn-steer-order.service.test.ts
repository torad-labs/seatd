import { expect, test } from "bun:test";
import {
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { shownOf } from "./_acp-steer-read-shown.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";

/*
 * Which message a read of `agy`'s is, and what holds when none can be seen. `agy` reads the prompts it holds in the
 * order it was given them, so a read whose text matches no prompt is the oldest one's; a new `agy` holds only what it
 * is given, so nothing a lost one was given is matched to its reads; and with no transcript to read, a message is shown
 * as it is given and a Stop gives nothing again. Messages given again together read as one text, in the order sent,
 * each after a blank line of its own.
 */

const ASIDE = "An aside";
const THIRD = 3;
const LAST_OF_THREE = 5;

function agyAt(scene: ReadScene, at: number): SeenAgy {
  const seen = scene.agys[at];
  if (seen === undefined) {
    throw new Error(`the scene has no agy ${at}`);
  }
  return seen;
}

/** How many prompts, to any `agy`, gave `text`. */
function givenCount(scene: ReadScene, text: string): number {
  return scene.agys
    .flatMap((seen) => promptsOf(seen.agy).map((_, at) => promptTextOf(seen.agy, at + 1)))
    .filter((given) => given.includes(text)).length;
}

function resultCount(scene: ReadScene): number {
  return scene.harness.emitted.filter((line) => line.type === "result").length;
}

/** The person sends a message, and it is given to the first `agy` as its prompt number `nth`. */
async function send(
  scene: ReadScene,
  message: { readonly uuid: string; readonly text: string },
  nth: number,
): Promise<void> {
  scene.send(message.uuid, message.text);
  await waitUntil(() => promptsOf(agyAt(scene, 0).agy).length === nth, `${message.uuid} given to agy`);
  await scene.quiet();
}

async function stop(scene: ReadScene, id: string): Promise<void> {
  await scene.control(id, { subtype: "interrupt" });
  await scene.quiet();
}

/** Every prompt any `agy` holds is answered, and Desktop's input closes. */
async function finishAll(scene: ReadScene): Promise<void> {
  for (const seen of scene.agys) {
    for (let nth = 1; nth <= promptsOf(seen.agy).length; nth += 1) {
      seen.finish(nth, END_TURN);
    }
  }
  await scene.quiet();
  await scene.end();
}

function isResultOf(uuid: string): (line: JsonRecord) => boolean {
  return (line: JsonRecord): boolean => line.type === "result" && line.user_message_uuid === uuid;
}

function backgroundStep(task: string): WakeupTranscriptStep {
  return {
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${task}`,
    backgroundTaskId: task,
    backgroundDescription: "dev server",
  };
}

test("a read whose text matches no prompt is the read of the oldest message agy holds: shown then, and not given again at a Stop", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  await send(scene, { uuid: "u-2", text: ASIDE }, 2);
  // `agy` wrote the text with a space the prompt did not have, as about one read in seventy is written.
  scene.step({ kind: "user_input", content: `<USER_REQUEST>\n${ASIDE} \n</USER_REQUEST>` });
  await scene.quiet();
  const shownAtRead = shownOf(scene);
  await stop(scene, "stop-1");
  await finishAll(scene);

  expect(shownAtRead).toEqual(["echo u-1", "echo u-2"]);
  expect(givenCount(scene, ASIDE)).toBe(1);
  expect(shownOf(scene)).toEqual(["echo u-1", "echo u-2", "result u-1 cancelled"]);
});

test("with no transcript watched, a message given mid-turn is shown as it is given, and Stops give nothing again", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" }, false);
  await send(scene, { uuid: "u-2", text: ASIDE }, 2);
  const shownAtHandover = shownOf(scene);
  for (const id of ["stop-1", "stop-2", "stop-3"]) {
    await stop(scene, id);
  }
  const shownAfterStops = shownOf(scene);
  await finishAll(scene);

  expect(shownAtHandover).toEqual(["echo u-1", "echo u-2"]);
  expect(givenCount(scene, ASIDE)).toBe(1);
  expect(shownAfterStops).toEqual(["echo u-1", "echo u-2", "result u-1 cancelled"]);
});

test("with no transcript watched, a turn agy finishes shows a message given in it as it was given", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" }, false);
  await send(scene, { uuid: "u-2", text: ASIDE }, 2);
  const shownAtHandover = shownOf(scene);
  agyAt(scene, 0).finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await finishAll(scene);

  expect(shownAtHandover).toEqual(["echo u-1", "echo u-2"]);
  expect(shownOf(scene)).toEqual(["echo u-1", "echo u-2", "result u-1 end_turn"]);
});

/** `agy` exits holding `u-2` unread; the next `agy` is given it again, and reads that prompt `reads` times. */
async function exitHoldingUnread(scene: ReadScene, reads: number): Promise<SeenAgy> {
  const next = agyAt(scene, 1);
  await send(scene, { uuid: "u-2", text: ASIDE }, 2);
  agyAt(scene, 0).exit();
  await waitUntil(() => promptsOf(next.agy).length === 1, "the unread message given to the next agy");
  await scene.quiet();
  scene.step(backgroundStep("srv/1"));
  for (let read = 0; read < reads; read += 1) {
    scene.read(1, 1);
  }
  return next;
}

const READS: readonly [number, string][] = [
  [1, "once"],
  [2, "twice, as if it read the copy the lost one kept too"],
];

for (const [reads, how] of READS) {
  test(`after agy exits holding a message unread, the next agy given it again and reading it ${how} ends that turn at its reply`, async () => {
    const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
    const next = await exitHoldingUnread(scene, reads);
    scene.step({
      kind: "planner",
      thinking: "",
      content: "Started it; here is the aside.",
      toolCalls: [],
      usage: undefined,
    });
    await waitUntil(() => resultCount(scene) === 2, "the result of the turn given again, at agy's reply");
    await finishAll(scene);

    expect(promptTextOf(next.agy, 1)).toBe(ASIDE);
    expect(shownOf(scene)).toEqual(["echo u-1", "result u-1 error", "echo u-2", "result u-2 end_turn"]);
  });
}

test("after agy exits holding a message unread, a later message in the same words given to the next agy is read as its own, and not given again at a Stop", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  const next = await exitHoldingUnread(scene, 1);
  next.finish(1, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the result of the turn given again");
  scene.send("u-3", "Count again");
  await waitUntil(() => promptsOf(next.agy).length === 2, "the next message given to agy");
  scene.read(1, 2);
  await scene.quiet();
  scene.send("u-4", ASIDE);
  await waitUntil(() => promptsOf(next.agy).length === THIRD, "the message in the same words given to agy");
  scene.read(1, THIRD);
  await scene.quiet();
  const shownBeforeStop = shownOf(scene);
  await stop(scene, "stop-1");
  await finishAll(scene);

  expect(shownBeforeStop).toEqual([
    "echo u-1",
    "result u-1 error",
    "echo u-2",
    "result u-2 end_turn",
    "echo u-3",
    "echo u-4",
  ]);
  expect(promptsOf(next.agy)).toHaveLength(THIRD);
});

test("three messages agy was stopped holding unread are given again as one prompt, in the order sent, a blank line before each after the first, and each shown at agy's read", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const seen = agyAt(scene, 0);
  await send(scene, { uuid: "u-2", text: "run the tests" }, 2);
  await send(scene, { uuid: "u-3", text: "then push" }, THIRD);
  await send(scene, { uuid: "u-4", text: "80 more times" }, THIRD + 1);
  await stop(scene, "stop-1");
  await waitUntil(() => promptsOf(seen.agy).length === LAST_OF_THREE, "the three messages given again");
  for (let nth = 2; nth <= LAST_OF_THREE; nth += 1) {
    scene.read(0, nth);
  }
  seen.finish(LAST_OF_THREE, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the result of the turn they make");
  await finishAll(scene);

  expect(promptTextOf(seen.agy, LAST_OF_THREE)).toBe("run the tests\n\nthen push\n\n80 more times");
  expect(shownOf(scene)).toEqual([
    "echo u-1",
    "result u-1 cancelled",
    "echo u-2",
    "echo u-3",
    "echo u-4",
    "result u-2 end_turn",
  ]);
});

test("a read of a message agy was stopped holding, written as the Stop's result goes, shows it, and it is not given again", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
  const seen = agyAt(scene, 0);
  await send(scene, { uuid: "u-2", text: ASIDE }, 2);
  // `agy` writes a read after it answered the prompt's request (measured, agy 1.5.17): here, as the result is sent.
  scene.atLine(isResultOf("u-1"), () => scene.read(0, 2));
  await stop(scene, "stop-1");
  await finishAll(scene);

  expect(promptsOf(seen.agy)).toHaveLength(2);
  expect(shownOf(scene)).toEqual(["echo u-1", "result u-1 cancelled", "echo u-2"]);
});
