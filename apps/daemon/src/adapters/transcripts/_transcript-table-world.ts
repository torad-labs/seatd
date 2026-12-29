import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { type SeatFixture, withHomeResult } from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { writeRollout } from "./_transcript-rollouts.ts";
import {
  TABLE_LAUNCH,
  TABLE_LAYOUTS,
  TABLE_NEIGHBOUR_ROOTS,
  TABLE_PIN_START_MS,
  TABLE_R_BEGUN_MS,
  TABLE_SEAT_START_MS,
  TABLE_SHARED,
  type TableAnswer,
  type TableRow,
} from "./_transcript-table-rows.ts";
import { createTranscriptAdapter, type KnownSeatProcess } from "./transcript.adapter.ts";

const WORK_DIR = "/home/m/shared-checkout";
const SEAT_PIN = "seat-pinned";

/** Whether the neighbour still runs, or when its exit was seen; undefined when it was never seen. */
type TableNeighbourRun =
  | { readonly isRunning: true }
  | { readonly isRunning: false; readonly exitedAtMs?: number };

/** What a row's pin says about who is pinned to which session, and how each process was launched. */
interface PinPlan {
  readonly neighbourPin: string;
  readonly isSeatPinned: boolean;
  readonly isNeighbourPinned: boolean;
  readonly isBothPinned: boolean;
  readonly isNeighbourLaunchPinned: boolean;
}

function pinPlanOf(row: TableRow): PinPlan {
  const isBothPinned =
    row.pin === "both, the neighbour by its launch" || row.pin === "both seats, the neighbour launched fresh";
  let neighbourPin = "neighbour-pinned";
  if (isBothPinned) {
    neighbourPin = SEAT_PIN;
  }
  return {
    neighbourPin,
    isBothPinned,
    isSeatPinned: row.pin === "the seat" || isBothPinned,
    isNeighbourPinned:
      isBothPinned || row.pin === "the neighbour's launch" || row.pin === "the neighbour's seat alone",
    isNeighbourLaunchPinned:
      row.pin === "the neighbour's launch" || row.pin === "both, the neighbour by its launch",
  };
}

/** The rollouts a row puts on disk: the pinned ones, an earlier one in `.shared`, and R. */
function writeTableRollouts(
  homeDir: string,
  row: TableRow,
  plan: PinPlan,
): { readonly rolloutR: string; readonly seatPinned: string } {
  const seatPinned = writeRollout({
    root: join(homeDir, TABLE_SHARED),
    sessionId: SEAT_PIN,
    cwd: WORK_DIR,
    startedAtMs: TABLE_PIN_START_MS,
  });
  if (plan.isNeighbourPinned && !plan.isBothPinned) {
    writeRollout({
      root: join(homeDir, TABLE_NEIGHBOUR_ROOTS[row.roots].pinFolder),
      sessionId: plan.neighbourPin,
      cwd: WORK_DIR,
      startedAtMs: TABLE_PIN_START_MS,
    });
  }
  if (row.hasEarlierRollout) {
    writeRollout({
      root: join(homeDir, TABLE_SHARED),
      sessionId: "earlier",
      cwd: WORK_DIR,
      startedAtMs: PROCESS_START_MS + SECOND_MS,
    });
  }
  const rolloutR = writeRollout({
    root: join(homeDir, TABLE_LAUNCH),
    sessionId: "r",
    cwd: WORK_DIR,
    startedAtMs: TABLE_R_BEGUN_MS,
  });
  return { rolloutR, seatPinned };
}

function declarationsOf(
  row: TableRow,
  plan: PinPlan,
  seatProcess: { readonly pid: number; readonly startedAtMs: number },
): Readonly<Record<string, SeatFixture>> {
  let seatProvider = "table-declared";
  if (row.isDeclaredAsLaunched) {
    seatProvider = "table-launched";
  }
  const seat: { -readonly [Key in keyof SeatFixture]: SeatFixture[Key] } = {
    provider: seatProvider,
    workDir: WORK_DIR,
    process: seatProcess,
  };
  if (plan.isSeatPinned) {
    seat.harnessSessionId = SEAT_PIN;
  }
  const neighbour: { -readonly [Key in keyof SeatFixture]: SeatFixture[Key] } = {
    provider: `table-${row.roots}`,
    workDir: WORK_DIR,
  };
  if (plan.isNeighbourPinned) {
    neighbour.harnessSessionId = plan.neighbourPin;
  }
  return { "builder-a": seat, "builder-b": neighbour };
}

function neighbourListing(row: TableRow, plan: PinPlan, neighbourRun: TableNeighbourRun): KnownSeatProcess {
  const launched: { launchedSessionId?: string } = {};
  if (plan.isNeighbourLaunchPinned) {
    launched.launchedSessionId = plan.neighbourPin;
  }
  let place: KnownSeatProcess["place"];
  if (row.isNeighbourPlaced) {
    place = { provider: `table-${row.roots}`, workDir: WORK_DIR };
  }
  return {
    seat: seatNamed("builder-b"),
    process: { pid: 6102, startedAtMs: PROCESS_START_MS },
    place,
    ...neighbourRun,
    ...launched,
  };
}

/** What a row finds for the seat on disk, with the paths each answer of the rule would be. */
interface TableOutcome {
  readonly located: string | undefined;
  readonly answers: Readonly<Record<TableAnswer, string | undefined>>;
}

/** Puts a row's world on disk and asks the adapter for the seat's transcript. */
function locateTableRow(row: TableRow, neighbourRun: TableNeighbourRun): TableOutcome {
  return withHomeResult((homeDir): TableOutcome => {
    mkdirSync(join(homeDir, ".agents", "launch"), { recursive: true });
    symlinkSync(join(homeDir, ".agents", "launch"), join(homeDir, ".alias"));
    const plan = pinPlanOf(row);
    const { rolloutR, seatPinned } = writeTableRollouts(homeDir, row, plan);
    const seatProcess = { pid: 6101, startedAtMs: TABLE_SEAT_START_MS };
    const declarations = declarationsOf(row, plan, seatProcess);
    const listed: readonly KnownSeatProcess[] = [
      {
        seat: seatNamed("builder-a"),
        process: seatProcess,
        place: { provider: "table-launched", workDir: WORK_DIR },
        isRunning: true,
      },
      neighbourListing(row, plan, neighbourRun),
    ];
    const adapter = createTranscriptAdapter({
      processObserver: hostObserver(),
      homeDir,
      layoutOf: (provider: string) => TABLE_LAYOUTS.get(provider),
      getDeclaration: (seat: SeatName) => declarations[seat],
      getProcess: (seat: SeatName) => declarations[seat]?.process,
      listSeatProcesses: () => listed,
    });
    return {
      located: adapter.locate(seatNamed("builder-a"))?.path,
      answers: { "rollout R": rolloutR, "its pinned rollout": seatPinned, none: undefined },
    };
  });
}

export type { TableNeighbourRun, TableOutcome };
export { locateTableRow };
