import { describe, expect, test } from "bun:test";
import { isJsonRecord } from "./json-shape.ts";

/** A number, as a record's pid and on its own. */
const A_NUMBER = 4242;

describe("a JSON record", () => {
  test("an object is one, empty or holding fields", () => {
    expect(isJsonRecord({})).toBe(true);
    expect(isJsonRecord({ pid: A_NUMBER, sessionId: "s-1" })).toBe(true);
  });

  test("null, a list and the other JSON values are none", () => {
    expect(isJsonRecord(null)).toBe(false);
    expect(isJsonRecord([])).toBe(false);
    expect(isJsonRecord(["pid", A_NUMBER])).toBe(false);
    expect(isJsonRecord("record")).toBe(false);
    expect(isJsonRecord(A_NUMBER)).toBe(false);
    expect(isJsonRecord(true)).toBe(false);
    expect(isJsonRecord(undefined)).toBe(false);
  });
});
