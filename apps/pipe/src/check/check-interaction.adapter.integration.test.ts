import { afterAll, beforeAll, expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createInteractionTrace } from "../acp/acp-interaction.service.ts";
import { interactionWitnessOf } from "../acp/acp-interaction-witness.adapter.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import {
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { followWitness, WITNESS_FILE } from "./check-interaction.adapter.ts";
import { readWitness, wordDigestsOf } from "./check-interaction-record.policy.ts";
import { observationsOf } from "./check-kept.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The driver witness through real files: the translator's adapter keeps a real trace's facts in a check run's
 * witness file, the check's adapter puts them on the timeline, and the kept timeline reads them back the same. This
 * protects that the witness holds what a judge needs (the trace's place, generation, turn, opener, confirmed
 * contributors, outcome and the reply's digests) and no word of the conversation; that a translator the run did not
 * mark keeps none, and the file's name is never left for a child; and that a line which is not a whole witness, or
 * an old kept run with none, is read without one.
 */

const WITNESS: string = SEATD_VARIABLE.checkInteractionWitness.current;
const CHECK_RUN: string = SEATD_VARIABLE.agentCheckRun.current;
const A = "5eed0000-0000-4000-8000-0000000000a1";
const S = "5eed0000-0000-4000-8000-0000000000c3";
const REPLY = "The word is ALPHA, as asked.";
const quiet = (): void => undefined;
/** The file's one folder; each case keeps its files under a name of its own in it. */
const shared = { folder: "" };

beforeAll(() => {
  shared.folder = makePrivateFolderSync("/tmp", "seatd-witness-");
});

afterAll(() => {
  removeFolderSync(shared.folder);
});

function pathOf(name: string): string {
  return `${shared.folder}/${name}`;
}

/** A person's turn, with a steer `agy` read, ended with its reply, as the bridge tells it to the trace. */
function tellOneTurn(observe: Parameters<typeof createInteractionTrace>[0]["observe"]): void {
  const trace = createInteractionTrace({ source: "session-1", observe });
  const connection = {};
  trace.bind(connection, undefined);
  trace.admit(A, { origin: "desktop", isAnonymous: false });
  trace.dispatch(connection, [A]);
  trace.openTurn(connection, A);
  trace.admit(S, { origin: "desktop", isAnonymous: false });
  trace.dispatch(connection, [S]);
  trace.confirm(connection, { input: S, evidence: "read" });
  trace.turnOutput(connection, { kind: "text", text: REPLY });
  trace.confirm(connection, { input: A, evidence: "protocol" });
  trace.endTurn(connection, { opener: A, outcome: "succeeded", stopReason: "end_turn" });
}

async function witnessed(file: string): Promise<readonly Observation[]> {
  const seen: Observation[] = [];
  await followWitness(file, (observation: Observation) => seen.push(observation)).poll();
  return seen;
}

test("a marked run's witness keeps the turn a judge needs, reads back the same once kept, and holds no word said", async () => {
  const file = pathOf(`marked-${WITNESS_FILE}`);
  const env = Object.fromEntries([
    [WITNESS, file],
    [CHECK_RUN, "run-1"],
  ]);
  const observe = interactionWitnessOf(env, quiet);
  const isNameLeft = env[WITNESS] !== undefined;
  if (observe === undefined) {
    throw new Error("a marked run keeps a witness");
  }
  tellOneTurn(observe);
  const seen = await witnessed(file);
  for (const observation of seen) {
    appendFileTextSync(pathOf("marked-timeline.jsonl"), `${JSON.stringify(observation)}\n`);
  }
  const kept = observationsOf(readTextSync(pathOf("marked-timeline.jsonl")) ?? "");

  expect(isNameLeft).toBe(false);
  expect(kept).toEqual(seen);
  expect(seen.every((observation) => observation.source === "driver")).toBe(true);
  const record = seen.map((observation) => observation.record).find((each) => each.status === "ended") ?? {};
  expect(record).toMatchObject({
    contributors: [S],
    reply: { length: REPLY.length, evidence: "protocol" },
  });
  const ended = readWitness(record);
  expect(ended).toMatchObject({
    trace: "session-1",
    generation: 1,
    turn: "turn-1",
    opener: A,
    evidence: "protocol",
    outcome: "succeeded",
  });
  const salt = ended?.salt ?? "";
  expect(ended?.replyWords).toEqual(expect.arrayContaining(wordDigestsOf(salt, "alpha")));
  expect(ended?.replyWords).not.toEqual(expect.arrayContaining(wordDigestsOf(salt, "omega")));
  const seqs = seen.map((observation) => readWitness(observation.record)?.seq ?? 0);
  expect(seqs).toEqual([...new Set(seqs)].toSorted((one, other) => one - other));
  const text = (readTextSync(file) ?? "").toLowerCase();
  expect(text).toContain('"status":"ended"');
  for (const said of ["alpha", "asked"]) {
    expect(text).not.toContain(said);
  }
});

test("a translator the run did not mark keeps no witness, and the file's name is still taken out", () => {
  const file = pathOf(`unmarked-${WITNESS_FILE}`);
  const env = Object.fromEntries([[WITNESS, file]]);

  expect(interactionWitnessOf(env, quiet)).toBeUndefined();
  expect(env[WITNESS]).toBeUndefined();
  expect(readTextSync(file)).toBeUndefined();
});

test("a witness line that is not whole is left out, and an old kept run reads with no driver at all", async () => {
  const file = pathOf(`broken-${WITNESS_FILE}`);
  appendFileTextSync(
    file,
    `${JSON.stringify({ at: 1, witness: { kind: "turn", status: "ended", opener: A } })}\n`,
  );
  appendFileTextSync(file, "not json\n");
  const old = [
    JSON.stringify({ at: 1, source: "desktopIn", record: { type: "user", uuid: A } }),
    JSON.stringify({ at: 2, source: "desktopOut", record: Object.fromEntries([["user_message_uuid", A]]) }),
  ].join("\n");

  expect(await witnessed(file)).toEqual([]);
  expect(observationsOf(old).map((observation) => observation.source)).toEqual(["desktopIn", "desktopOut"]);
});
