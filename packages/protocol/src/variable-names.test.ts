import { describe, expect, test } from "bun:test";
import {
  describeVariableConflict,
  type Environment,
  readVariable,
  type VariableNames,
} from "./variable-names.ts";

/** An environment from name and value pairs; variable names are not camelCase, so they stay strings. */
function envOf(...pairs: ReadonlyArray<readonly [string, string]>): Environment {
  return Object.fromEntries(pairs);
}

const MAX_SEATS: VariableNames = { current: "SEATD_MAX_SEATS", former: ["TORAD_SEATD_MAX_SEATS"] };
const UNCAPPED: VariableNames = {
  current: "SEATD_ALLOW_UNCAPPED",
  former: ["TORAD_SEATD_ALLOW_UNCAPPED", "TORAD_SEATD_ALLOW_UNCAPED"],
};

describe("a setting read under its names", () => {
  test("unset under every name is no value", () => {
    expect(readVariable(envOf(), MAX_SEATS)).toEqual({ ok: true, value: undefined });
  });

  test("the seatd name alone is read, and names itself", () => {
    expect(readVariable(envOf(["SEATD_MAX_SEATS", "32"]), MAX_SEATS)).toEqual({
      ok: true,
      value: { value: "32", name: "SEATD_MAX_SEATS" },
    });
  });

  test("the old name alone still works, and the value says it came from there", () => {
    expect(readVariable(envOf(["TORAD_SEATD_MAX_SEATS", "32"]), MAX_SEATS)).toEqual({
      ok: true,
      value: { value: "32", name: "TORAD_SEATD_MAX_SEATS" },
    });
  });

  test("both set alike, once trimmed, is that value under the seatd name", () => {
    const env = envOf(["SEATD_MAX_SEATS", " 32 "], ["TORAD_SEATD_MAX_SEATS", "32"]);
    expect(readVariable(env, MAX_SEATS)).toEqual({
      ok: true,
      value: { value: "32", name: "SEATD_MAX_SEATS" },
    });
  });

  test("both set to different values is a conflict naming both", () => {
    const env = envOf(["SEATD_MAX_SEATS", "32"], ["TORAD_SEATD_MAX_SEATS", "64"]);
    expect(readVariable(env, MAX_SEATS)).toEqual({
      ok: false,
      error: { names: ["SEATD_MAX_SEATS", "TORAD_SEATD_MAX_SEATS"] },
    });
  });

  test("a blank name is unset, so it conflicts with nothing", () => {
    const env = envOf(["SEATD_MAX_SEATS", "  "], ["TORAD_SEATD_MAX_SEATS", "64"]);
    expect(readVariable(env, MAX_SEATS)).toEqual({
      ok: true,
      value: { value: "64", name: "TORAD_SEATD_MAX_SEATS" },
    });
  });

  test("with two old names, any two that disagree conflict, named as they come", () => {
    const oldPair = envOf(["TORAD_SEATD_ALLOW_UNCAPPED", "0"], ["TORAD_SEATD_ALLOW_UNCAPED", "1"]);
    expect(readVariable(oldPair, UNCAPPED)).toEqual({
      ok: false,
      error: { names: ["TORAD_SEATD_ALLOW_UNCAPPED", "TORAD_SEATD_ALLOW_UNCAPED"] },
    });
    const misspeltOnly = envOf(["TORAD_SEATD_ALLOW_UNCAPED", "1"]);
    expect(readVariable(misspeltOnly, UNCAPPED)).toEqual({
      ok: true,
      value: { value: "1", name: "TORAD_SEATD_ALLOW_UNCAPED" },
    });
    const allAlike = envOf(
      ["SEATD_ALLOW_UNCAPPED", "1"],
      ["TORAD_SEATD_ALLOW_UNCAPPED", "1"],
      ["TORAD_SEATD_ALLOW_UNCAPED", "1"],
    );
    expect(readVariable(allAlike, UNCAPPED)).toEqual({
      ok: true,
      value: { value: "1", name: "SEATD_ALLOW_UNCAPPED" },
    });
  });
});

describe("a conflict, described", () => {
  test("names both variables and the fix, and no value", () => {
    const env = envOf(["SEATD_SEAT_TOKEN", "secret-one"], ["TORAD_SEAT_TOKEN", "secret-two"]);
    const read = readVariable(env, { current: "SEATD_SEAT_TOKEN", former: ["TORAD_SEAT_TOKEN"] });
    if (read.ok) {
      throw new Error("two different tokens must conflict");
    }
    const line = describeVariableConflict(read.error);
    expect(line).toBe(
      "SEATD_SEAT_TOKEN and TORAD_SEAT_TOKEN name one setting and hold different values: unset one, or set both alike",
    );
    expect(line).not.toContain("secret");
  });
});
