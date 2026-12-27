import { describe, expect, test } from "bun:test";
import {
  afterNone,
  awaitingCleared,
  bytesSent,
  deadline,
  endedWith,
  entered,
  entering,
  eraseRequest,
  erasing,
  failed,
  idle,
  keysAlong,
  observed,
  PASTE_END,
  PASTE_START,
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

describe("a whole entry", () => {
  test("three pieces each wait to be seen before the next goes, and Enter goes once, last", () => {
    const afterAll = keysAlong([
      observed(""),
      bytesSent,
      observed("one\ntwo"),
      bytesSent,
      observed("one\ntwo\nthree\nfour"),
      bytesSent,
      observed("one\ntwo\nthree\nfour\nfive"),
      bytesSent,
      observed(""),
    ]);
    expect(afterAll.keys).toEqual([
      `${PASTE_START}one\ntwo\n${PASTE_END}`,
      `${PASTE_START}three\nfour\n${PASTE_END}`,
      `${PASTE_START}five${PASTE_END}`,
      "\r",
    ]);
    expect(afterAll.state).toEqual(entered(1));
  });

  test("a box that keeps the text after the one Enter ends notCleared without erasing, and Enter is never sent twice", () => {
    const run = keysAlong([
      observed(""),
      bytesSent,
      observed("one\ntwo"),
      bytesSent,
      observed("one\ntwo\nthree\nfour"),
      bytesSent,
      observed("one\ntwo\nthree\nfour\nfive"),
      bytesSent,
      deadline("one\ntwo\nthree\nfour\nfive"),
    ]);
    expect(run.keys.filter((keys) => keys === "\r")).toHaveLength(1);
    expect(run.keys.at(-1)).toBe("\r");
    expect(run.state).toEqual(endedWith({ kind: "notCleared", enterPresses: 1, isErased: false }));
  });
});

describe("a whole entry interrupted or blocked", () => {
  test("a dialog that opens after the second piece stops the typing: no Enter and no key goes into it", () => {
    const run = keysAlong([
      observed(""),
      bytesSent,
      observed("one\ntwo"),
      bytesSent,
      observed("one\ntwo\nthree\nfour", "dialog"),
    ]);
    expect(run.keys).toHaveLength(2);
    expect(run.state).toEqual(endedWith({ kind: "paused", pause: "dialog", typedPieces: 2 }));
  });

  test("a draft gets no key at all", () => {
    expect(keysAlong([observed("draft")])).toEqual({
      keys: [],
      state: endedWith({ kind: "boxNotEmpty", box: "draft" }),
    });
  });
});
