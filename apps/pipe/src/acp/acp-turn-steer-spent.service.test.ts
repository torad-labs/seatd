import { expect, test } from "bun:test";
import { parsedRecord } from "./_acp-fake.ts";
import {
  CANCELLED,
  END_TURN,
  promptsOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { echoesAndWarningsOf, queueRecordsOf } from "./_acp-steer-read-shown.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { handoffPromptOf } from "./acp-handoff.policy.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * What a person sees of two messages they typed while `agy` worked, which `agy` let go of unread, were given back to it
 * in one prompt, and were let go of unread again: neither is given a third time, and each is answered and leaves the
 * queue. The first is the turn it was given back as, and its result answers it; the second is answered after that
 * result, as stopped, whether the turn was stopped, by the person or by `agy`, or failed. Neither may vanish,
 * stopped or failed: each is shown once as the person's own message, live and in the transcript, with one
 * line under it saying `agy` did not show that it read it. That line is the person's alone: no prompt of `agy`'s and
 * no hand-over holds it, and a read `agy` shows later adds no second showing. It is said once: the message's result
 * does not repeat it. A message that is not the person's is not shown, and past a failure its result is then the one
 * word of it: an error saying it was not sent a third time.
 */

const THIRD_PROMPT = 3;
const FOURTH_PROMPT = 4;
const FAILED: AgentAnswer = { kind: "refused", message: "Internal error" };
const NOT_READ =
  "agy did not show that it read the message above, so it was not given a third time. It is yours to send again.";
/** What the person is shown of the two messages at a Stop: each once as their own, the line under each. */
const SHOWN_UNREAD: readonly string[] = ["echo u-2", NOT_READ, "echo u-3", NOT_READ];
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
  second: JsonRecord = {},
): Promise<ReadScene> {
  const scene = await startReadScene(agys, { uuid: "u-1", text: "Run the suite" });
  const seen = agyOf(scene);
  scene.send("u-2", "Also check linux");
  scene.sendLine({ uuid: "u-3", message: { role: "user", content: "And the docs" }, ...second });
  await waitUntil(() => promptsOf(seen.agy).length === THIRD_PROMPT, "both messages given");
  await letGo(scene, seen);
  await waitUntil(() => promptsOf(seen.agy).length === FOURTH_PROMPT, "both given back in one prompt");
  return scene;
}

async function answered(scene: ReadScene): Promise<void> {
  await waitUntil(() => resultsOf(scene, "u-3").length > 0, "the second message answered");
  await scene.quiet();
}

async function settled(scene: ReadScene): Promise<void> {
  await answered(scene);
  await scene.end();
}

/** The transcript's rows of the two messages, as the person's own: one for each that was shown. */
function rowsOf(scene: ReadScene): readonly unknown[] {
  return scene.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((row) => row?.type === "user" && (row.uuid === "u-2" || row.uuid === "u-3"))
    .map((row) => row?.uuid);
}

type Fate = Readonly<Record<string, readonly unknown[]>>;

/**
 * What became of the two messages: what the person was shown of them, in order; their rows in the transcript;
 * whether each left Desktop's queue as taken (`dequeue`) or as gone unshown (`remove`); and how often each was
 * answered.
 */
function fateOf(scene: ReadScene): Fate {
  const records = queueRecordsOf(scene);
  const followed = new Set(SHOWN_UNREAD);
  return {
    shown: echoesAndWarningsOf(scene).filter((line) => followed.has(line)),
    rows: rowsOf(scene),
    taken: [records.includes("dequeue u-2"), records.includes("dequeue u-3")],
    gone: [records.includes("remove u-2"), records.includes("remove u-3")],
    answers: [resultsOf(scene, "u-2").length, resultsOf(scene, "u-3").length],
  };
}

const SHOWN_AND_ANSWERED: Fate = {
  shown: SHOWN_UNREAD,
  rows: ["u-2", "u-3"],
  taken: [true, true],
  gone: [false, false],
  answers: [1, 1],
};

/** Everything any `agy` was given, as one text. */
function givenToAgy(scene: ReadScene): string {
  return JSON.stringify(scene.agys.flatMap((seen) => seen.agy.calls));
}

test("two messages agy let go of unread at a Stop and then failed when given back are each shown once with the line under them and answered once, the second as stopped with no second word of why", async () => {
  const scene = await givenBackScene((stopped) => stop(stopped, "stop-1"));
  agyOf(scene).finish(FOURTH_PROMPT, FAILED);
  await settled(scene);

  expect(promptsOf(agyOf(scene).agy)).toHaveLength(FOURTH_PROMPT);
  expect(fateOf(scene)).toEqual(SHOWN_AND_ANSWERED);
  expect(endOf(resultsOf(scene, "u-3")[0])).toEqual([true, "cancelled"]);
  expect(JSON.stringify(resultsOf(scene, "u-3"))).not.toContain("third time");
});

test("a message that is not the person's, let go of unread at a Stop and then failed when given back, is not shown and its result says it was not sent a third time", async () => {
  const scene = await givenBackScene((stopped) => stop(stopped, "stop-1"), 1, {
    origin: { kind: "coordinator" },
  });
  agyOf(scene).finish(FOURTH_PROMPT, FAILED);
  await settled(scene);

  expect(promptsOf(agyOf(scene).agy)).toHaveLength(FOURTH_PROMPT);
  expect(fateOf(scene)).toEqual({
    shown: ["echo u-2", NOT_READ],
    rows: ["u-2"],
    taken: [true, false],
    gone: [false, true],
    answers: [1, 1],
  });
  expect(endOf(resultsOf(scene, "u-3")[0])[0]).toBe(true);
  expect(String(resultsOf(scene, "u-3")[0]?.result)).toContain("not sent a third time");
});

test("messages agy let go of unread twice are each shown once at the Stop with the line under them and leave the queue at the turn's end, though agy exits before the second's answer is written", async () => {
  const scene = await givenBackScene((stopped) => stop(stopped, "stop-1"), 2);
  // `agy` exits as the given-back turn's result is written, before the runner reaches the second message's answer.
  scene.atLine(
    (line) => line.type === "result" && line.user_message_uuid === "u-2",
    () => agyOf(scene).exit(),
  );
  await stop(scene, "stop-2");
  await settled(scene);

  expect(fateOf(scene)).toEqual(SHOWN_AND_ANSWERED);
  expect(scene.agys.flatMap((seen) => promptsOf(seen.agy))).toHaveLength(FOURTH_PROMPT);
  // The line is the person's alone. The messages' own words are rows like any shown message's: a later hand-over
  // tells them as what was said before, and never the line.
  expect(givenToAgy(scene)).not.toContain(NOT_READ);
  const handedOver = handoffPromptOf(scene.harness.transcriptLines.join("\n"));
  expect(handedOver).toContain("User: Also check linux");
  expect(handedOver).toContain("User: And the docs");
  expect(handedOver).not.toContain(NOT_READ);
});

test("messages given again to the agy started after an exit, the first in a turn that fails and the second in one that is stopped, are spent and shown once, also when agy shows their read in a later turn", async () => {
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
  second.finish(1, FAILED);
  await waitUntil(() => promptsOf(second.agy).length === 2, "both given back");
  second.finish(2, CANCELLED);
  await answered(scene);

  expect(promptsOf(second.agy)).toHaveLength(2);
  expect(fateOf(scene)).toEqual(SHOWN_AND_ANSWERED);
  expect(endOf(resultsOf(scene, "u-3")[0])).toEqual([true, "cancelled"]);

  // In the next turn `agy`'s transcript shows it read the prompt that gave both back, long after they were answered.
  scene.send("u-4", "One more");
  await waitUntil(() => promptsOf(second.agy).length === THIRD_PROMPT, "the next message given");
  scene.read(1, 2);
  await scene.quiet();
  second.finish(THIRD_PROMPT, END_TURN);
  await waitUntil(() => resultsOf(scene, "u-4").length > 0, "the next turn answered");
  await scene.end();

  expect(fateOf(scene)).toEqual(SHOWN_AND_ANSWERED);
  expect(givenToAgy(scene)).not.toContain(NOT_READ);
});
