import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";

/*
 * The seat launched with both roots, but its declaration may now list only .shared. A
 * neighbour started 10 s before it, in the same workDir. One rollout, R, is begun in
 * `.agents/launch` 2 s after the seat's process started, inside both processes' windows; another may be
 * begun in `.shared` before the seat's window opens, where only the neighbour's start could find it
 * first.
 */

const TABLE_SHARED = ".shared/sessions";
const TABLE_LAUNCH = ".agents/launch/sessions";
const TABLE_NEIGHBOUR_ONLY = ".neighbour-only/sessions";
/** A link the table makes to `.agents/launch`, so `.alias/sessions` is the folder `.agents/launch/sessions` is. */
const TABLE_ALIAS = ".alias/sessions";

interface TableRow {
  readonly isDeclaredAsLaunched: boolean;
  readonly isNeighbourPlaced: boolean;
  readonly pin:
    | "nobody"
    | "the neighbour's launch"
    | "the neighbour's seat alone"
    | "the seat"
    | "both, the neighbour by its launch"
    | "both seats, the neighbour launched fresh";
  readonly roots: keyof typeof TABLE_NEIGHBOUR_ROOTS;
  readonly hasEarlierRollout: boolean;
}

/** The neighbour harness's roots for each relation to F, and the folder of them its pinned rollout is in. */
const TABLE_NEIGHBOUR_ROOTS = {
  identical: { roots: [TABLE_SHARED, TABLE_LAUNCH], pinFolder: TABLE_SHARED },
  "partly overlapping": { roots: [TABLE_LAUNCH, TABLE_NEIGHBOUR_ONLY], pinFolder: TABLE_LAUNCH },
  "aliased by *": { roots: [".agents/*/sessions"], pinFolder: TABLE_LAUNCH },
  "aliased by a symlink": { roots: [TABLE_ALIAS], pinFolder: TABLE_ALIAS },
  disjoint: { roots: [TABLE_NEIGHBOUR_ONLY], pinFolder: TABLE_NEIGHBOUR_ONLY },
} as const;

const TABLE_LAYOUTS = new Map<string, TranscriptLayout>([
  ["table-launched", { format: "dayFolders", roots: [TABLE_SHARED, TABLE_LAUNCH] }],
  ["table-declared", { format: "dayFolders", roots: [TABLE_SHARED] }],
  ...Object.entries(TABLE_NEIGHBOUR_ROOTS).map(([relation, { roots }]): [string, TranscriptLayout] => [
    `table-${relation}`,
    { format: "dayFolders", roots },
  ]),
]);

/** The seat's process starts ten seconds after the neighbour's, and R is begun two seconds after that. */
const TABLE_SEAT_START_MS: number = PROCESS_START_MS + 10 * SECOND_MS;
const TABLE_R_BEGUN_MS: number = TABLE_SEAT_START_MS + 2 * SECOND_MS;

/** A week before the processes started: a pinned session's rollout, out of every window. */
const A_WEEK_MS = 604_800_000;
const TABLE_PIN_START_MS: number = PROCESS_START_MS - A_WEEK_MS;

/** What the rule answers for the seat: R, its pinned rollout, or none. */
type TableAnswer = "rollout R" | "its pinned rollout" | "none";

export type { TableAnswer, TableRow };
export {
  TABLE_LAUNCH,
  TABLE_LAYOUTS,
  TABLE_NEIGHBOUR_ROOTS,
  TABLE_PIN_START_MS,
  TABLE_R_BEGUN_MS,
  TABLE_SEAT_START_MS,
  TABLE_SHARED,
};
