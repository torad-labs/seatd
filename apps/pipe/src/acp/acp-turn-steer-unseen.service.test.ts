import { expect, test } from "bun:test";
import { updateEnvelope } from "./_acp-fake.ts";
import {
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { shownOf } from "./_acp-steer-read-shown.ts";

/*
 * A read seen decides; with none, a Stop, an exit or a failure gives a message again, to the same `agy` only once
 * without a read of its seen since. A message steered for the first time to an `agy` whose transcript has shown no
 * read of its own prompts is shown as it is given and not given again, as on main. And a read that could be of a copy a lost `agy` kept or of the prompt given again carrying
 * it is the read of every message either carried: a message taken as read too soon is shown early, and is not given
 * again should this `agy` too exit before it reads the prompt it holds, while one left unread would be given to `agy`
 * once more and run twice.
 */

const ASIDE = "An aside";
const LONG_REPEATS = 3;
const LONG =
  "Please go through every file in the repository and write a summary of what each module does, ".repeat(
    LONG_REPEATS,
  );
const CUT_AT = 40;
const FINISH_ROUNDS = 4;
/** The first `agy`, the one relaunched after it exits, and one more should that one exit too. */
const THREE_AGYS = 3;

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

/** `agy` number `at` runs a command to its end: a step of its own finishes. */
function act(scene: ReadScene, at: number, id: string): void {
  const { agy } = agyAt(scene, at);
  agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId: id, title: "run_command", kind: "execute" }),
  );
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "completed",
      rawOutput: "ok",
    }),
  );
}

async function send(scene: ReadScene, uuid: string, text: string): Promise<void> {
  scene.send(uuid, text);
  await scene.quiet();
}

/** Desktop presses Stop `ids.length` times; how many prompts gave `text` after each. */
async function stops(scene: ReadScene, ids: readonly string[], text: string): Promise<readonly number[]> {
  const counts: number[] = [];
  for (const id of ids) {
    await scene.control(id, { subtype: "interrupt" });
    await scene.quiet();
    counts.push(givenCount(scene, text));
  }
  return counts;
}

/** Every prompt any `agy` holds is answered, again as long as more are given, and Desktop's input closes. */
async function finishAll(scene: ReadScene): Promise<void> {
  for (let round = 0; round < FINISH_ROUNDS; round += 1) {
    for (const seen of scene.agys) {
      for (let nth = 1; nth <= promptsOf(seen.agy).length; nth += 1) {
        seen.finish(nth, END_TURN);
      }
    }
    await scene.quiet();
  }
  await scene.end();
}

function echoCount(scene: ReadScene, uuid: string): number {
  return shownOf(scene).filter((line) => line === `echo ${uuid}`).length;
}

test("a relaunched agy whose transcript shows nothing is given a steered message once through three Stops, and shown once, as on main", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  agyAt(scene, 0).finish(1, END_TURN);
  await scene.quiet();
  agyAt(scene, 0).exit();
  await scene.quiet();
  await send(scene, "u-3", "Count again");
  await send(scene, "u-4", ASIDE);
  act(scene, 1, "c-9");
  await scene.quiet();
  const perStop = await stops(scene, ["s-1", "s-2", "s-3"], ASIDE);
  const shownAfterStops = shownOf(scene);
  await finishAll(scene);

  expect(perStop).toEqual([1, 1, 1]);
  expect(shownAfterStops).toContain("result u-3 cancelled");
  expect(echoCount(scene, "u-4")).toBe(1);
});

test("a step the agy before wrote late, seen after the relaunch, is not the new agy's: a steered message is still given to it once through three Stops", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  agyAt(scene, 0).finish(1, END_TURN);
  await scene.quiet();
  agyAt(scene, 0).exit();
  await scene.quiet();
  await send(scene, "u-3", "Count again");
  scene.step({
    kind: "tool_result",
    status: "DONE",
    content: "ok",
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  });
  await scene.quiet();
  await send(scene, "u-4", ASIDE);
  act(scene, 1, "c-10");
  await scene.quiet();
  const perStop = await stops(scene, ["s-1", "s-2", "s-3"], ASIDE);
  await finishAll(scene);

  expect(perStop).toEqual([1, 1, 1]);
  expect(echoCount(scene, "u-4")).toBe(1);
});

test("a relaunched agy that read its first prompt and then shows no more is given a steered message again at the first Stop only, however many Stops follow", async () => {
  const scene = await startReadScene(THREE_AGYS, { uuid: "u-1", text: "Count tilings" });
  agyAt(scene, 0).finish(1, END_TURN);
  await scene.quiet();
  agyAt(scene, 0).exit();
  await scene.quiet();
  await send(scene, "u-3", "Count again");
  scene.read(1, 1);
  await scene.quiet();
  await send(scene, "u-2", ASIDE);
  act(scene, 1, "c-14");
  await scene.quiet();
  const perStop = await stops(scene, ["s-1", "s-2", "s-3"], ASIDE);
  agyAt(scene, 1).exit();
  await scene.quiet();
  const afterExit = givenCount(scene, ASIDE);
  await finishAll(scene);

  expect(perStop).toEqual([2, 2, 2]);
  expect(afterExit).toBe(2);
  // Never read, it is never shown as taken in: the stopped turn's result answers it.
  expect(echoCount(scene, "u-2")).toBe(0);
});

/**
 * A watched `agy` exits holding a steered message unread; the relaunched one, whose transcript shows nothing, is given
 * it again and acts. The exit says `agy` did not act on it, and so does each Stop: it is given again at the first, and
 * to the same `agy` no more without a read of its seen since.
 */
async function heldThroughRelaunch(scene: ReadScene): Promise<number> {
  await send(scene, "u-2", ASIDE);
  agyAt(scene, 0).exit();
  await scene.quiet();
  const afterExit = givenCount(scene, ASIDE);
  act(scene, 1, "c-12");
  await scene.quiet();
  return afterExit;
}

test("a message a watched agy exited holding, given again to a relaunched agy whose transcript shows nothing, is given once more at the first of three Stops only, and the turn has its result", async () => {
  const scene = await startReadScene(THREE_AGYS, { uuid: "u-1", text: "Count tilings" });
  const afterExit = await heldThroughRelaunch(scene);
  const perStop = await stops(scene, ["s-1", "s-2", "s-3"], ASIDE);
  const shownAfterStops = shownOf(scene);
  await finishAll(scene);

  expect(perStop).toEqual([afterExit + 1, afterExit + 1, afterExit + 1]);
  expect(shownAfterStops.some((line) => line.startsWith("result "))).toBe(true);
  expect(echoCount(scene, "u-2")).toBe(0);
});

test("a message a watched agy exited holding, given again to a relaunched agy whose transcript shows nothing, is given once to a third agy when that one exits too", async () => {
  const scene = await startReadScene(THREE_AGYS, { uuid: "u-1", text: "Count tilings" });
  const afterExit = await heldThroughRelaunch(scene);
  agyAt(scene, 1).exit();
  await scene.quiet();
  const afterSecondExit = givenCount(scene, ASIDE);
  await finishAll(scene);

  expect(afterSecondExit).toBe(afterExit + 1);
  expect(echoCount(scene, "u-2")).toBe(1);
});

/**
 * `agy` exits holding a long message and a short one unread; the next `agy` is given both in one prompt, and its
 * transcript shows a read cut short inside the long one, which could be of the copy the lost `agy` kept or of that
 * prompt. `agy` acts, and the person presses Stop.
 */
async function cutReadAfterExit(scene: ReadScene): Promise<void> {
  await send(scene, "u-2", LONG);
  await send(scene, "u-3", "then push");
  agyAt(scene, 0).exit();
  await scene.quiet();
  scene.step({ kind: "user_input", content: `<USER_REQUEST>\n${LONG.slice(0, CUT_AT)}`, isTruncated: true });
  await scene.quiet();
}

test("a cut read that could be of a lost agy's copy or of the prompt given again is the read of both messages: neither is given a third time at a Stop", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  await cutReadAfterExit(scene);
  const shownAtRead = shownOf(scene);
  act(scene, 1, "c-11");
  await scene.quiet();
  const perStop = await stops(scene, ["s-1"], "then push");
  await finishAll(scene);

  expect(promptTextOf(agyAt(scene, 1).agy, 1)).toContain("then push");
  expect(shownAtRead).toContain("echo u-3");
  expect(perStop).toEqual([2]);
  expect(echoCount(scene, "u-3")).toBe(1);
});

test("where a resumed agy reads the lost copy first, its later read of the prompt given again changes nothing: the short message, shown at the copy's read, is given no third time", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  await cutReadAfterExit(scene);
  // The cost of crediting both: the short message is shown at the copy's read, before `agy` reads the prompt carrying
  // it, which it still holds and reads next.
  const shownBeforeOwnRead = shownOf(scene);
  scene.read(1, 1);
  await scene.quiet();
  const perStop = await stops(scene, ["s-1"], "then push");
  await finishAll(scene);

  expect(shownBeforeOwnRead).toContain("echo u-3");
  expect(perStop).toEqual([2]);
  expect(echoCount(scene, "u-3")).toBe(1);
});
