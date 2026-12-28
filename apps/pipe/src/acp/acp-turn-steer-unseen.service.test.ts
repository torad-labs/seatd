import { expect, test } from "bun:test";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { echoesAndWarningsOf, shownOf } from "./_acp-steer-read-shown.ts";

/*
 * A read seen decides; with none, a Stop, an exit or a failure gives a message again, to the same `agy` only once
 * without a read of its seen since. A message steered for the first time to an `agy` whose transcript has shown no
 * read of its own prompts is shown as it is sent, and given again only when `agy` was never given it. And a read of the
 * prompt that gave several messages again is the read of each of them, one `agy` cut short inside the first included.
 */

const ASIDE = "An aside";
const NOT_READ =
  "agy did not show that it read the message above, so it was not given a third time. It is yours to send again.";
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
  agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId: id, title: "run_command", kind: "execute" }));
  agy.emit(
    updateOf({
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

/** What the person is shown of message `uuid` and of `agy` not having read a message, in order. */
function shownUnreadOf(scene: ReadScene, uuid: string): readonly string[] {
  return echoesAndWarningsOf(scene).filter((line) => line === `echo ${uuid}` || line === NOT_READ);
}

test("without a read from the relaunched agy, even a late prior step leaves a steer given and shown once through three Stops", async () => {
  for (const transcript of ["silent", "late result from the previous agy"]) {
    const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
    agyAt(scene, 0).finish(1, END_TURN);
    await scene.quiet();
    agyAt(scene, 0).exit();
    await scene.quiet();
    await send(scene, "u-3", "Count again");
    if (transcript !== "silent") {
      scene.step({
        kind: "tool_result",
        status: "DONE",
        content: "ok",
        backgroundTaskId: undefined,
        backgroundDescription: undefined,
      });
      await scene.quiet();
    }
    await send(scene, "u-4", ASIDE);
    act(scene, 1, "c-9");
    await scene.quiet();
    const perStop = await stops(scene, ["s-1", "s-2", "s-3"], ASIDE);
    const shownAfterStops = shownOf(scene);
    await finishAll(scene);

    expect(perStop, transcript).toEqual([1, 1, 1]);
    expect(shownAfterStops, transcript).toContain("result u-3 cancelled");
    expect(echoCount(scene, "u-4"), transcript).toBe(1);
  }
});

test("a message sent early in a turn that a Stop or an exit ends before agy is given it is the next turn, and shown once", async () => {
  for (const end of ["a Stop", "an exit"]) {
    const scene = await startReadScene(THREE_AGYS, { uuid: "u-1", text: "Count tilings" });
    agyAt(scene, 0).finish(1, END_TURN);
    await scene.quiet();
    agyAt(scene, 0).exit();
    await scene.quiet();
    await send(scene, "u-3", "Count again");
    agyAt(scene, 1).ungiven.add(2);
    await send(scene, "u-4", ASIDE);
    if (end === "a Stop") {
      await scene.control("s-1", { subtype: "interrupt" });
    } else {
      act(scene, 1, "c-15");
      agyAt(scene, 1).exit();
    }
    await scene.quiet();
    const given = givenCount(scene, ASIDE);
    await finishAll(scene);

    expect(given, end).toBe(2);
    expect(echoCount(scene, "u-4"), end).toBe(1);
    expect(
      shownOf(scene).filter((line) => line.startsWith("result u-4")),
      end,
    ).toHaveLength(1);
  }
});

test("a relaunched agy that read its first prompt and then shows no more is given a steered message again at the first Stop only, and the second shows it once as unread, however many Stops follow", async () => {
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
  // Never read, it is not given a third time, and it does not vanish: the second Stop shows it once as the person's
  // own, with the line saying `agy` did not show that it read it, and the third Stop and the exit show nothing more.
  expect(shownUnreadOf(scene, "u-2")).toEqual(["echo u-2", NOT_READ]);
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

test("a message a watched agy exited holding, given again to a relaunched agy whose transcript shows nothing, is given once more: at the first of three Stops only, or to a third agy when that one exits too", async () => {
  const stopped = await startReadScene(THREE_AGYS, { uuid: "u-1", text: "Count tilings" });
  const beforeStops = await heldThroughRelaunch(stopped);
  const perStop = await stops(stopped, ["s-1", "s-2", "s-3"], ASIDE);
  const shownAfterStops = shownOf(stopped);
  await finishAll(stopped);

  expect(perStop).toEqual([beforeStops + 1, beforeStops + 1, beforeStops + 1]);
  expect(shownAfterStops.some((line) => line.startsWith("result "))).toBe(true);
  // Let go of unread at the second Stop too, it is shown once with the line under it, however many Stops follow.
  expect(shownUnreadOf(stopped, "u-2")).toEqual(["echo u-2", NOT_READ]);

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
 * transcript shows it read that prompt, cut short inside the long one.
 */
async function cutReadAfterExit(scene: ReadScene): Promise<void> {
  await send(scene, "u-2", LONG);
  await send(scene, "u-3", "then push");
  agyAt(scene, 0).exit();
  await scene.quiet();
  scene.step({ kind: "user_input", content: `<USER_REQUEST>\n${LONG.slice(0, CUT_AT)}`, isTruncated: true });
  await scene.quiet();
}

test("a cut read of the prompt that gave two messages again is the read of both: neither is given a third time at a Stop", async () => {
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
