import { expect, test } from "bun:test";
import { isRecordedStart, parseProcessStart } from "./process-start.ts";

/** The wire's `procStart` holds at most this many digits. */
const MOST_DIGITS = 32;
const LONGEST = "9".repeat(MOST_DIGITS);
const TOO_LONG = "9".repeat(MOST_DIGITS + 1);

test("a process start is a positive decimal of at most 32 digits, as the wire's procStart", () => {
  expect<string | undefined>(parseProcessStart("1")).toBe("1");
  expect<string | undefined>(parseProcessStart("2072017")).toBe("2072017");
  expect<string | undefined>(parseProcessStart(LONGEST)).toBe(LONGEST);
});

test.each(["", "0", "01", "-5", "12a", " 12", TOO_LONG])("%p is no process start", (text) => {
  expect<string | undefined>(parseProcessStart(text)).toBeUndefined();
});

test("a recorded start matches in a form the host writes it in, and in no form it cannot write", () => {
  const start = parseProcessStart("1763740953000007");
  if (start === undefined) {
    throw new Error("the start did not parse");
  }
  const startAs = (written: string, form: string): string | undefined => {
    if (form === "start") {
      return written;
    }
    return undefined;
  };
  expect(isRecordedStart("1763740953000007", { start, forms: ["start"], startAs })).toBe(true);
  expect(isRecordedStart("1763740953000008", { start, forms: ["start"], startAs })).toBe(false);
  expect(isRecordedStart(Number(start), { start, forms: ["start"], startAs })).toBe(false);
  expect(isRecordedStart("1763740953000007", { start, forms: ["utc-ctime-seconds"], startAs })).toBe(false);
  expect(isRecordedStart("1763740953000007", { start, startAs })).toBe(true);
});
