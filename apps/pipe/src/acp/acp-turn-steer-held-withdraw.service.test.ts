import { expect, test } from "bun:test";
import { agyAt, answerOf, END_TURN, resultCount, startReadScene, stopsOf } from "./_acp-steer-read-scene.ts";
import { isReplayOf, promptCalls } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A withdrawal of a message `agy` was stopped before it read, waiting in the queue to be given again: `agy` holds
 * nothing of it, so it leaves the queue as any waiting message does, and `agy` is not given it.
 */

const THIRD_PROMPT = 3;

test("a message agy was stopped before it read, waiting behind an inbox message's turn, is withdrawn and never given again", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Run the suite" });
  const seen = agyAt(scene, 0);
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptCalls(seen.agy).length === 2, "u-2 given");
  // The inbox message stops the turn with `u-2` unread, so `u-2` waits in the queue while that message's turn runs:
  // the withdrawal finds it there.
  scene.sendLine({
    uuid: "i-1",
    priority: "now",
    seatdInbox: true,
    message: { role: "user", content: "Ship it" },
  });
  await waitUntil(() => promptCalls(seen.agy).length === THIRD_PROMPT, "the inbox message given to agy");
  const stopsBefore = stopsOf(seen);
  const reply = await scene.control(
    "cancel-1",
    wireObject([
      ["subtype", "cancel_async_message"],
      ["message_uuid", "u-2"],
    ]),
  );
  await scene.quiet();
  const stopsAfter = stopsOf(seen);
  scene.read(0, THIRD_PROMPT);
  seen.finish(THIRD_PROMPT, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the inbox message's result");
  await scene.quiet();
  const given = promptCalls(seen.agy).length;
  for (let nth = THIRD_PROMPT + 1; nth <= given; nth += 1) {
    seen.finish(nth, END_TURN);
  }
  await scene.quiet();
  await scene.end();

  expect(answerOf(reply)).toMatchObject({ cancelled: true });
  expect(stopsAfter).toBe(stopsBefore);
  expect(given).toBe(THIRD_PROMPT);
  expect(scene.harness.emitted.filter(isReplayOf("u-2"))).toEqual([]);
});
