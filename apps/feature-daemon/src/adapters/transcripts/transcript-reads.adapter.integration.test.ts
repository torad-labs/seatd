/**
 * The transcript adapter on files far larger than one read: real transcripts run to tens of
 * megabytes and these reads share the daemon's event loop, so counting reads in chunks and remembers
 * how far it counted. These tests pin that the answers stay exactly what reading the whole file would
 * give. The last reply from the tail is in transcript-tail-reads.adapter.integration.test.ts, and the
 * rewritten and escaped cases are in transcript-rewrites.adapter.integration.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import {
  byteLength,
  countAll,
  countUpTo,
  filler,
  type Harness,
  MIB,
  SMALL_FILLER_BYTES,
  sizeOf,
  userTurn,
  withClaudeSeat,
} from "./_transcript-reads-fixtures.ts";

/** A matching turn lands this many bytes before each megabyte, so every kind of edge is hit. */
const KIB = 1024;
const LEAD_ONE_LINE_BYTES = 300;
const BYTES_BEFORE_EDGE: readonly number[] = [0, 2, LEAD_ONE_LINE_BYTES, KIB];
const EDGE_MEGABYTES = 4;
/** The filler stops this far short of a turn's place, so the turn is written whole and ends where it should. */
const EDGE_MARGIN_BYTES = 400;
const EDGE_FILLER_LINE_BYTES = 300;
/** A padding word repeated on each side of a turn makes it longer than two read chunks. */
const HUGE_TURN_PADDING_REPEATS = 300_000;
/** The matching turns in the transcript of the huge-turn test: one before it, the huge one, and one after. */
const TURNS_AROUND_HUGE_ONE = 3;
const POLL_ROUNDS = 14;
const ROUND_FILLER_BYTES = 180_000;
const ROUND_FILLER_GROWTH_BYTES = 40_000;
const SECOND_REQUEST_EVERY_ROUNDS = 3;
const FIRST_REQUEST = "builder-a: first request about the cache";
const SECOND_REQUEST = "builder-b: second request about the schema";
/** Where a line the harness is still writing is cut: its message is not whole before this. */
const UNFINISHED_LINE_CUT = 40;
/** Filler written before the unfinished line, so the file spans more than one read chunk. */
const EXTRA_PAST_ONE_CHUNK_BYTES = 50_000;
const FILLER_PAST_ONE_CHUNK_BYTES: number = MIB + EXTRA_PAST_ONE_CHUNK_BYTES;

/** A transcript body built in memory; its size is kept as it grows, since encoding the whole body again on each append made the setup quadratic. */
interface Body {
  text: string;
  bytes: number;
}

function appendTo(body: Body, text: string): void {
  body.text += text;
  body.bytes += byteLength(text);
}

function fillTo(body: Body, targetBytes: number): void {
  while (body.bytes < targetBytes) {
    appendTo(body, filler(EDGE_FILLER_LINE_BYTES));
  }
}

/** A transcript with a matching turn just before, on and just after each megabyte, and how many it holds. */
function transcriptWithEdgeTurns(stamped: string): { readonly text: string; readonly turns: number } {
  const body: Body = { text: "", bytes: 0 };
  let turns = 0;
  for (const lead of BYTES_BEFORE_EDGE) {
    for (let megabyte = 1; megabyte <= EDGE_MEGABYTES; megabyte += 1) {
      fillTo(body, megabyte * MIB - lead - EDGE_MARGIN_BYTES);
      appendTo(body, userTurn(stamped));
      turns += 1;
    }
  }
  appendTo(body, filler(MIB));
  return { text: body.text, turns };
}

/** Grows the transcript by one poll round: the filler, then the first request on even rounds and the second on every third. */
function growByRound(harness: Harness, round: number): { readonly first: number; readonly second: number } {
  appendFileSync(harness.path, filler(ROUND_FILLER_BYTES + round * ROUND_FILLER_GROWTH_BYTES));
  let first = 0;
  let second = 0;
  if (round % 2 === 0) {
    appendFileSync(harness.path, userTurn(FIRST_REQUEST));
    first = 1;
  }
  if (round % SECOND_REQUEST_EVERY_ROUNDS === 0) {
    appendFileSync(harness.path, userTurn(`${SECOND_REQUEST} (round ${round})`));
    second = 1;
  }
  return { first, second };
}

describe("transcript adapter counting across read chunks", () => {
  test("counts a message exactly in a transcript spanning many read chunks, whatever falls on a chunk edge", () => {
    withClaudeSeat((harness) => {
      const stamped = "builder-a: rebase onto the release branch";
      const { text, turns } = transcriptWithEdgeTurns(stamped);
      writeFileSync(harness.path, text);
      expect(sizeOf(harness)).toBeGreaterThan(EDGE_MEGABYTES * MIB);
      expect(countAll(harness, stamped)).toBe(turns);
      expect(countAll(harness, "builder-a: something else entirely")).toBe(0);
    });
  });

  test("a turn longer than a read chunk is one turn", () => {
    withClaudeSeat((harness) => {
      const stamped = "builder-a: the long one";
      const huge = userTurn(
        `${"padding ".repeat(HUGE_TURN_PADDING_REPEATS)}${stamped}${" padding".repeat(HUGE_TURN_PADDING_REPEATS)}`,
      );
      expect(byteLength(huge)).toBeGreaterThan(2 * MIB);
      writeFileSync(harness.path, `${userTurn(stamped)}${huge}${filler(MIB / 2)}${userTurn(stamped)}`);
      expect(countAll(harness, stamped)).toBe(TURNS_AROUND_HUGE_ONE);
    });
  });
});

describe("transcript adapter counting a growing transcript", () => {
  test("polling a growing transcript counts exactly what is there each time, for every message at once", () => {
    withClaudeSeat((harness) => {
      const expected = { first: 0, second: 0 };
      const recorded: Array<{ bytes: number; first: number; second: number }> = [];
      for (let round = 0; round < POLL_ROUNDS; round += 1) {
        const added = growByRound(harness, round);
        expected.first += added.first;
        expected.second += added.second;
        expect(countAll(harness, FIRST_REQUEST)).toBe(expected.first);
        expect(countAll(harness, SECOND_REQUEST)).toBe(expected.second);
        // Asking again without growth answers the same.
        expect(countAll(harness, FIRST_REQUEST)).toBe(expected.first);
        recorded.push({ bytes: sizeOf(harness), ...expected });
      }
      // A baseline taken earlier still reads as it did: asking about less of the file gives the earlier count.
      for (const point of recorded) {
        expect(countUpTo(harness, { stamped: FIRST_REQUEST, toByte: point.bytes })).toBe(point.first);
        expect(countUpTo(harness, { stamped: SECOND_REQUEST, toByte: point.bytes })).toBe(point.second);
      }
      expect(countAll(harness, FIRST_REQUEST)).toBe(expected.first);
    });
  });

  test("a turn the harness is still writing counts once its line is whole, never twice", () => {
    withClaudeSeat((harness) => {
      const stamped = "builder-a: land the migration";
      const whole = userTurn(stamped);
      writeFileSync(
        harness.path,
        `${filler(FILLER_PAST_ONE_CHUNK_BYTES)}${whole.slice(0, UNFINISHED_LINE_CUT)}`,
      );
      expect(countAll(harness, stamped)).toBe(0);
      appendFileSync(harness.path, whole.slice(UNFINISHED_LINE_CUT));
      expect(countAll(harness, stamped)).toBe(1);
      appendFileSync(harness.path, filler(SMALL_FILLER_BYTES));
      expect(countAll(harness, stamped)).toBe(1);
      appendFileSync(harness.path, userTurn(stamped));
      expect(countAll(harness, stamped)).toBe(2);
    });
  });
});
