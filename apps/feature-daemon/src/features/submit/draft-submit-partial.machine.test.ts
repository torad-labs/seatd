import { describe, expect, test } from "bun:test";
import {
  DRAFT,
  ENTER,
  entering,
  idOf,
  lookOnly,
  OTHER,
  pressing,
  type Row,
  scrolled,
} from "./_draft-submit-machine-rows.ts";
import { transitionDraftSubmit } from "./draft-submit.machine.ts";
import type { DraftSubmitMachineOutcome } from "./draft-submit.types.ts";

/*
 * The draft-submit machine's rows for a box scrolled past its text's start (06-state-machines.md). seatd reads only
 * the rows shown, so the id covers only those: the draft it reports says it is not whole, on a look and on a changed
 * draft alike. A press on those rows is still allowed, since the caller chose it knowing the draft was partial.
 */

function ended(outcome: DraftSubmitMachineOutcome): Pick<Row, "to" | "effects"> {
  return { to: { kind: "ended", outcome }, effects: [{ kind: "finish", outcome }] };
}

const partialRows: readonly Row[] = [
  {
    name: "a look at a scrolled box reports the rows shown as a draft that is not whole",
    from: lookOnly,
    event: scrolled(DRAFT),
    ...ended({ kind: "draft", enterPresses: 0, draft: { id: idOf(DRAFT), text: DRAFT, isWhole: false } }),
  },
  {
    name: "a press on a scrolled box holding other rows is draftChanged with those rows, not whole",
    from: pressing,
    event: scrolled(OTHER),
    ...ended({
      kind: "draftChanged",
      enterPresses: 0,
      draft: { id: idOf(OTHER), text: OTHER, isWhole: false },
    }),
  },
  {
    name: "a press with the id of the rows shown still gets its one Enter: the caller chose it knowing",
    from: pressing,
    event: scrolled(DRAFT),
    to: entering,
    effects: [{ kind: "sendKeys", keys: ENTER }],
  },
];

describe("the draft-submit machine's table for a scrolled box (06-state-machines.md)", () => {
  for (const row of partialRows) {
    test(`${row.name}`, () => {
      expect(transitionDraftSubmit(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }
});
