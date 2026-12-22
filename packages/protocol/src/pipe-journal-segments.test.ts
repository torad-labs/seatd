import { expect, test } from "bun:test";
import { FIRST_SEGMENT, journalSegmentsOf, nextSegment, segmentAt } from "./pipe-journal-segments.ts";

const SECOND_AT = 1000;
const THIRD_AT = 2500;
const SECOND_SEQ = 40;
const THIRD_SEQ = 90;
const SECOND = nextSegment(SECOND_SEQ, SECOND_AT);
const THIRD = nextSegment(THIRD_SEQ, THIRD_AT);

test("journal files are listed oldest first, and nothing else in the directory counts", () => {
  const names = [THIRD.name, "identity.json", FIRST_SEGMENT.name, "journal-0-10.ndjson", SECOND.name];
  expect(journalSegmentsOf(names)).toEqual([FIRST_SEGMENT, SECOND, THIRD]);
});

test("a byte cursor finds its file, moves on at a boundary, and finds none once its file is gone", () => {
  const all = [FIRST_SEGMENT, SECOND, THIRD];
  expect(segmentAt(all, 0)).toEqual(FIRST_SEGMENT);
  expect(segmentAt(all, SECOND_AT - 1)).toEqual(FIRST_SEGMENT);
  expect(segmentAt(all, SECOND_AT)).toEqual(SECOND);
  expect(segmentAt(all, THIRD_AT * 2)).toEqual(THIRD);
  expect(segmentAt([THIRD], SECOND_AT)).toBeUndefined();
});
