import { expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import type { StartHold } from "./_acp-start-hold.ts";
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
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Where `u-2`, which `agy` let go of unread, waits to be given again: behind a mode change the person made since and
 * behind the message they sent now, whatever else waits. In `reopening` that is a message typed for later, which stays
 * behind it; in the others it is one a Stop reached, whose answer comes before it.
 */

const ASIDE = "An aside";
const URGENT = "Count hexagons";
const THIRD_PROMPT = 3;
const FOURTH_PROMPT = 4;

interface Reopening {
  readonly scene: ReadScene;
  /** The `agy` being opened. */
  readonly next: SeenAgy;
  readonly hold: StartHold;
}

/** The first of `count` `agy`s runs `u-1` and holds `u-2` unread. */
async function holdingUnread(count: number): Promise<{ readonly scene: ReadScene; readonly first: SeenAgy }> {
  const scene = await startReadScene(count, { uuid: "u-1", text: "Count tilings" });
  const [first] = scene.agys;
  if (first === undefined) {
    throw new Error("the scene has no agy");
  }
  scene.send("u-2", ASIDE);
  await waitUntil(() => promptsOf(first.agy).length === 2, "u-2 given to agy");
  return { scene, first };
}

/** `agy` exits, and the next one is being opened until the hold is released. */
async function exited(scene: ReadScene, first: SeenAgy): Promise<Reopening> {
  const [, next] = scene.agys;
  if (next === undefined) {
    throw new Error("the scene has no second agy");
  }
  const hold = scene.holdNextStart();
  first.exit();
  await waitUntil(hold.isBegun, "agy being opened again");
  return { scene, next, hold };
}

async function choosePlan(scene: ReadScene): Promise<void> {
  scene.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await scene.quiet();
}

/** `agy` was given `u-2` again and exited. As it is opened once more, the mode is changed and `u-3` typed for later. */
async function reopening(): Promise<Reopening> {
  const { scene, first } = await holdingUnread(2);
  await scene.control("stop-1", { subtype: "interrupt" });
  await waitUntil(() => promptsOf(first.agy).length === THIRD_PROMPT, "u-2 given again");
  const opening = await exited(scene, first);
  await choosePlan(scene);
  scene.sendLine({ uuid: "u-3", priority: "later", message: { role: "user", content: "Then push" } });
  await scene.quiet();
  return opening;
}

/** `agy` exited and `u-2` runs on the next one. While that was opened, `u-3` was sent and stopped, then the mode changed. */
async function pastStopped(): Promise<Reopening> {
  const { scene, first } = await holdingUnread(2);
  const opening = await exited(scene, first);
  scene.send("u-3", "Then push");
  await scene.quiet();
  await scene.control("stop-1", { subtype: "interrupt" });
  await choosePlan(scene);
  opening.hold.release();
  await waitUntil(() => promptsOf(opening.next.agy).length === 1, "u-2 given again");
  return opening;
}

/** The mode `agy` was last set to before its `nth` prompt, and that prompt. */
async function given(
  scene: ReadScene,
  { agy }: SeenAgy,
  nth: number,
): Promise<readonly [string | undefined, string]> {
  await waitUntil(() => promptsOf(agy).length === nth, `prompt ${nth} given to agy`);
  await scene.quiet();
  const prompt = promptsOf(agy)[nth - 1];
  const before = agy.calls.slice(
    0,
    agy.calls.findIndex((call) => call.params === prompt),
  );
  const mode = before.findLast((call) => call.method === "session/set_mode");
  return [stringField(mode?.params, "modeId"), promptTextOf(agy, nth)];
}

/** The person sends `u-4` and presses Send now on it: what Desktop is answered. */
async function sendNow(scene: ReadScene): Promise<string | undefined> {
  scene.send("u-4", URGENT);
  const reply = await scene.control(
    "now-1",
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", "u-4"],
      ["priority", "now"],
    ]),
  );
  return stringField(recordField(recordField(reply, "response"), "response"), "outcome");
}

/** `agy` finishes its first prompt, then `u-3`'s, which goes last, and Desktop's input closes. */
async function finishBoth({ scene, next }: Reopening): Promise<void> {
  next.finish(1, END_TURN);
  await waitUntil(() => promptsOf(next.agy).length === 2, "u-3 given to agy");
  next.finish(2, END_TURN);
  await scene.end();
}

test("Send now goes ahead of a message agy let go of unread while another waits", async () => {
  const opening = await reopening();
  expect(await sendNow(opening.scene)).toBe("applied");
  opening.hold.release();

  expect(await given(opening.scene, opening.next, 1)).toEqual(["plan", `${URGENT}\n\n${ASIDE}`]);
  await finishBoth(opening);
});

test("a mode change goes ahead of a message agy let go of unread while another waits", async () => {
  const opening = await reopening();
  await opening.scene.control("stop-2", { subtype: "interrupt" });
  opening.hold.release();

  expect(await given(opening.scene, opening.next, 1)).toEqual(["plan", ASIDE]);
  await finishBoth(opening);
});

test("Send now goes ahead of a message agy let go of unread while a stopped one is still to be answered", async () => {
  const { scene, next } = await pastStopped();
  expect(await sendNow(scene)).toBe("applied");

  expect(await given(scene, next, 2)).toEqual(["plan", `${URGENT}\n\n${ASIDE}`]);
  expect(shownOf(scene).slice(-2)).toEqual(["result u-3 cancelled", "echo u-4"]);
  next.finish(2, END_TURN);
  await scene.end();
});

test("a mode change goes ahead of a message agy let go of unread while a stopped one is still to be answered", async () => {
  const { scene, next } = await pastStopped();
  await scene.control("stop-2", { subtype: "interrupt" });

  expect(await given(scene, next, 2)).toEqual(["plan", ASIDE]);
  expect(shownOf(scene).slice(-1)).toEqual(["result u-3 cancelled"]);
  next.finish(2, END_TURN);
  await scene.end();
});

test("a mode change goes ahead of a message agy let go of unread while a refused steer is answered as stopped", async () => {
  const { scene, first } = await holdingUnread(1);
  first.turnAwayNext();
  scene.send("u-3", "Then push");
  await waitUntil(() => promptsOf(first.agy).length === THIRD_PROMPT, "u-3 turned away");
  await choosePlan(scene);
  await scene.control("stop-1", { subtype: "interrupt" });

  expect(await given(scene, first, FOURTH_PROMPT)).toEqual(["plan", ASIDE]);
  expect(shownOf(scene).slice(-1)).toEqual(["result u-3 cancelled"]);
  first.finish(FOURTH_PROMPT, END_TURN);
  await scene.end();
});

test("a stopped message is answered before one agy let go of unread runs, though that one was waiting first", async () => {
  const { scene, first } = await holdingUnread(2);
  const { next, hold } = await exited(scene, first);
  scene.sendLine({
    uuid: "i-1",
    priority: "now",
    seatdInbox: true,
    message: { role: "user", content: "From the inbox" },
  });
  scene.send("u-3", "Then push");
  await scene.quiet();
  await scene.control("stop-1", { subtype: "interrupt" });
  hold.release();
  await waitUntil(() => promptsOf(next.agy).length === 1, "the inbox's message given");
  next.finish(1, END_TURN);

  expect(await given(scene, next, 2)).toEqual(["default", ASIDE]);
  expect(shownOf(scene).slice(-2)).toEqual(["result i-1 end_turn", "result u-3 cancelled"]);
  next.finish(2, END_TURN);
  await scene.end();
});
