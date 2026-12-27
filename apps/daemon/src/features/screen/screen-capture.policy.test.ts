import { expect, test } from "bun:test";
import { newestRows } from "./screen-capture.policy.ts";

const ROWS_IN_CAPTURE = 4;

test("asked for fewer rows, a capture keeps the newest, blank ones included, and says rows were left out; otherwise it is returned as it was", () => {
  const capture = { text: "one\ntwo\n\nfour\n", isTruncated: false };
  expect(newestRows(capture, 1)).toEqual({ text: "four\n", isTruncated: true });
  expect(newestRows(capture, 2)).toEqual({ text: "\nfour\n", isTruncated: true });
  for (const [name, kept, rows] of [
    ["exactly its rows", capture, ROWS_IN_CAPTURE],
    ["more rows than it has", capture, ROWS_IN_CAPTURE + 1],
    ["already clipped", { text: "rest of a row\nnext\n", isTruncated: true }, 2],
    ["empty", { text: "", isTruncated: false }, 1],
    ["one blank row", { text: "\n", isTruncated: false }, 1],
  ] as const) {
    expect(newestRows(kept, rows), name).toEqual(kept);
  }
});
