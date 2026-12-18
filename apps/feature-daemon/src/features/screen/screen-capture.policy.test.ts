import { describe, expect, test } from "bun:test";
import { newestRows } from "./screen-capture.policy.ts";

const ROWS_IN_CAPTURE = 4;
const MORE_ROWS_THAN_CAPTURE = 5;
const THREE_ROWS = 3;
const MANY_ROWS = 10;

describe("the newest rows of a capture", () => {
  const capture = { text: "one\ntwo\n\nfour\n", isTruncated: false };

  test("a capture of fewer rows than asked for is returned as it is", () => {
    expect(newestRows(capture, MORE_ROWS_THAN_CAPTURE)).toEqual(capture);
  });

  test("a capture of exactly the rows asked for is returned as it is, not marked truncated", () => {
    expect(newestRows(capture, ROWS_IN_CAPTURE)).toEqual(capture);
  });

  test("fewer rows keep the newest, blank rows included, and say rows were left out", () => {
    expect(newestRows(capture, THREE_ROWS)).toEqual({ text: "two\n\nfour\n", isTruncated: true });
    expect(newestRows(capture, 1)).toEqual({ text: "four\n", isTruncated: true });
  });

  test("a capture that was already clipped stays clipped when every row is kept", () => {
    const clipped = { text: "rest of a row\nnext\n", isTruncated: true };
    expect(newestRows(clipped, MANY_ROWS)).toEqual(clipped);
  });

  test("an empty capture has no rows to leave out", () => {
    expect(newestRows({ text: "", isTruncated: false }, 1)).toEqual({ text: "", isTruncated: false });
  });

  test("a capture of one blank row asked for one row is that row", () => {
    expect(newestRows({ text: "\n", isTruncated: false }, 1)).toEqual({ text: "\n", isTruncated: false });
  });
});
