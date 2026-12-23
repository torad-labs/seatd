import { expect, test } from "bun:test";
import { isRecordedStart, parseProcessStart, startAsItself } from "./process-start.ts";

/** The wire's `procStart` holds at most this many digits. */
const MOST_DIGITS = 32;
test("only canonical positive decimal starts up to 32 digits survive without numeric conversion", () => {
  for (let digits = 1; digits <= MOST_DIGITS; digits += 1) {
    const text = "9".repeat(digits);
    expect<string | undefined>(parseProcessStart(text)).toBe(text);
    expect(parseProcessStart(`0${text}`)).toBeUndefined();
  }
  expect(parseProcessStart("9".repeat(MOST_DIGITS + 1))).toBeUndefined();
  for (const text of ["", "0", "-5", "12a", " 12", "1e3", "1.0", "12\n"]) {
    expect(parseProcessStart(text), text).toBeUndefined();
  }
});

test("a recorded start matches in a form the host writes it in, and in no form it cannot write", () => {
  const start = parseProcessStart("1763740953000007");
  if (start === undefined) {
    throw new Error("the start did not parse");
  }
  const startAs = startAsItself;
  expect(isRecordedStart("1763740953000007", { start, forms: ["start"], startAs })).toBe(true);
  expect(isRecordedStart("1763740953000008", { start, forms: ["start"], startAs })).toBe(false);
  expect(isRecordedStart(Number(start), { start, forms: ["start"], startAs })).toBe(false);
  expect(isRecordedStart("1763740953000007", { start, forms: ["utc-ctime-seconds"], startAs })).toBe(false);
  expect(isRecordedStart("1763740953000007", { start, startAs })).toBe(true);
});
