import { describe, expect, test } from "bun:test";
import { type Environment, readVariable, type VariableNames } from "./variable-names.ts";

/** An environment from name and value pairs; variable names are not camelCase, so they stay strings. */
function envOf(...pairs: ReadonlyArray<readonly [string, string]>): Environment {
  return Object.fromEntries(pairs);
}

const MAX_SEATS: VariableNames = { current: "SEATD_MAX_SEATS", former: ["TORAD_SEATD_MAX_SEATS"] };

describe("a setting read under its names", () => {
  test("trimmed equal values choose the canonical name; blank values defer to the alias", () => {
    const equal = envOf(["SEATD_MAX_SEATS", " 32 "], ["TORAD_SEATD_MAX_SEATS", "32"]);
    expect(readVariable(equal, MAX_SEATS)).toEqual({
      ok: true,
      value: { value: "32", name: "SEATD_MAX_SEATS" },
    });
    const env = envOf(["SEATD_MAX_SEATS", "  "], ["TORAD_SEATD_MAX_SEATS", "64"]);
    expect(readVariable(env, MAX_SEATS)).toEqual({
      ok: true,
      value: { value: "64", name: "TORAD_SEATD_MAX_SEATS" },
    });
  });
});
