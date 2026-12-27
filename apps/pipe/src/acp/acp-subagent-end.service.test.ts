import { expect, test } from "bun:test";
import { UNCONFIRMED_AT_ONCE_MS } from "./_acp-stop-connection-scene.ts";
import { answerStopQuestion, openStopQuestion, saidBy, stopQuestionsIn } from "./_acp-stop-question.ts";
import {
  CONVERSATION,
  listedAfter,
  namedSubagent,
  replyTo,
  UNTIL_TOLD_MS,
} from "./_acp-subagent-stop-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { SubagentPlace } from "./agy-connection.types.ts";

/*
 * A subagent that goes on after Desktop's Stop told it to end at its next step. `agy`'s own tool ends that one alone;
 * where that does not work, its process is ended, and the person is asked first when other work would end with it.
 */

type Scene = Awaited<ReturnType<typeof namedSubagent>>;

const NOW = "End it now";
const LEAVE = "Let it end by itself";
const SIBLING = "44444444-4444-4444-8444-444444444444";
/** A process that runs nothing else and that `agy`'s model still speaks in. */
const ALONE: SubagentPlace = { beside: [], isInTurn: false, isParked: false };
/** One whose conversation another process has by now, with another subagent in it. */
const PARKED: SubagentPlace = { beside: [SIBLING], isInTurn: false, isParked: true };

/** What `agy` was asked of the subagent, by name and in order. */
function askedOf({ agy }: Scene): readonly string[] {
  const asked = new Set(["stop", "stopSubagent", "act", "endSubagentProcess"]);
  return agy.calls.map(({ method }) => method).filter((method) => asked.has(method));
}

async function questionOf(scene: Scene): Promise<ReturnType<typeof saidBy>> {
  await waitUntil(() => openStopQuestion(scene.emitted) !== undefined, "the question");
  return saidBy(openStopQuestion(scene.emitted));
}

test("a subagent that takes no step is ended by agy's own tool, which names it alone, and the Stop is answered with its end", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS, {
    place: { ...ALONE, beside: [SIBLING], isInTurn: true },
    subagentKillMs: UNTIL_TOLD_MS,
  });
  try {
    scene.press("stop-1");
    await waitUntil(() => askedOf(scene).includes("act"), "agy told to end it");
    const told = String(scene.agy.calls.find(({ method }) => method === "act")?.params.text);
    expect(told).toContain(`Action "kill", ConversationIds ["${CONVERSATION}"]`);
    expect(told).not.toContain(SIBLING);

    scene.confirm();
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "success" });
    expect(scene.ends()).toEqual(["stopped"]);
    expect(askedOf(scene)).toEqual(["stopSubagent", "act"]);
    expect(stopQuestionsIn(scene.emitted)).toEqual([]);
  } finally {
    await scene.finish();
  }
});

test("one that agy's model does not end in time offers to end the process and explains the cache cost", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS, {
    place: ALONE,
    subagentKillMs: UNCONFIRMED_AT_ONCE_MS,
  });
  try {
    scene.press("stop-1");
    const asked = await questionOf(scene);
    expect(asked.question).toContain("warm cache");
    answerStopQuestion(scene, NOW);
    await waitUntil(() => askedOf(scene).includes("endSubagentProcess"), "its process ended");
    scene.confirm();
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "success" });
    await waitUntil(() => scene.ends().length > 0, "the subagent's end");
    expect(scene.ends()).toEqual(["stopped"]);
    expect(stopQuestionsIn(scene.emitted)).toHaveLength(1);
  } finally {
    await scene.finish();
  }
});

test("where its process runs other work the person is asked, with the Stop answered and the row still listed, and what they choose is done", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS, { place: PARKED });
  try {
    scene.press("stop-1");
    expect(await replyTo(scene, "stop-1")).toMatchObject({ subtype: "success" });
    expect(listedAfter(scene, "stop-1")).toEqual([scene.row]);
    const asked = await questionOf(scene);
    expect(asked.question).toContain(SIBLING);
    expect(asked.choices).toEqual([NOW, LEAVE]);
    expect(askedOf(scene)).toEqual(["stopSubagent"]);

    // A second press while they are asked puts no second question.
    scene.press("stop-2");
    expect(await replyTo(scene, "stop-2")).toMatchObject({ subtype: "success" });
    expect(stopQuestionsIn(scene.emitted)).toHaveLength(1);

    answerStopQuestion(scene, NOW);
    await waitUntil(() => askedOf(scene).includes("endSubagentProcess"), "its process ended");
    scene.confirm();
    await waitUntil(() => scene.ends().length > 0, "the subagent's end");
    expect(scene.ends()).toEqual(["stopped"]);
  } finally {
    await scene.finish();
  }
});

test("left to end by itself, nothing is ended, and the next Stop asks again", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS, { place: PARKED });
  try {
    scene.press("stop-1");
    await questionOf(scene);
    answerStopQuestion(scene, LEAVE);
    scene.press("after", "nothing-here");
    await replyTo(scene, "after");
    scene.press("stop-2");
    await questionOf(scene);
    expect(stopQuestionsIn(scene.emitted)).toHaveLength(2);
    expect(askedOf(scene)).toEqual(["stopSubagent", "stopSubagent"]);
    expect(scene.ends()).toEqual([]);
  } finally {
    await scene.finish();
  }
});

test("a subagent that ends while the person is asked withdraws the question", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS, { place: PARKED });
  try {
    scene.press("stop-1");
    await questionOf(scene);
    scene.confirm();
    await waitUntil(() => openStopQuestion(scene.emitted) === undefined, "the question withdrawn");
    expect(scene.ends()).toEqual(["stopped"]);
    expect(askedOf(scene)).toEqual(["stopSubagent"]);
  } finally {
    await scene.finish();
  }
});

test("a turn that would end with the subagent is named in the question, and is stopped first once the person chooses that", async () => {
  const scene = await namedSubagent(UNCONFIRMED_AT_ONCE_MS, {
    place: { ...ALONE, isInTurn: true },
    subagentKillMs: UNCONFIRMED_AT_ONCE_MS,
  });
  try {
    scene.press("stop-1");
    expect((await questionOf(scene)).question).toContain("the turn Gemini is in");
    answerStopQuestion(scene, NOW);
    await waitUntil(() => askedOf(scene).includes("endSubagentProcess"), "its process ended");
    expect(askedOf(scene)).toEqual(["stopSubagent", "act", "stop", "endSubagentProcess"]);
  } finally {
    await scene.finish();
  }
});
