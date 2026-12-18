import { expect, test } from "bun:test";
import {
  CANCELLED,
  promptsOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { isEchoOf, queueRecordsOf } from "./_acp-steer-read-shown.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * What a person sees of two messages they typed while `agy` worked, which `agy` let go of unread, were given back to it
 * in one prompt, and were let go of unread again: neither is given a third time, and each is answered and leaves the
 * queue. The first is the turn it was given back as, and its result answers it; the second is answered after that
 * result, as stopped when the turn was stopped, by the person or by `agy`, and as not run past a failure. Neither is
 * shown: `agy` showed no read of either.
 */

const THIRD_PROMPT = 3;
const FOURTH_PROMPT = 4;
const FIFTH_PROMPT = 5;
const REFUSED: AcpAnswer = { kind: "refused", code: -32_603, message: "Internal error" };
/** What `agy` answers a prompt it turned away at the door: its own word that it never took it, with an error code. */
const TURNED_AWAY: AcpAnswer = {
  kind: "refused",
  code: -32_603,
  message:
    "Can't add this prompt to session agy-sess-1: the running prompt is waiting for a permission or question " +
    "answer; answer it or send session/cancel, then send this prompt again",
};

function agyOf(scene: ReadScene): SeenAgy {
  const [seen] = scene.agys;
  if (seen === undefined) {
    throw new Error("the scene has no agy");
  }
  return seen;
}

function resultsOf(scene: ReadScene, uuid: string): readonly JsonRecord[] {
  return scene.harness.emitted.filter((line) => line.type === "result" && line.user_message_uuid === uuid);
}

async function stop(scene: ReadScene, id: string): Promise<void> {
  await scene.control(id, wireObject([["subtype", "interrupt"]]));
}

/** Whether a result says the message could not run, and the stop reason it gives. */
function endOf(line: JsonRecord | undefined): readonly unknown[] {
  return [line?.is_error, line?.stop_reason];
}

/** The two messages steered, let go of unread, and given back to `agy` in its fourth prompt. */
async function givenBackScene(
  letGo: (scene: ReadScene, seen: SeenAgy) => Promise<void> | void,
  agys = 1,
): Promise<ReadScene> {
  const scene = await startReadScene(agys, { uuid: "u-1", text: "Run the suite" });
  const seen = agyOf(scene);
  scene.send("u-2", "Also check linux");
  scene.send("u-3", "And the docs");
  await waitUntil(() => promptsOf(seen.agy).length === THIRD_PROMPT, "both messages given");
  await letGo(scene, seen);
  await waitUntil(() => promptsOf(seen.agy).length === FOURTH_PROMPT, "both given back in one prompt");
  return scene;
}

async function settled(scene: ReadScene): Promise<void> {
  await waitUntil(() => resultsOf(scene, "u-3").length > 0, "the second message answered");
  await scene.quiet();
  await scene.end();
}

function unshownAndGone(scene: ReadScene): readonly unknown[] {
  const records = queueRecordsOf(scene);
  return [
    scene.harness.emitted.filter((line) => isEchoOf("u-2")(line) || isEchoOf("u-3")(line)).length,
    records.includes("remove u-2"),
    records.includes("remove u-3"),
    resultsOf(scene, "u-2").length,
    resultsOf(scene, "u-3").length,
  ];
}

test("two messages agy let go of unread at a Stop, given back and stopped again, are each answered once and leave the queue, the second as stopped", async () => {
  const scene = await givenBackScene((stopped) => stop(stopped, "stop-1"));
  await stop(scene, "stop-2");
  await settled(scene);

  expect(promptsOf(agyOf(scene).agy)).toHaveLength(FOURTH_PROMPT);
  expect(unshownAndGone(scene)).toEqual([0, true, true, 1, 1]);
  expect(endOf(resultsOf(scene, "u-3")[0])).toEqual([false, "cancelled"]);
});

test("two messages agy cancelled unread on its own twice are each answered once and leave the queue, the second as stopped", async () => {
  const scene = await givenBackScene((_scene, seen) => seen.finish(THIRD_PROMPT, CANCELLED));
  agyOf(scene).finish(FOURTH_PROMPT, CANCELLED);
  await settled(scene);

  expect(promptsOf(agyOf(scene).agy)).toHaveLength(FOURTH_PROMPT);
  expect(unshownAndGone(scene)).toEqual([0, true, true, 1, 1]);
  expect(endOf(resultsOf(scene, "u-3")[0])).toEqual([false, "cancelled"]);
});

test("two messages agy let go of unread at a Stop and then failed when given back are each answered once and leave the queue, the second as not run", async () => {
  const scene = await givenBackScene((stopped) => stop(stopped, "stop-1"));
  agyOf(scene).finish(FOURTH_PROMPT, REFUSED);
  await settled(scene);

  expect(promptsOf(agyOf(scene).agy)).toHaveLength(FOURTH_PROMPT);
  expect(unshownAndGone(scene)).toEqual([0, true, true, 1, 1]);
  expect(endOf(resultsOf(scene, "u-3")[0])[0]).toBe(true);
  expect(String(resultsOf(scene, "u-3")[0]?.result)).toContain("not sent a third time");
});

test("a message agy let go of unread twice leaves the queue at its turn's end, though agy exits before its answer is written", async () => {
  const scene = await givenBackScene((stopped) => stop(stopped, "stop-1"), 2);
  // `agy` exits as the given-back turn's result is written, before the runner reaches the second message's answer.
  scene.atLine(
    (line) => line.type === "result" && line.user_message_uuid === "u-2",
    () => agyOf(scene).exit(),
  );
  await stop(scene, "stop-2");
  await settled(scene);

  expect(unshownAndGone(scene)).toEqual([0, true, true, 1, 1]);
  expect(scene.agys.flatMap((seen) => promptsOf(seen.agy))).toHaveLength(FOURTH_PROMPT);
});

test("a give-back prompt agy turned away at the door is no give: the message given with it is given again, not spent", async () => {
  const scene = await givenBackScene((stopped) => stop(stopped, "stop-1"));
  const seen = agyOf(scene);
  seen.finish(FOURTH_PROMPT, TURNED_AWAY);
  await waitUntil(
    () => promptsOf(seen.agy).length === FIFTH_PROMPT,
    "the message given again after the door refusal",
  );
  seen.finish(FIFTH_PROMPT, CANCELLED);
  await settled(scene);

  expect(promptsOf(seen.agy)).toHaveLength(FIFTH_PROMPT);
  expect(unshownAndGone(scene)).toEqual([0, true, true, 1, 1]);
  expect(endOf(resultsOf(scene, "u-3")[0])).toEqual([false, "cancelled"]);
});

test("an error agy answers a prompt it took is not a refusal at the door: messages given in it to the agy started after an exit, then let go of unread again, are spent", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Run the suite" });
  const [first, second] = scene.agys;
  if (first === undefined || second === undefined) {
    throw new Error("the scene needs two agys");
  }
  scene.send("u-2", "Also check linux");
  scene.send("u-3", "And the docs");
  await waitUntil(() => promptsOf(first.agy).length === THIRD_PROMPT, "both messages given");
  first.exit();
  await waitUntil(
    () => promptsOf(second.agy).length === 1,
    "both given again with the turn's own to the next agy",
  );
  second.finish(1, REFUSED);
  await waitUntil(() => promptsOf(second.agy).length === 2, "both given back");
  second.finish(2, CANCELLED);
  await settled(scene);

  expect(promptsOf(second.agy)).toHaveLength(2);
  expect(unshownAndGone(scene)).toEqual([0, true, true, 1, 1]);
  expect(endOf(resultsOf(scene, "u-3")[0])).toEqual([false, "cancelled"]);
});
