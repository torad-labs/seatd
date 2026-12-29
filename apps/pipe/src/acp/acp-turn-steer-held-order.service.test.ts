import { expect, test } from "bun:test";
import {
  ASIDE,
  choosePlan,
  exited,
  given,
  holdingUnread,
  type Reopening,
  sendNow,
  THIRD_PROMPT,
  URGENT,
} from "./_acp-held-order-scene.ts";
import { END_TURN, type ReadScene } from "./_acp-steer-read-scene.ts";
import { shownOf } from "./_acp-steer-read-shown.ts";
import { promptCalls } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * Where `u-2`, which `agy` let go of unread, waits to be given again: ahead of what was typed after it, behind the
 * message the person sent now, and behind a mode change they made before typing that. In `reopening` a message is typed
 * for later, which stays behind it. In the others one was reached by a Stop, and its answer comes before `u-2`, which is
 * one Desktop sent on its own: a Stop reaches only what the person typed.
 */

async function typeForLater(scene: ReadScene): Promise<void> {
  scene.sendLine({ uuid: "u-3", priority: "later", message: { role: "user", content: "Then push" } });
  await scene.quiet();
}

/** `agy` was given `u-2` again and exited. As it is opened once more, the person does `then`. */
async function reopening(...then: readonly ((scene: ReadScene) => Promise<void>)[]): Promise<Reopening> {
  const { scene, first } = await holdingUnread(2);
  await scene.control("stop-1", { subtype: "interrupt" });
  await waitUntil(() => promptCalls(first.agy).length === THIRD_PROMPT, "u-2 given again");
  const opening = await exited(scene, first);
  for (const act of then) {
    await act(scene);
  }
  return opening;
}

/** `agy` exited and `u-2` runs on the next one. While that was opened, `u-3` was sent and stopped, then the mode changed. */
async function pastStopped(): Promise<Reopening> {
  const { scene, first } = await holdingUnread(2, "task-notification");
  const opening = await exited(scene, first);
  scene.send("u-3", "Then push");
  await scene.quiet();
  await scene.control("stop-1", { subtype: "interrupt" });
  await choosePlan(scene);
  opening.hold.release();
  await waitUntil(() => promptCalls(opening.next.agy).length === 1, "u-2 given again");
  return opening;
}

/** `agy` finishes its first prompt, then `u-3`'s, which goes last, and Desktop's input closes. */
async function finishBoth({ scene, next }: Reopening): Promise<void> {
  next.finish(1, END_TURN);
  await waitUntil(() => promptCalls(next.agy).length === 2, "u-3 given to agy");
  next.finish(2, END_TURN);
  await scene.end();
}

test("Send now goes ahead of a message agy let go of unread while another waits", async () => {
  const opening = await reopening(choosePlan, typeForLater);
  expect(await sendNow(opening.scene)).toBe("applied");
  opening.hold.release();

  expect(await given(opening.scene, opening.next, 1)).toEqual(["plan", `${URGENT}\n\n${ASIDE}`]);
  await finishBoth(opening);
});

test("a mode change goes ahead of a message agy let go of unread while another waits", async () => {
  const opening = await reopening(choosePlan, typeForLater);
  await opening.scene.control("stop-2", { subtype: "interrupt" });
  opening.hold.release();

  expect(await given(opening.scene, opening.next, 1)).toEqual(["plan", ASIDE]);
  await finishBoth(opening);
});

test("a mode change waits for a message typed before it, and so for the one agy let go of before that", async () => {
  const opening = await reopening(typeForLater, choosePlan);
  await opening.scene.control("stop-2", { subtype: "interrupt" });
  opening.hold.release();

  expect(await given(opening.scene, opening.next, 1)).toEqual(["default", ASIDE]);
  opening.next.finish(1, END_TURN);
  expect(await given(opening.scene, opening.next, 2)).toEqual(["default", "Then push"]);
  opening.next.finish(2, END_TURN);
  await opening.scene.end();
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
