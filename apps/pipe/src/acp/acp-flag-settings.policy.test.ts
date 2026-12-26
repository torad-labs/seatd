import { expect, test } from "bun:test";
import { flagWriteOf } from "./acp-flag-settings.policy.ts";

/*
 * What a session takes of a settings write besides permissions, and the effort it asks for. Desktop pushes a person's
 * effort with the session's Ultracode setting beside it, and nothing beside an effort may cost the person that effort.
 */

test("an effort is taken whatever rides along, and each key the session does not take is named", () => {
  for (const [name, settings, effort, notTaken] of [
    ["an effort alone", { effortLevel: "high" }, "high", []],
    ["an effort with Ultracode off beside it", { effortLevel: "high", ultracode: false }, "high", []],
    ["an effort with Ultracode on beside it", { ultracode: true, effortLevel: "high" }, "high", []],
    ["Ultracode alone", { ultracode: false }, undefined, []],
    ["another key beside them", { effortLevel: "high", ultracode: false, model: "x" }, "high", ["model"]],
    [
      "an Ultracode that is not true or false",
      { effortLevel: "high", ultracode: "false" },
      "high",
      ["ultracode"],
    ],
    [
      "an effort of null beside Ultracode",
      { effortLevel: null, ultracode: false },
      undefined,
      ["effortLevel"],
    ],
    ["permissions, which are read apart", { effortLevel: "low", permissions: {} }, "low", []],
  ] as const) {
    expect(flagWriteOf(settings), name).toEqual({ effort, isTaken: true, notTaken });
  }
});

test("a write with nothing the session takes is not taken", () => {
  for (const [name, settings] of [
    ["an effort that is not text", { effortLevel: 7 }],
    ["an effort of only spaces", { effortLevel: "  " }],
    ["another key alone", { model: "x" }],
    ["permissions alone", { permissions: {} }],
    ["a write with no keys", {}],
    ["no settings at all", undefined],
  ] as const) {
    expect(flagWriteOf(settings).isTaken, name).toBe(false);
  }
});
