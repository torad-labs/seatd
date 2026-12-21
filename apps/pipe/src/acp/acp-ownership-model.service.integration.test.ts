import { afterAll, expect, test } from "bun:test";
import fc from "fast-check";
import { endOwned } from "./_acp-owned-processes.ts";
import { ACCEPTED, nameOf } from "./_acp-ownership-accepted.ts";
import { defineLanePart, ENDS_CONNECTION, LANES, RUNS, SEED } from "./_acp-ownership-model-lanes.ts";
import { modelOpsArb } from "./_acp-ownership-model-openings.ts";
import { FIRST_STEP, type ModelOp } from "./_acp-ownership-model-ops.ts";
import { playedOver } from "./_acp-ownership-played.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * The generated ownership model: random orderings of what `agy`, Desktop, a launcher, the host and a writer of the
 * runtime folder can do (`_acp-ownership-model-ops.ts`), each played through real sessions, translators, hooks,
 * shims, folders, leases and shells, with the ownership invariants checked after every operation
 * (`_acp-ownership-model-checks.ts`). Whose a command is and what evidence is unknown are kept by the run itself,
 * beside the system under test, and nothing of the translator's own is replaced. A failure is shrunk to the few
 * operations that make it and printed with the seed that replays it.
 *
 * The seed is fixed and written in `_acp-ownership-model-lanes.ts`, so a run is the same run everywhere. Each lane's 60 runs are three parts of 20,
 * each part a file of its own, so that the slowest file is a third of a lane and the parts can be cut across shards
 * without changing any run.
 *
 * `SEATD_OWNERSHIP_SURVEY=1` plays the same runs to the end without failing at the first violation and prints every
 * kind of violation found with the shortest run that showed it, one line for each lane part: what the model finds,
 * as a list. Run all three part files to see all 60 runs of a lane.
 *
 * The deterministic sequences it must find are in `acp-ownership-named.service.integration.test.ts`.
 */

afterAll(endOwned);
afterAll(sayWaits);

for (const lane of LANES) {
  defineLanePart(lane, 0, process);
}

/** Whether the operation says something of call `b`, or ends the connection the run began on. */
function isOfFirstUse(op: ModelOp): boolean {
  const isOfCall =
    (op.kind === "witness" || op.kind === "background" || op.kind === "end") && op.call === "b";
  return isOfCall || (op.kind === "open" && op.call === "b") || ENDS_CONNECTION.has(op.kind);
}

/**
 * Whether a run is the shape a turn's end makes: the turn ends over call `b`'s first use while nothing was said of
 * it, the hook is then asked early about the id's next use on the same connection with that use not drawn, and a
 * Stop of the first use's row comes after.
 */
function isCutOffAsked(ops: readonly ModelOp[]): boolean {
  const cut = ops.findIndex((op) => op.kind === "turnEnd");
  const unseen = ops.findIndex((op, at) => at > cut && isOfFirstUse(op));
  const next = ops[unseen];
  const isUntouched = cut >= 0 && !ops.slice(0, cut).some(isOfFirstUse);
  const isNextUnseen = next?.kind === "witness" && next.isEarly;
  const isAsked = ops.some((op, at) => at > unseen && op.kind === "stop" && op.row === 0);
  return isUntouched && isNextUnseen && isAsked;
}

test("the lanes' own runs include a turn ended over an open call, its id's next use announced unseen, and a Stop of the first use's row", () => {
  const runs = LANES.flatMap((lane) => fc.sample(modelOpsArb, { numRuns: RUNS, seed: SEED + lane }));
  const shaped = runs.filter(isCutOffAsked);
  const ends = new Set(shaped.flatMap((ops) => ops.filter((op) => op.kind === "turnEnd").map((op) => op.by)));
  expect({ isGenerated: shaped.length > 0, ends: [...ends].sort() }).toEqual({
    isGenerated: true,
    ends: ["cancel", "itself"],
  });
});

test("the lanes' own runs press Stops with only some of their writes kept, the first two in either order and neither", () => {
  const runs = LANES.flatMap((lane) => fc.sample(modelOpsArb, { numRuns: RUNS, seed: SEED + lane }));
  const kept = new Set(
    runs.flatMap((ops) =>
      ops.flatMap((op) => {
        if (op.kind !== "unwritten") {
          return [];
        }
        return [`${op.kept[0] === true}/${op.kept[1 % op.kept.length] === true}`];
      }),
    ),
  );
  expect([...kept].sort()).toEqual(["false/false", "false/true", "true/false", "true/true"]);
});

test("the model sees a command ended by a signal no Stop of its own invocation sent, so a run with none found has looked", async () => {
  // Nothing under test sends this signal: the test ends the command itself, after the second operation, with the
  // signal a Stop sends. The same run without it is clean.
  const ops: readonly ModelOp[] = [
    { kind: "witness", call: "b", step: FIRST_STEP, isEarly: false },
    { kind: "background", call: "b", step: FIRST_STEP },
    { kind: "lose" },
  ];
  const stray = await playedOver(ops, { host: process, strayAfter: 1 });
  const clean = await playedOver(ops, { host: process });
  expect({ stray: stray.violations.map(nameOf), clean: clean.violations.map(nameOf) }).toEqual({
    stray: [
      "every other live process runs on and is sent no signal: a command was ended by an operation that stops " +
        "nothing (after operation 1, background)",
    ],
    clean: [],
  });
});

test("the table of accepted exceptions names who accepted each entry", () => {
  expect(ACCEPTED.filter((accepted) => accepted.acceptedBy.trim() === "")).toEqual([]);
});
