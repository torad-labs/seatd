import { describe, expect, test } from "bun:test";
import { cpuTimeText, sizeText, sizeTextAtMost } from "./size-text.policy.ts";

const BYTES = {
  zero: 0,
  half: 512,
  mebi: 536_870_912,
  fivePointTwoGibi: 5_583_457_485,
  eightGibi: 8_589_934_592,
  justUnderEightGibi: 8_589_934_591,
};
const USEC = { tenths: 4_500_000, minutes: 90_000_000, hours: 7_500_000_000 };

describe("sizes", () => {
  test("are said in the largest binary unit, with one decimal place only where it is not whole", () => {
    expect(sizeText(BYTES.zero)).toBe("0B");
    expect(sizeText(BYTES.half)).toBe("512B");
    expect(sizeText(BYTES.mebi)).toBe("512M");
    expect(sizeText(BYTES.fivePointTwoGibi)).toBe("5.2G");
    expect(sizeText(BYTES.eightGibi)).toBe("8G");
  });

  test("of what is left are never said to be more than there is", () => {
    expect(sizeText(BYTES.justUnderEightGibi)).toBe("8G");
    expect(sizeTextAtMost(BYTES.justUnderEightGibi)).toBe("7.9G");
    expect(sizeTextAtMost(BYTES.eightGibi)).toBe("8G");
  });
});

describe("CPU time", () => {
  test("is seconds under a minute, minutes and seconds under an hour, then hours and minutes", () => {
    expect(cpuTimeText(USEC.tenths)).toBe("4.5s");
    expect(cpuTimeText(USEC.minutes)).toBe("1m30s");
    expect(cpuTimeText(USEC.hours)).toBe("2h05m");
  });
});
