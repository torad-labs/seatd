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
import { END_TURN, type ReadScene, startReadScene } from "./_acp-steer-read-scene.ts";
import { shownOf } from "./_acp-steer-read-shown.ts";
import { promptCalls, promptTextOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * Where a message `agy` did not take in waits again among messages a Stop reached. A Stop reaches only what the person
 * typed: a task's end and a message from the inbox, which Desktop sends on its own, stay between the stopped ones.
 */

const LATER_ASIDE = "A later aside";
const FOURTH_PROMPT = 4;

/**
 * While `agy` is opened again, `i-1` comes from the inbox to run at once, the person does `then` and presses Stop. The
 * turn of `i-1`, which `u-2` is not given in, is running.
 */
async function behindInbox(
  then: (scene: ReadScene) => Promise<void> | void,
): Promise<Omit<Reopening, "hold">> {
  const { scene, first } = await holdingUnread(2, "task-notification");
  const { next, hold } = await exited(scene, first);
  scene.sendLine({
    uuid: "i-1",
    priority: "now",
    seatdInbox: true,
    message: { role: "user", content: "From the inbox" },
  });
  await then(scene);
  await scene.quiet();
  await scene.control("stop-1", { subtype: "interrupt" });
  hold.release();
  await waitUntil(() => promptCalls(next.agy).length > 0, "the inbox's message given");
  return { scene, next };
}

test("a stopped message is answered before one agy let go of unread runs, though that one was waiting first", async () => {
  const { scene, next } = await behindInbox((opening) => opening.send("u-3", "Then push"));
  next.finish(1, END_TURN);

  expect(await given(scene, next, 2)).toEqual(["default", ASIDE]);
  expect(shownOf(scene).slice(-2)).toEqual(["result i-1 end_turn", "result u-3 cancelled"]);
  next.finish(2, END_TURN);
  await scene.end();
});

/** Desktop tells `agy` that a task of its own ended. */
function tellTaskEnded(scene: ReadScene, uuid: string, content: string): void {
  scene.sendLine({ uuid, origin: { kind: "task-notification" }, message: { role: "user", content } });
}

/**
 * While `agy` is opened for `t-1`, `t-2` is told, the person sends each of `typed`, with `t-3` told after the first, and
 * presses Stop. `t-2` is then sent into the turn of `t-1`, whose end comes before `agy` is given it.
 */
async function ungivenPastStopped(...typed: readonly string[]): Promise<Omit<Reopening, "hold">> {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  const [first, next] = scene.agys;
  if (first === undefined || next === undefined) {
    throw new Error("the scene has no two agys");
  }
  first.finish(1, END_TURN);
  await scene.quiet();
  first.exit();
  const hold = scene.holdNextStart();
  tellTaskEnded(scene, "t-1", "A task ended");
  await waitUntil(hold.isBegun, "agy being opened again");
  tellTaskEnded(scene, "t-2", ASIDE);
  for (const [index, uuid] of typed.entries()) {
    if (index > 0) {
      tellTaskEnded(scene, `t-${index + 2}`, LATER_ASIDE);
    }
    scene.send(uuid, "Then push");
  }
  await scene.quiet();
  await scene.control("stop-1", { subtype: "interrupt" });
  next.ungiven.add(2);
  hold.release();
  await waitUntil(() => promptCalls(next.agy).length === 2, "t-2 sent into the turn of t-1");
  return { scene, next };
}

test("a message agy was never given waits behind Send now and a mode change while a stopped one is still to be answered", async () => {
  const { scene, next } = await ungivenPastStopped("u-3");
  await choosePlan(scene);
  expect(await sendNow(scene)).toBe("applied");

  // What waits behind the message sent now goes into its turn at once.
  expect(await given(scene, next, FOURTH_PROMPT)).toEqual(["plan", ASIDE]);
  expect(promptTextOf(next.agy, THIRD_PROMPT)).toBe(URGENT);
  expect(shownOf(scene).slice(-2)).toEqual(["result u-3 cancelled", "echo u-4"]);
  next.finish(FOURTH_PROMPT, END_TURN);
  await scene.end();
});

test("a message agy was never given goes ahead of one sent after it that waits between two stopped ones", async () => {
  const { scene, next } = await ungivenPastStopped("u-3", "u-5");
  await scene.control("stop-2", { subtype: "interrupt" });

  await waitUntil(() => promptCalls(next.agy).length >= THIRD_PROMPT, "the next message given to agy");
  expect(promptTextOf(next.agy, THIRD_PROMPT)).toBe(ASIDE);
  await scene.quiet();
  next.finish(THIRD_PROMPT, END_TURN);
  await waitUntil(() => promptCalls(next.agy).length === FOURTH_PROMPT, "the last message given to agy");
  expect(promptTextOf(next.agy, FOURTH_PROMPT)).toBe(LATER_ASIDE);
  next.finish(FOURTH_PROMPT, END_TURN);
  await scene.end();
});

test("a message agy let go of unread keeps its place ahead of those sent after it between two stopped ones", async () => {
  const { scene, next } = await behindInbox((opening) => {
    tellTaskEnded(opening, "t-3", LATER_ASIDE);
    opening.send("u-3", "Then push");
    tellTaskEnded(opening, "t-4", "A last aside");
    opening.send("u-5", "Then rest");
  });
  await waitUntil(() => promptCalls(next.agy).length === 2, "t-3 sent into the turn of i-1");
  next.ungiven.add(2);
  next.finish(1, END_TURN);

  await waitUntil(() => promptCalls(next.agy).length >= THIRD_PROMPT, "the next message given to agy");
  await scene.quiet();
  const prompts = promptCalls(next.agy).map((_, at) => promptTextOf(next.agy, at + 1));
  expect(prompts.slice(2)).toEqual([ASIDE, LATER_ASIDE, "A last aside"]);
  next.finish(THIRD_PROMPT, END_TURN);
  await scene.end();
});

test("a message agy let go of unread runs in the mode it waited in, though a message sent after a mode change was stopped", async () => {
  const { scene, next } = await behindInbox(async (opening) => {
    await choosePlan(opening);
    opening.send("u-3", "Then push");
  });
  next.finish(1, END_TURN);

  expect(await given(scene, next, 2)).toEqual(["default", ASIDE]);
  expect(shownOf(scene).slice(-2)).toEqual(["result i-1 end_turn", "result u-3 cancelled"]);
  next.finish(2, END_TURN);
  await scene.end();
});

test("two messages that yield to one sent now behind a stopped one keep the order they were sent in", async () => {
  const { scene, next } = await ungivenPastStopped("u-3", "u-5");
  scene.sendLine({ uuid: "u-4", priority: "now", message: { role: "user", content: URGENT } });

  await waitUntil(() => promptCalls(next.agy).length >= THIRD_PROMPT, "the next message given to agy");
  await scene.quiet();
  const prompts = promptCalls(next.agy).map((_, at) => promptTextOf(next.agy, at + 1));
  expect(prompts.slice(2)).toEqual([URGENT, ASIDE, LATER_ASIDE]);
  next.finish(prompts.length, END_TURN);
  await scene.end();
});
