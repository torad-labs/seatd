import { expect, test } from "bun:test";
import {
  END_TURN,
  promptsOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { isEchoOf } from "./_acp-steer-read-shown.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * A withdrawal of a message `agy` holds unread, waiting in the queue to be given again, from the person's side: it is
 * answered as not withdrawn, and `agy` reads the copy it kept with its next prompt and does not act on it (agy 1.5.32).
 * Nothing takes that copy back, and the translator's read of it would show a withdrawn message: that gap is left for a
 * change of its own, and this keeps the answer as it is until then.
 */

const THIRD_PROMPT = 3;

function agyOf(scene: ReadScene): SeenAgy {
  const [seen] = scene.agys;
  if (seen === undefined) {
    throw new Error("the scene has no agy");
  }
  return seen;
}

function answerOf(reply: JsonRecord | undefined): JsonRecord | undefined {
  return recordField(recordField(reply, "response"), "response");
}

function stopsOf(seen: SeenAgy): number {
  return seen.agy.calls.filter((call) => call.method === "session/cancel").length;
}

function resultCount(scene: ReadScene): number {
  return scene.harness.emitted.filter((line) => line.type === "result").length;
}

test("a withdrawal of a message agy was stopped holding unread, waiting behind an inbox message's turn, is answered as not withdrawn: agy reads the copy it kept", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Run the suite" });
  const seen = agyOf(scene);
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptsOf(seen.agy).length === 2, "u-2 given");
  // The inbox message stops the turn with `u-2` unread, so `u-2` waits in the queue, held by `agy`, while that
  // message's turn runs: the withdrawal finds it there.
  scene.sendLine({
    uuid: "i-1",
    priority: "now",
    seatdInbox: true,
    message: { role: "user", content: "Ship it" },
  });
  await waitUntil(() => promptsOf(seen.agy).length === THIRD_PROMPT, "the inbox message given to agy");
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
  await scene.end();

  expect(answerOf(reply)).toEqual({ cancelled: false });
  expect(stopsAfter).toBe(stopsBefore);
  expect(promptsOf(seen.agy)).toHaveLength(THIRD_PROMPT);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
});
