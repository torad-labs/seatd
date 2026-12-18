import { expect, test } from "bun:test";
import { updateEnvelope } from "./_acp-fake.ts";
import {
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  shownOf,
  startReadScene,
} from "./_acp-steer-read-scene.ts";

/*
 * A message first given to `agy` is held for its read, and given again when `agy` lets go of it unread, only once a
 * step of this `agy`'s own transcript was read: one given to a relaunched `agy` whose transcript shows nothing is
 * handled as on main, whatever the one before it showed. And a read that could be of a copy a lost `agy` kept or of the prompt given again carrying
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
