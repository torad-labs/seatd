import { expect, test } from "bun:test";
import {
  barrier,
  closeScene,
  END_TURN,
  endedTurns,
  factLines,
  frames,
  type InteractionScene,
  interactionScene,
  results,
  say,
  send,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * The trace of a person's turn and of turns `agy` begins on its own, bound to the `agy` connection they ran on, through
 * the real session: each turn has its own begin and end, a turn `agy` began has no input, and once a connection is
 * lost nothing it says reaches the connection that took its place.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
/** A person's turn ends while `agy` already says more of its own, which the bridge holds until the result is out. */
async function turnThenOwnWork(scene: InteractionScene): Promise<void> {
  const [agy] = scene.agys;
  send(scene, A);
  await waitUntil(() => scene.prompts.length === 1, "the prompt");
  say(agy, "Hello A.");
  await barrier(agy);
  const release = scene.wakeup.holdLooks();
  const looked = scene.looks();
  scene.prompts[0]?.resolve(END_TURN);
  await waitUntil(() => scene.looks() > looked, "the turn's end looks at the transcript");
  say(agy, "Background job finished.");
  await barrier(agy);
  release();
  await waitUntil(() => results(scene).length === 2, "both turns ended");
}

test("a person's turn and the turn agy begins while it is finalized each begin and end once, the second with no input", async () => {
  const scene = await interactionScene();
  try {
    await turnThenOwnWork(scene);
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene)).toEqual([
    "generation bound g1",
    `input ${A} admitted - g-`,
    `input ${A} dispatched - g1`,
    `turn turn-1 opened by ${A} g1`,
    `input ${A} entered turn-1 g1`,
    `turn turn-1 ended by ${A} g1`,
    "turn turn-2 opened by self g1",
    "turn turn-2 ended by self g1",
    "generation retired g1",
  ]);
  const [person, own] = endedTurns(scene);
  expect(person).toMatchObject({
    outcome: "succeeded",
    openerEvidence: "protocol",
    reply: { text: "Hello A." },
  });
  expect(own).toMatchObject({
    opener: null,
    outcome: "succeeded",
    reply: { text: "Background job finished." },
  });
  expect(results(scene)).toEqual([`${A} false ""`, `null false ""`]);
  // A turn's end is told before Desktop's result for it.
  const firstEnd = scene.seen.findIndex(
    (seen) => seen.kind === "fact" && seen.fact.kind === "turn" && seen.fact.status === "ended",
  );
  const firstResult = scene.seen.findIndex((seen) => seen.kind === "frame" && seen.line.type === "result");
  expect(firstEnd).toBeGreaterThan(-1);
  expect(firstResult).toBeGreaterThan(firstEnd);
});

test("agy lost mid-turn and opened again: the first connection retires, and only the real resubmission joins the second", async () => {
  const scene = await interactionScene({ agyCount: 2 });
  const [first, second] = scene.agys;
  try {
    send(scene, A);
    await waitUntil(() => scene.prompts.length === 1, "the first prompt");
    scene.prompts[0]?.resolve({ kind: "ended" });
    await waitUntil(() => scene.prompts.length === 2, "the prompt given again to a new agy");
    // The lost one goes on talking: an update, a permission and a second answer, none of the new connection's.
    say(first, "stale words from the lost agy");
    say(second, "Revived reply.");
    await barrier(second);
    scene.prompts[1]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "the turn's result");
    say(first, "later stale words");
  } finally {
    await closeScene(scene);
  }

  expect(factLines(scene)).toEqual([
    "generation bound g1",
    `input ${A} admitted - g-`,
    `input ${A} dispatched - g1`,
    `turn turn-1 opened by ${A} g1`,
    `input ${A} requeued turn-1 g1`,
    `turn turn-1 ended by ${A} g1`,
    "generation retired g1",
    "generation bound g2",
    `input ${A} dispatched - g2`,
    `turn turn-2 opened by ${A} g2`,
    `input ${A} entered turn-2 g2`,
    `turn turn-2 ended by ${A} g2`,
    "generation retired g2",
  ]);
  const [lost, revived] = endedTurns(scene);
  expect(lost?.outcome).toBe("requeued");
  expect(lost?.reply).toBeUndefined();
  expect(revived).toMatchObject({ outcome: "succeeded", reply: { text: "Revived reply." } });
  expect(JSON.stringify(frames(scene))).not.toContain("stale");
});

/** The lost `agy` ends as a process does: its output, then the prompt it held. */
async function loseFirst(scene: InteractionScene): Promise<void> {
  send(scene, A);
  await waitUntil(() => scene.prompts.length === 1, "the first prompt");
  scene.agys[0]?.closeIncoming();
  await waitUntil(
    () => frames(scene).some(({ subtype }) => subtype === "informational"),
    "the loss was seen",
  );
  scene.prompts[0]?.resolve({ kind: "ended" });
}

const GIVEN_BACK = [
  "generation bound g1",
  `input ${A} admitted - g-`,
  `input ${A} dispatched - g1`,
  `turn turn-1 opened by ${A} g1`,
  `input ${A} requeued turn-1 g1`,
  `turn turn-1 ended by ${A} g1`,
  "generation retired g1",
];

test("a message given back by a lost agy, with no other to give it to, is dropped, and Desktop is told once", async () => {
  const scene = await interactionScene({ workingStarts: 1 });
  try {
    await loseFirst(scene);
    await waitUntil(() => results(scene).length === 1, "the turn's result");
  } finally {
    await closeScene(scene);
  }
  expect(factLines(scene)).toEqual([...GIVEN_BACK, `input ${A} dropped turn-1 g1`]);
  expect(results(scene)).toHaveLength(1);
});

test.each([false, true])(
  "a turn whose agy was lost after it began to answer ends as lost in either order (inbox: %s)",
  async (seatdInbox) => {
    for (const isPromptFirst of [true, false]) {
      const scene = await interactionScene({ agyCount: 2 });
      const [first] = scene.agys;
      try {
        send(scene, A, { seatdInbox });
        await waitUntil(() => scene.prompts.length === 1, "the first prompt");
        say(first, "Half a");
        await barrier(first);
        if (isPromptFirst) {
          scene.prompts[0]?.resolve({ kind: "ended" });
        }
        first?.closeIncoming();
        await waitUntil(() => frames(scene).some(({ subtype }) => subtype === "informational"), "the loss");
        scene.prompts[0]?.resolve({ kind: "ended" });
        await waitUntil(() => results(scene).length === 1, "the turn's result");
      } finally {
        await closeScene(scene);
      }
      expect(endedTurns(scene).map(({ outcome }) => outcome)).toEqual(["lost"]);
      expect(
        frames(scene).filter((line) => line.content === "The connection to the agent closed unexpectedly."),
      ).toHaveLength(1);
      const lines = factLines(scene);
      expect(lines.slice(lines.indexOf(`turn turn-1 opened by ${A} g1`) + 1)).toEqual([
        `input ${A} uncertain turn-1 g1`,
        `turn turn-1 ended by ${A} g1`,
        "generation retired g1",
      ]);
    }
  },
);

test("without an observer Desktop is shown exactly what it is shown with one", async () => {
  const observed = await interactionScene();
  const unobserved = await interactionScene({ isObserved: false });
  try {
    await turnThenOwnWork(observed);
    await turnThenOwnWork(unobserved);
  } finally {
    await closeScene(observed);
    await closeScene(unobserved);
  }

  expect(frames(unobserved)).toEqual(frames(observed));
  expect(unobserved.seen.every((seen) => seen.kind === "frame")).toBe(true);
});
