import { describe, expect, test } from "bun:test";
import { PASTE_END } from "./_submit-world.ts";
import {
  afterNone,
  awaitBox,
  awaitingEcho,
  bytesSent,
  checking,
  DEL,
  deadline,
  endedWith,
  entering,
  enterStarts,
  eraseRequest,
  erasing,
  failed,
  finishOf,
  idle,
  lookNow,
  observed,
  POLL_MS,
  pasting,
  pausedAt,
  pressEnter,
  type Row,
  readingBox,
  request,
  resumed,
  resumedAtEnter,
  SETTLE_MS,
  sendPiece,
  settled,
  settling,
  shell,
  spaced,
  trailing,
  typingStarts,
} from "./_turn-entry-fixtures.ts";
import { transitionTurnEntry } from "./turn-entry.machine.ts";

const startRows: readonly Row[] = [
  {
    name: "a request with pieces looks at the frame once before anything is typed",
    from: idle,
    event: { kind: "requested", request },
    to: readingBox(),
    effects: [{ kind: "awaitInput", timeoutMs: 0, pollMs: POLL_MS }],
  },
  {
    name: "a request with no pieces ends emptyText with nothing typed",
    from: idle,
    event: { kind: "requested", request: { ...request, pieces: [] } },
    to: failed("emptyText"),
  },
  {
    name: "a request holding the paste end marker ends pasteMarkerInText with nothing typed",
    from: idle,
    event: { kind: "requested", request: { ...request, pieces: [`a${PASTE_END}b`] } },
    to: failed("pasteMarkerInText"),
  },
  {
    name: "a request split inside the paste end marker ends pasteMarkerInText with nothing typed",
    from: idle,
    event: { kind: "requested", request: { ...request, pieces: ["a\u001B[20", "1~b"] } },
    to: failed("pasteMarkerInText"),
  },
  {
    name: "an erase request sends one DEL per code unit of the text, with nothing read first",
    from: idle,
    event: { kind: "requested", request: eraseRequest },
    to: erasing(afterNone),
    effects: [{ kind: "sendKeys", keys: DEL.repeat("held words".length) }],
  },
  {
    name: "an empty box with the frame clear starts typing, then sends the first piece",
    from: readingBox(),
    event: deadline(""),
    to: pasting(0),
    effects: [typingStarts, sendPiece("one\ntwo\n")],
  },
  {
    name: "a box holding a draft ends boxNotEmpty with the box's text and no key sent",
    from: readingBox(),
    event: observed("half a thought"),
    to: endedWith({ kind: "boxNotEmpty", box: "half a thought" }),
  },
  {
    name: "a dialog open at the first look pauses the entry with nothing typed",
    from: readingBox(),
    event: observed("", "dialog"),
    to: pausedAt("dialog", 0),
  },
  {
    name: "a box not drawn at the first look pauses the entry with nothing typed",
    from: readingBox(),
    event: observed("", "boxHidden"),
    to: pausedAt("boxHidden", 0),
  },
  {
    name: "a resumed entry whose box still shows the typed piece starts this attempt's typing, then goes on at the next piece",
    from: readingBox(resumed),
    event: observed("one\ntwo"),
    to: pasting(1, { of: resumed, before: "one\ntwo" }),
    effects: [typingStarts, sendPiece("three\nfour\n")],
  },
  {
    name: "a resumed entry whose box was emptied meanwhile starts its typing again from the first piece",
    from: readingBox(resumed),
    event: observed(""),
    to: pasting(0, { of: resumed }),
    effects: [typingStarts, sendPiece("one\ntwo\n")],
  },
  {
    name: "a resumed entry with every piece in the box starts this attempt, then announces Enter before pressing it",
    from: readingBox(resumedAtEnter),
    event: observed("one\ntwo\nthree\nfour\nfive"),
    to: entering(resumedAtEnter),
    effects: [typingStarts, enterStarts, pressEnter],
  },
  {
    name: "a resumed entry whose box shows something else is a draft",
    from: readingBox(resumed),
    event: observed("somebody typed here"),
    to: endedWith({ kind: "boxNotEmpty", box: "somebody typed here" }),
  },
  {
    name: "a resumed entry behind a dialog still pauses, keeping its typed pieces",
    from: readingBox(resumed),
    event: observed("one\ntwo", "dialog"),
    to: pausedAt("dialog", 1),
  },
];

const pieceRows: readonly Row[] = [
  {
    name: "a sent piece waits for its echo",
    from: pasting(0),
    event: bytesSent,
    to: awaitingEcho(0),
    effects: [awaitBox],
  },
  {
    name: "a sent whitespace-only piece waits settleMs instead",
    from: pasting(1, { of: spaced }),
    event: bytesSent,
    to: settling(1, spaced),
    effects: [{ kind: "settle", ms: SETTLE_MS }],
  },
  {
    name: "a settled piece takes a fresh look before the next key",
    from: settling(1, spaced),
    event: settled,
    to: checking(2, spaced),
    effects: [lookNow],
  },
  {
    name: "a fresh look that shows the frame clear sends the next piece",
    from: checking(2, spaced),
    event: observed("top"),
    to: pasting(2, { of: spaced, before: "top" }),
    effects: [sendPiece("\n\nbottom")],
  },
  {
    name: "a fresh look after the last piece announces Enter, then presses it",
    from: checking(2, trailing),
    event: observed("end"),
    to: entering(trailing),
    effects: [enterStarts, pressEnter],
  },
  {
    name: "a fresh look that shows a dialog pauses with the pieces typed so far",
    from: checking(2, spaced),
    event: observed("top", "dialog"),
    to: pausedAt("dialog", 2),
  },
  {
    name: "the piece in the box sends the next piece on the same look",
    from: awaitingEcho(0),
    event: observed("one\ntwo"),
    to: pasting(1, { before: "one\ntwo" }),
    effects: [sendPiece("three\nfour\n")],
  },
  {
    name: "the last piece in the box announces Enter, then presses it, once",
    from: awaitingEcho(2, { before: "one\ntwo\nthree\nfour" }),
    event: observed("one\ntwo\nthree\nfour\nfive"),
    to: entering(),
    effects: [enterStarts, pressEnter],
  },
  {
    name: "a box scrolled to its last rows still shows the piece it ends with",
    from: awaitingEcho(2, { before: "row a\nrow b" }),
    event: observed("row c\nfour\nfive"),
    to: entering(),
    effects: [enterStarts, pressEnter],
  },
  {
    name: "the piece in the box but a dialog open pauses: no key goes into the dialog",
    from: awaitingEcho(0),
    event: observed("one\ntwo", "dialog"),
    to: pausedAt("dialog", 1),
  },
  {
    name: "a piece that repeats what the box ended with is seen only once the box changes",
    from: awaitingEcho(2, { before: "one\ntwo\nthree\nfour\nfive" }),
    event: observed("one\ntwo\nthree\nfour\nfive"),
    to: awaitingEcho(2, { before: "one\ntwo\nthree\nfour\nfive" }),
  },
  {
    name: "the box not showing the piece yet waits on",
    from: awaitingEcho(1),
    event: observed("one\ntwo"),
    to: awaitingEcho(1),
  },
  {
    name: "a fold marker is no echo: at the deadline what was typed is erased, one DEL per code unit",
    from: awaitingEcho(1),
    event: deadline("one\ntwo\n[Pasted text #1 +2 lines]"),
    to: erasing({ kind: "notSeen", piece: 2 }),
    effects: [{ kind: "sendKeys", keys: DEL.repeat("one\ntwo\nthree\nfour\n".length) }],
  },
  {
    name: "a piece never shown with a dialog open at the deadline is not erased: the dialog would take the keys",
    from: awaitingEcho(1),
    event: deadline("", "dialog"),
    to: pausedAt("dialog", 2),
  },
  {
    name: "a first piece starting with the mode prefix is seen without it",
    from: awaitingEcho(0, { of: shell }),
    event: observed("ls -la"),
    to: entering(shell),
    effects: [enterStarts, pressEnter],
  },
];

describe("the turn-entry machine's table, start and pieces", () => {
  for (const row of [...startRows, ...pieceRows]) {
    test(`${row.name}`, () => {
      const next = transitionTurnEntry(row.from, row.event);
      expect(next).toEqual({ state: row.to, effects: [...(row.effects ?? []), ...finishOf(row.to)] });
    });
  }
});
