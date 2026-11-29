import { describe, expect, test } from "bun:test";
import {
  afterNone,
  afterNotCleared,
  afterNotSeen,
  awaitBox,
  awaitingCleared,
  awaitingEcho,
  awaitingErased,
  bytesSent,
  checking,
  DEL,
  deadline,
  endedWith,
  entered,
  entering,
  erasing,
  failed,
  finishOf,
  observed,
  pasting,
  type Row,
  readingBox,
  settling,
  spaced,
} from "./_turn-entry-fixtures.ts";
import { transitionTurnEntry } from "./turn-entry.machine.ts";

const enterRows: readonly Row[] = [
  {
    name: "a sent Enter waits for the box to clear",
    from: entering(),
    event: bytesSent,
    to: awaitingCleared(),
    effects: [awaitBox],
  },
  { name: "the box cleared ends entered", from: awaitingCleared(), event: observed(""), to: entered(1) },
  {
    name: "a box not cleared yet waits on",
    from: awaitingCleared(),
    event: observed("one\ntwo\nthree\nfour\nfive"),
    to: awaitingCleared(),
  },
  {
    name: "a dialog that opens on Enter ends dialogAfterEnter: the message was not taken",
    from: awaitingCleared(),
    event: observed("", "dialog"),
    to: endedWith({ kind: "dialogAfterEnter", enterPresses: 1 }),
  },
  {
    name: "a box showing something else at the deadline ends boxChanged with nothing erased",
    from: awaitingCleared(),
    event: deadline("a different draft"),
    to: endedWith({ kind: "boxChanged", enterPresses: 1, box: "a different draft" }),
  },
  {
    name: "a box still showing the text at the deadline is erased and Enter is never pressed again",
    from: awaitingCleared(),
    event: deadline("one\ntwo\nthree\nfour\nfive"),
    to: erasing(afterNotCleared, 1),
    effects: [{ kind: "sendKeys", keys: DEL.repeat("one\ntwo\nthree\nfour\nfive".length) }],
  },
];

const eraseRows: readonly Row[] = [
  {
    name: "a sent erase waits for the box to empty",
    from: erasing(afterNotSeen),
    event: bytesSent,
    to: awaitingErased(afterNotSeen),
    effects: [awaitBox],
  },
  {
    name: "the box erased after a piece never seen ends notSeen, naming the piece, erased",
    from: awaitingErased(afterNotSeen),
    event: observed(""),
    to: endedWith({ kind: "notSeen", unseenPiece: 2, isErased: true }),
  },
  {
    name: "a box still erasing waits on",
    from: awaitingErased(afterNotSeen),
    event: observed("one"),
    to: awaitingErased(afterNotSeen),
  },
  {
    name: "a box not empty after the erase ends notSeen, not erased",
    from: awaitingErased(afterNotSeen),
    event: deadline("one"),
    to: endedWith({ kind: "notSeen", unseenPiece: 2, isErased: false }),
  },
  {
    name: "the box erased after the one Enter never took ends notCleared, erased",
    from: awaitingErased(afterNotCleared, 1),
    event: observed(""),
    to: endedWith({ kind: "notCleared", enterPresses: 1, isErased: true }),
  },
  {
    name: "the box not empty after that erase ends notCleared, not erased",
    from: awaitingErased(afterNotCleared, 1),
    event: deadline("five"),
    to: endedWith({ kind: "notCleared", enterPresses: 1, isErased: false }),
  },
  {
    name: "an erase asked for alone ends erased once the box reads empty",
    from: awaitingErased(afterNone),
    event: observed(""),
    to: endedWith({ kind: "erased" }),
  },
  {
    name: "an erase asked for alone ends notErased when the box keeps text",
    from: awaitingErased(afterNone),
    event: deadline("held words"),
    to: endedWith({ kind: "notErased" }),
  },
];

const goneRows: readonly Row[] = [
  ...[
    readingBox(),
    pasting(0),
    settling(1, spaced),
    checking(1),
    awaitingEcho(0),
    erasing(afterNotSeen),
    awaitingErased(afterNotSeen),
  ].map((from) => ({
    name: `the seat going in ${from.kind} ends seatGone with nothing pressed`,
    from,
    event: { kind: "seatGone" } as const,
    to: failed("seatGone"),
  })),
  {
    name: "the seat going while Enter is sent keeps the presses",
    from: entering(),
    event: { kind: "seatGone" },
    to: failed("seatGone", 1),
  },
  {
    name: "the seat going after Enter keeps the presses",
    from: awaitingCleared(),
    event: { kind: "seatGone" },
    to: failed("seatGone", 1),
  },
];

describe("the turn-entry machine's table, Enter, erase and the seat going (06-state-machines.md section 3a)", () => {
  for (const row of [...enterRows, ...eraseRows, ...goneRows]) {
    test(`${row.name}`, () => {
      const next = transitionTurnEntry(row.from, row.event);
      expect(next).toEqual({ state: row.to, effects: [...(row.effects ?? []), ...finishOf(row.to)] });
    });
  }
});
