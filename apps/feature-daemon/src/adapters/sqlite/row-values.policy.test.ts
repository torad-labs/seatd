import { describe, expect, test } from "bun:test";
import {
  mintDaemonRunId,
  mintEpisodeId,
  mintJournalSeq,
  readScopeName,
  readSeatName,
} from "./row-values.policy.ts";

const A_ROW = 7;
const A_FRACTION = 0.5;
const A_NEGATIVE_ROW = -1;

describe("row ids", () => {
  test("daemon and episode ids require positive whole numbers without coercion", () => {
    expect<number>(mintDaemonRunId(A_ROW)).toBe(A_ROW);
    expect<number>(mintEpisodeId(A_ROW)).toBe(A_ROW);
    for (const refused of [0, A_FRACTION, A_NEGATIVE_ROW, 1n, "1", null, undefined]) {
      expect(() => mintDaemonRunId(refused)).toThrow("is not a daemon run id");
      expect(() => mintEpisodeId(refused)).toThrow("is not an episode id");
    }
  });

  test("a journal sequence is a row id, or 0 for the position before the first record", () => {
    expect<number>(mintJournalSeq(0)).toBe(0);
    expect<number>(mintJournalSeq(A_ROW)).toBe(A_ROW);
    for (const refused of [A_FRACTION, A_NEGATIVE_ROW, 1n, "1", null, undefined]) {
      expect(() => mintJournalSeq(refused)).toThrow("is not a journal sequence");
    }
  });
});

describe("row names", () => {
  test("a canonical seat name survives unchanged, but empty names and colons are refused", () => {
    expect<string>(readSeatName("eli-1")).toBe("eli-1");
    expect(() => readSeatName("")).toThrow("is not a seat name");
    expect(() => readSeatName("eli:1")).toThrow("is not a seat name");
  });

  test("a unit with the seat scope prefix and suffix and something between them is a scope", () => {
    expect<string>(readScopeName("seatd-spawn-eli-1-ab12cd34.scope")).toBe(
      "seatd-spawn-eli-1-ab12cd34.scope",
    );
    for (const refused of ["eli-1.scope", "seatd-spawn-eli-1", "seatd-spawn-.scope"]) {
      expect(() => readScopeName(refused)).toThrow("is not a seat scope unit");
    }
  });
});
