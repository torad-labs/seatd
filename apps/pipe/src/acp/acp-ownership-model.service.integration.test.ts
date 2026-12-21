import { afterAll, expect, test } from "bun:test";
import fc from "fast-check";
import { endOwned } from "./_acp-owned-processes.ts";
import { ACCEPTED, nameOf } from "./_acp-ownership-accepted.ts";
import { defineLanePart, ENDS_CONNECTION, LANES, RUNS, SEED } from "./_acp-ownership-model-lanes.ts";
import { modelOpsArb } from "./_acp-ownership-model-openings.ts";
import { FIRST_STEP, type Kept, type ModelOp } from "./_acp-ownership-model-ops.ts";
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

test("the lanes' own runs press Stops with only some of their writes kept, the first two each put back, kept or kept midway", () => {
  const runs = LANES.flatMap((lane) => fc.sample(modelOpsArb, { numRuns: RUNS, seed: SEED + lane }));
  const kept = new Set(
    runs.flatMap((ops) =>
      ops.flatMap((op) => {
        if (op.kind !== "unwritten") {
          return [];
        }
        return [`${op.kept[0]}/${op.kept[1 % op.kept.length]}`];
      }),
    ),
  );
  const Kinds = ["kept", "midway", "undone"];
  expect([...kept].sort()).toEqual(Kinds.flatMap((first) => Kinds.map((second) => `${first}/${second}`)));
});

/**
 * Past this a played run is hung, not slow: no wait in it counts time, and a Stop of a command that runs on through
 * its signal waits out the connection's whole observation of it, so a loaded machine only makes it take longer.
 */
const TEST_MS = 900_000;

/** A command that runs on through its stop signal, stopped with only `kept` of what that Stop wrote left, and again. */
function stubbornUnwritten(kept: readonly Kept[]): readonly ModelOp[] {
  return [
    { kind: "witness", call: "b", step: FIRST_STEP, isEarly: false, isStubborn: true },
    { kind: "background", call: "b", step: FIRST_STEP },
    { kind: "unwritten", row: 1, kept },
    { kind: "stop", row: 1 },
  ];
}

/** A launch's stop mark, in its folder or in the ledger its root keeps, as a run's note names it. */
const SIGNALLED_MARK = /^(?:signalled\/|seatd-pipe-stops\/signalled-)/u;

/** A row's record, as a run's note names it by the row's id. */
const ROW_RECORD = /^rows\/[^=]+/u;

/** What the run's `unwritten` left of each record its Stop wrote, as its note says. */
function leftOf(trace: readonly string[]): readonly string[] {
  return (trace.find((line) => line.startsWith("unwritten: ")) ?? "").slice("unwritten: ".length).split(", ");
}

test(
  "a Stop's writes left part-way reach the durable states drawn: its mark midway, and the folder's records put back while what is kept beside it stays",
  async () => {
    const midway = await playedOver(stubbornUnwritten(["midway"]), { host: process });
    const restored = await playedOver(stubbornUnwritten(["undone"]), { host: process });
    expect({
      midway: leftOf(midway.trace).filter((record) => record.startsWith("signalled/")),
      restored: leftOf(restored.trace).filter((record) => SIGNALLED_MARK.test(record)),
      violations: [...midway.violations, ...restored.violations].map(nameOf),
      signals: [...midway.signals, ...restored.signals],
    }).toEqual({
      midway: ["signalled/<id>=midway"],
      restored: ["signalled/<id>=undone", "seatd-pipe-stops/signalled-<id>=kept"],
      violations: [],
      signals: [1, 1],
    });
  },
  TEST_MS,
);

test(
  "a Stop left between its intent and the entry kept outside the folder reaches that durable state, and signals nothing more",
  async () => {
    // In the order of their paths, the Stop wrote its row, its mark, the launch's unsignalled record and its entry: of
    // these, only its intent was written before the entry.
    const played = await playedOver(stubbornUnwritten(["undone", "midway", "undone", "undone"]), {
      host: process,
    });
    expect({
      left: leftOf(played.trace).map((record) => record.replace(ROW_RECORD, "rows/<row>")),
      violations: played.violations.map(nameOf),
      signals: played.signals,
    }).toEqual({
      left: [
        "rows/<row>=undone",
        "signalled/<id>=midway",
        "unsignalled/<id>=undone",
        "seatd-pipe-stops/signalled-<id>=undone",
      ],
      violations: [],
      signals: [1],
    });
  },
  TEST_MS,
);

test(
  "the model sees a command ended by a signal no Stop of its own invocation sent, so a run with none found has looked",
  async () => {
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
  },
  TEST_MS,
);

test("the table of accepted exceptions names who accepted each entry", () => {
  expect(ACCEPTED.filter((accepted) => accepted.acceptedBy.trim() === "")).toEqual([]);
});
