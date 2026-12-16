import { afterAll, expect, test } from "bun:test";
import fc from "fast-check";
import { endOwned } from "./_acp-owned-processes.ts";
import { ACCEPTED, isAccepted, nameOf, type Violation } from "./_acp-ownership-accepted.ts";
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
 * The seed is fixed and written here, so a run is the same run everywhere. The runs are split into lanes, each a
 * test of its own with its own seed, so that a three-core runner plays them side by side.
 *
 * `SEATD_OWNERSHIP_SURVEY=1` plays the same runs to the end without failing at the first violation and prints every
 * kind of violation found with the shortest run that showed it: what the model finds, as a list.
 *
 * The deterministic sequences it must find are in `acp-ownership-named.service.integration.test.ts`.
 */

afterAll(endOwned);
afterAll(sayWaits);

const FIXED_SEED = 20_261_215;
/** The seed of the runs: the fixed one, or another a run is asked to play with `SEATD_OWNERSHIP_SEED`. */
const SEED: number = Number(Bun.env.SEATD_OWNERSHIP_SEED ?? FIXED_SEED);
/**
 * With `SEATD_OWNERSHIP_FOCUS`, only the violations whose line holds these words fail a run, so that a lane shrinks
 * to the fewest operations that make that one kind of failure.
 */
const FOCUS: string = Bun.env.SEATD_OWNERSHIP_FOCUS ?? "";
const LANES = [0, 1, 2];
/** Runs for each lane: a little over a second each on the build box. */
const RUNS = 60;
/** How long a failing lane goes on shrinking; past it the smallest failure found so far stands. */
const SHRINK_MS = 90_000;
const TIMEOUT_MS = 1_200_000;
const IS_SURVEY = Bun.env.SEATD_OWNERSHIP_SURVEY === "1";
/** The operations that end the connection a run began on. */
const ENDS_CONNECTION: ReadonlySet<ModelOp["kind"]> = new Set(["lose", "restart", "crash"]);

/** Each kind of violation a lane's survey saw: how often, and the shortest run that showed it. */
type Surveyed = Map<string, { count: number; ops: readonly ModelOp[]; violation: Violation }>;

function tallied(surveyed: Surveyed, found: readonly Violation[], ops: readonly ModelOp[]): void {
  for (const violation of found) {
    const kind = `${violation.invariant}: ${violation.subject}`;
    const known = surveyed.get(kind);
    if (known === undefined || ops.length < known.ops.length) {
      surveyed.set(kind, { count: (known?.count ?? 0) + 1, ops, violation });
    } else {
      known.count += 1;
    }
  }
}

test.each(LANES)(
  `over any ordering of agent, Desktop, launcher and folder operations, every ownership invariant holds (seed ${SEED}, lane %i)`,
  async (lane) => {
    let shrinkUntil: number | undefined;
    const surveyed: Surveyed = new Map();
    await fc.assert(
      fc.asyncProperty(modelOpsArb, async (ops) => {
        let found: readonly Violation[] = [];
        // Out of time to shrink, a run is not played: the smallest failure found so far stands.
        if (shrinkUntil === undefined || Date.now() < shrinkUntil) {
          const played = await playedOver(ops, { host: process });
          found = played.violations.filter(
            (violation) => !isAccepted(violation) && nameOf(violation).includes(FOCUS),
          );
        }
        if (IS_SURVEY) {
          tallied(surveyed, found, ops);
          found = [];
        }
        if (found.length > 0) {
          shrinkUntil ??= Date.now() + SHRINK_MS;
        }
        expect(found.map(nameOf)).toEqual([]);
      }),
      { numRuns: RUNS, seed: SEED + lane },
    );
    if (IS_SURVEY) {
      const kinds = [...surveyed.entries()].map(([kind, seen]) => ({ kind, ...seen }));
      await Bun.write(Bun.stderr, `ownership survey, lane ${lane}: ${JSON.stringify(kinds)}\n`);
    }
  },
  TIMEOUT_MS,
);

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
