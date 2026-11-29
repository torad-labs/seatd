/**
 * What the transcript adapter counts as a user's message, and when it counts afresh: a transcript
 * rewritten under it, a message JSON writes with escapes or non-ASCII, a line that holds the text in a
 * field that is not the user's, and a count taken from a baseline. The chunked reads over large files are
 * in transcript-reads.adapter.integration.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
import {
  assistantTurn,
  countAll,
  countSince,
  filler,
  jsonLine,
  MIB,
  SMALL_FILLER_BYTES,
  sizeOf,
  userTurn,
  withClaudeSeat,
} from "./_transcript-reads-fixtures.ts";

/** The matching turns the first content of the rewritten transcript holds. */
const FIRST_CONTENT_TURNS = 5;
const FIRST_CONTENT_FILLER_BYTES = 200_000;
const SECOND_CONTENT_FILLER_BYTES = 300_000;
const LAST_CONTENT_FILLER_BYTES = 500_000;
/** The matching turns the last content holds: two before the filler and one after it. */
const LAST_CONTENT_TURNS = 3;
const ESCAPED_MESSAGE_FILLER_BYTES = 100_000;

describe("transcript adapter counting after the transcript is rewritten", () => {
  test("a transcript rewritten shorter or with other content is counted afresh, not from what was remembered", () => {
    withClaudeSeat((harness) => {
      const stamped = "builder-a: tag the build";
      writeFileSync(
        harness.path,
        `${userTurn(stamped).repeat(FIRST_CONTENT_TURNS)}${filler(FIRST_CONTENT_FILLER_BYTES)}`,
      );
      expect(countAll(harness, stamped)).toBe(FIRST_CONTENT_TURNS);

      writeFileSync(harness.path, `${userTurn(stamped)}${filler(SMALL_FILLER_BYTES)}`);
      expect(countAll(harness, stamped)).toBe(1);

      writeFileSync(
        harness.path,
        `${filler(SECOND_CONTENT_FILLER_BYTES)}${userTurn("builder-a: another request")}`,
      );
      expect(countAll(harness, stamped)).toBe(0);

      unlinkSync(harness.path);
      writeFileSync(
        harness.path,
        `${userTurn(stamped).repeat(2)}${filler(LAST_CONTENT_FILLER_BYTES)}${userTurn(stamped)}`,
      );
      expect(countAll(harness, stamped)).toBe(LAST_CONTENT_TURNS);
    });
  });

  test("counting the bytes after a baseline matches counting the whole file less the baseline's count", () => {
    withClaudeSeat((harness) => {
      const stamped = "builder-a: check the lockfile";
      writeFileSync(harness.path, `${filler(MIB)}${userTurn(stamped)}${filler(MIB)}`);
      const baseline = sizeOf(harness);
      const prior = countAll(harness, stamped);
      appendFileSync(harness.path, `${filler(MIB / 2)}${userTurn(stamped)}${filler(SMALL_FILLER_BYTES)}`);
      const total = countAll(harness, stamped);
      const since = countSince(harness, { stamped, fromByte: baseline });
      expect(prior).toBe(1);
      expect(total - prior).toBe(since);
      expect(since).toBe(1);
    });
  });
});

describe("transcript adapter on what counts as the user's message", () => {
  test("finds a message JSON writes with escapes, other whitespace or non-ASCII, and one with nothing to pre-match on", () => {
    withClaudeSeat((harness) => {
      const quoted = 'builder-a: say "hello" to the café team';
      writeFileSync(
        harness.path,
        [
          filler(ESCAPED_MESSAGE_FILLER_BYTES),
          userTurn('builder-a:   say "hello"\n\tto the café   team'),
          userTurn('builder-a: say "hello" to the other team'),
          assistantTurn(quoted),
          userTurn(`context\n${quoted}\nmore context`),
        ].join(""),
      );
      expect(countAll(harness, quoted)).toBe(2);

      // No run of letters or digits long enough to tell lines apart: every line is read.
      const bare = "é é é é";
      appendFileSync(harness.path, userTurn("é  é\né é"));
      appendFileSync(harness.path, userTurn("é é é"));
      expect(countAll(harness, bare)).toBe(1);
    });
  });

  test("a line holding the message only in a field that is not the user's text is not a match", () => {
    withClaudeSeat((harness) => {
      const stamped = "builder-a: deploy the worker";
      writeFileSync(
        harness.path,
        [
          jsonLine({ type: "summary", summary: stamped }),
          jsonLine({
            type: "user",
            message: { role: "user", content: [{ type: "tool_result", content: stamped }] },
          }),
          assistantTurn(stamped),
          userTurn(stamped),
        ].join(""),
      );
      expect(countAll(harness, stamped)).toBe(1);
    });
  });
});
