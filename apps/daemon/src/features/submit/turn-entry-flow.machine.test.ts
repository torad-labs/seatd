import { describe, expect, test } from "bun:test";
import {
  afterNone,
  awaitingCleared,
  bytesSent,
  deadline,
  entered,
  entering,
  eraseRequest,
  erasing,
  failed,
  idle,
  observed,
  pasting,
  request,
  settled,
} from "./_turn-entry-fixtures.ts";
import { transitionTurnEntry } from "./turn-entry.machine.ts";
import type { TurnEntryInput, TurnEntryState } from "./turn-entry.types.ts";

const rejections: readonly { readonly from: TurnEntryState; readonly event: TurnEntryInput }[] = [
  { from: idle, event: bytesSent },
  { from: pasting(0), event: observed("") },
  { from: entering(), event: deadline("") },
  { from: awaitingCleared(), event: bytesSent },
  { from: erasing(afterNone), event: settled },
  { from: failed("seatGone"), event: observed("") },
  { from: entered(1), event: { kind: "requested", request } },
  { from: entered(1), event: { kind: "requested", request: eraseRequest } },
];

describe("an event a state does not wait for", () => {
  for (const row of rejections) {
    test(`${row.event.kind} in ${row.from.kind} is rejected and changes nothing`, () => {
      expect(transitionTurnEntry(row.from, row.event)).toEqual({
        state: row.from,
        effects: [{ kind: "rejected", event: row.event.kind, state: row.from.kind }],
      });
    });
  }
});
