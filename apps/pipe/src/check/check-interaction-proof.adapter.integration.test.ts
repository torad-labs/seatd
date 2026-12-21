import { afterAll, beforeAll, expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  barrier,
  closeScene,
  END_TURN,
  frames,
  type InteractionScene,
  interactionScene,
  results,
  say,
  send,
} from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { interactionWitnessOf } from "../acp/acp-interaction-witness.adapter.ts";
import { makePrivateFolderSync, removeFolderSync } from "../adapters/host-files/check-files.adapter.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { followWitness, WITNESS_FILE } from "./check-interaction.adapter.ts";
import { answerQuestion } from "./check-questions.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * The driver witness from end to end, offline: the real session, observed by the translator's witness adapter into a
 * real file, read back by the check's adapter, judged by the reply question beside what Desktop was shown. This
 * protects that what a real run keeps is enough to tell the first message's own answer from the same words in a turn
 * `agy` began on its own, which leaves that question failed or unanswered, never passed.
 */

const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const CHECK: AgentCheck = shipped(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const shared = { folder: "" };

beforeAll(() => {
  shared.folder = makePrivateFolderSync("/tmp", "seatd-witness-proof-");
});

afterAll(() => {
  removeFolderSync(shared.folder);
});

function shipped(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("no built-in antigravity check");
  }
  return check;
}

/** A real session whose witness the translator's adapter keeps in `file`. */
async function witnessedScene(file: string): Promise<InteractionScene> {
  const env = Object.fromEntries([
    [SEATD_VARIABLE.checkInteractionWitness.current, file],
    [SEATD_VARIABLE.agentCheckRun.current, "run-1"],
  ]);
  const observe = interactionWitnessOf(env, () => undefined);
  if (observe === undefined) {
    throw new Error("a marked run keeps a witness");
  }
  return await interactionScene({ alsoObserve: observe });
}

/** The run's timeline as the check keeps it: what it sent, what Desktop was shown, in order, and the witness. */
async function timelineOf(scene: InteractionScene, file: string): Promise<readonly Observation[]> {
  const sent: Observation = { at: 0, source: "desktopIn", record: { type: "user", uuid: FIRST.uuid } };
  const shown = frames(scene).map(
    (record, index): Observation => ({ at: index + 1, source: "desktopOut", record }),
  );
  const witness: Observation[] = [];
  await followWitness(file, (observation: Observation) => witness.push(observation)).poll();
  return [sent, ...shown, ...witness];
}

function judged(timeline: readonly Observation[]): QuestionResult {
  const endAt = timeline.length + 1;
  return answerQuestion(timeline, {
    check: CHECK,
    run: {
      name: "parallelCommands",
      first: FIRST,
      steered: undefined,
      later: undefined,
      sendNow: undefined,
      anchorAt: 0,
      stopped: undefined,
      endAt,
    },
  });
}

test("the first message's own turn, kept by the real witness, answers the reply question", async () => {
  const file = `${shared.folder}/own-${WITNESS_FILE}`;
  const scene = await witnessedScene(file);
  const [agy] = scene.agys;
  try {
    send(scene, FIRST.uuid);
    await waitUntil(() => scene.prompts.length === 1, "the first message given to agy");
    say(agy, "All DONE.");
    await barrier(agy);
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "its result");
  } finally {
    await closeScene(scene);
  }

  const answer = judged(await timelineOf(scene, file));

  expect(answer.verdict).toBe("passed");
  expect(answer.measures.map((measure) => [measure.name, measure.verdict])).toEqual([
    ["turn ended after the reply", "passed"],
    ["the first message's own turn answered it", "passed"],
  ]);
});

test("the same words said in a turn agy began on its own never pass for the first message", async () => {
  const file = `${shared.folder}/foreign-${WITNESS_FILE}`;
  const scene = await witnessedScene(file);
  const [agy] = scene.agys;
  try {
    send(scene, FIRST.uuid);
    await waitUntil(() => scene.prompts.length === 1, "the first message given to agy");
    say(agy, "Looking.");
    await barrier(agy);
    scene.prompts[0]?.resolve({ kind: "result", result: { stopReason: "cancelled" } });
    await waitUntil(() => results(scene).length === 1, "its result");
    say(agy, "All DONE.");
    await waitUntil(() => results(scene).length === 2, "agy's own turn ended");
  } finally {
    await closeScene(scene);
  }

  const answer = judged(await timelineOf(scene, file));

  expect(answer.verdict).not.toBe("passed");
  expect(answer.measures[1]).toMatchObject({
    name: "the first message's own turn answered it",
    verdict: "failed",
    note: "the first message's turn ended interrupted, not in success",
  });
});
