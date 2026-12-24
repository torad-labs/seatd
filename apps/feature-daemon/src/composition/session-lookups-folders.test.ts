import { expect, test } from "bun:test";
import type { DeclarationMark } from "#features/declarations/declaration.types.ts";
import type { SeatSummary } from "#features/seats/seat.service.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { SETTLE_MS } from "./session-look.policy.ts";
import { createSessionLookups, folderMarksOf } from "./session-lookups.ts";

/*
 * Which changes elsewhere in the fleet have the name watch look a seat up again at the next period
 * (33-session-names.md section 4): those in its folder, as the folder its program was launched in is written. Each
 * row is a fleet before and after one change, and whether the watched seat sees a new session. Two spellings of one
 * folder count as two folders today; the minute look follows what they miss.
 */

type Row = Pick<SeatSummary, "seat" | "pid" | "run" | "hasExited" | "workDir">;

interface Fleet {
  readonly rows: readonly Row[];
  readonly declarations: readonly DeclarationMark[];
}

interface Case {
  readonly name: string;
  readonly before: Fleet;
  readonly after: Fleet;
  readonly isLookedUpAgain: boolean;
}

function seatOf(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat refused: ${raw}`);
  }
  return parsed.value;
}

function folderOf(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test folder refused: ${raw}`);
  }
  return parsed.value;
}

const WATCHED = seatOf("watched");
const BESIDE = seatOf("beside");
const STOPPED = seatOf("stopped");
const WORK = "/work/app";
const OTHER = "/work/other";
/** The watched seat's process, its neighbour's before and after it is started again, and two declaration times. */
const WATCHED_PID = 10;
const BESIDE_PID = 20;
const BESIDE_NEXT_PID = 21;
const FIRST_UPDATE = 1;
const NEXT_UPDATE = 2;

function row(seat: SeatName, workDir: string, pid: number): Row {
  return { seat, pid, run: 1, hasExited: false, workDir: folderOf(workDir) };
}

function declared(seat: SeatName, workDir: string, updatedAt: number): DeclarationMark {
  return { seat, workDir, updatedAt };
}

const CASES: readonly Case[] = [
  {
    name: "a seat in its folder starts another process",
    before: { rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, WORK, BESIDE_PID)], declarations: [] },
    after: { rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, WORK, BESIDE_NEXT_PID)], declarations: [] },
    isLookedUpAgain: true,
  },
  {
    name: "a seat in another folder starts another process",
    before: { rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, OTHER, BESIDE_PID)], declarations: [] },
    after: { rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, OTHER, BESIDE_NEXT_PID)], declarations: [] },
    isLookedUpAgain: false,
  },
  {
    name: "a running seat in its folder has its session recorded, its declaration spelling the folder otherwise",
    before: {
      rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, WORK, BESIDE_PID)],
      declarations: [declared(BESIDE, `${WORK}/`, FIRST_UPDATE)],
    },
    after: {
      rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, WORK, BESIDE_PID)],
      declarations: [declared(BESIDE, `${WORK}/`, NEXT_UPDATE)],
    },
    isLookedUpAgain: true,
  },
  {
    name: "a stopped seat declared in its folder is declared again",
    before: {
      rows: [row(WATCHED, WORK, WATCHED_PID)],
      declarations: [declared(STOPPED, WORK, FIRST_UPDATE)],
    },
    after: { rows: [row(WATCHED, WORK, WATCHED_PID)], declarations: [declared(STOPPED, WORK, NEXT_UPDATE)] },
    isLookedUpAgain: true,
  },
  {
    name: "a stopped seat declared in another folder is declared again",
    before: {
      rows: [row(WATCHED, WORK, WATCHED_PID)],
      declarations: [declared(STOPPED, OTHER, FIRST_UPDATE)],
    },
    after: { rows: [row(WATCHED, WORK, WATCHED_PID)], declarations: [declared(STOPPED, OTHER, NEXT_UPDATE)] },
    isLookedUpAgain: false,
  },
  {
    name: "a seat in its folder, spelled with a trailing slash, starts another process: today another folder",
    before: {
      rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, `${WORK}/`, BESIDE_PID)],
      declarations: [],
    },
    after: {
      rows: [row(WATCHED, WORK, WATCHED_PID), row(BESIDE, `${WORK}/`, BESIDE_NEXT_PID)],
      declarations: [],
    },
    isLookedUpAgain: false,
  },
];

test("the next period refreshes a settled seat only for changes that can affect its launch folder", () => {
  for (const { name, before, after, isLookedUpAgain } of CASES) {
    let session = "original";
    const lookups = createSessionLookups({
      now: () => SETTLE_MS,
      marksOf: () => ({
        pid: WATCHED_PID,
        run: 1,
        openedAt: 0,
        lastOutputAt: 0,
        profile: undefined,
        binding: undefined,
        declared: undefined,
      }),
      look: () => session,
    });
    lookups.beginPeriod({ running: [WATCHED], folders: folderMarksOf(before.rows, before.declarations) });
    expect(lookups.of(WATCHED), name).toBe("original");
    session = "replacement";
    lookups.beginPeriod({ running: [WATCHED], folders: folderMarksOf(after.rows, after.declarations) });
    expect(lookups.of(WATCHED) === "replacement", name).toBe(isLookedUpAgain);
  }
});
