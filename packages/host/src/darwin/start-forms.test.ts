import { expect, test } from "bun:test";
import { parseProcessStart } from "../process-start.ts";
import { darwinStartAs } from "./start-forms.ts";

/* A macOS start, microseconds since 1970, in each form a program records it in. */

/** Saturday, November 21, 2026, 16:22:33.000007 UTC, and the first of that month at 09:05:01. */
const LATE_IN_MONTH = "1795278153000007";
const EARLY_IN_MONTH = "1793523901999999";

function startOf(text: string): NonNullable<ReturnType<typeof parseProcessStart>> {
  const start = parseProcessStart(text);
  if (start === undefined) {
    throw new Error(`${text} is no start`);
  }
  return start;
}

test("a start is itself in the start form, and its second as UTC ctime, day padded with a space", () => {
  expect(darwinStartAs(startOf(LATE_IN_MONTH), "start")).toBe(LATE_IN_MONTH);
  expect(darwinStartAs(startOf(LATE_IN_MONTH), "utc-ctime-seconds")).toBe("Sat Nov 21 16:22:33 2026");
  expect(darwinStartAs(startOf(EARLY_IN_MONTH), "utc-ctime-seconds")).toBe("Sun Nov  1 09:05:01 2026");
});
