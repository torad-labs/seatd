import { expect, test } from "bun:test";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { SeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { seatRow } from "../roster/_seat-row.ts";
import { PLAIN_LOOK } from "../style/_plain-look.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { rosterBlock } from "./roster-view.policy.ts";
import { seatInfoBlock } from "./seat-facts-view.policy.ts";
import { statusBlock } from "./status-view.policy.ts";

/*
 * What a person reads of a seat whose program moved to another scope, in each view that shows how its process stands:
 * the list, `seatInfo` and `status`. It runs, and is drawn as a running seat is; any other seat reads as it did.
 */

const COLOR_LOOK: Look = { ...PLAIN_LOOK, isColor: true };
const COLUMN_GAP = /\s{2,}/u;
const STATE_COLUMN = 4;
const MOVED = { hasChangedScope: true } as const;

const INFO: SeatInfoResult = {
  seat: "desk",
  state: "live",
  pid: 7,
  exitCode: undefined,
  signal: undefined,
  foreground: undefined,
  viewers: 0,
  isRetainedOnExit: false,
  outputLog: undefined,
};
const STATUS: StatusResult = {
  seat: "desk",
  process: { pid: 7, hasExited: false, exitCode: undefined, signal: undefined },
  processSource: "process",
  screen: undefined,
  screenSource: "none",
  episode: undefined,
  episodeSource: "none",
  declaration: undefined,
  declarationSource: "none",
  lastAssistant: { text: "", source: "none" },
};

function tableOf(row: SeatRow): Block {
  const seat = { row, repo: "acme/w", work: "main", group: "no group", folder: undefined };
  return rosterBlock({ seats: [seat], levels: [], look: COLOR_LOOK });
}

/** The state the flat list shows for the seat. */
function listedState(fields: Partial<SeatRow>): string | undefined {
  const line = plainText(tableOf(seatRow("desk", fields))[1] ?? []);
  return line.trim().split(COLUMN_GAP)[STATE_COLUMN];
}

test("the list says a running seat changed scope after its state, drawn in the tone of a running seat", () => {
  expect(listedState({ ...MOVED, isPipe: true })).toBe("running pipe, changed scope");
  expect(listedState(MOVED)).toBe("running, changed scope");
  expect(listedState({ isPipe: true })).toBe("running pipe");
  expect(listedState({})).toBe("running");
  const pieces = tableOf(seatRow("desk", MOVED)).flat();
  expect(pieces).toContainEqual({ text: "running, changed scope", tone: "good" });
});

test("seatInfo and status say it beside the state of the seat's process", () => {
  expect(seatInfoBlock({ ...INFO, ...MOVED }).map(plainText)).toContain(
    "  state         live, changed scope",
  );
  expect(seatInfoBlock(INFO).map(plainText)).toContain("  state         live");
  const panelOf = (result: StatusResult): string => statusBlock(result, PLAIN_LOOK).map(plainText).join("\n");
  expect(panelOf({ ...STATUS, ...MOVED })).toContain("pid 7, running, changed scope  [process]");
  expect(panelOf(STATUS)).toContain("pid 7, running  [process]");
});
