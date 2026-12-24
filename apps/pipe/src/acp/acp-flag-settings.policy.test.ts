import { expect, test } from "bun:test";
import { flagWriteOf } from "./acp-flag-settings.policy.ts";

/*
 * Which settings writes without permissions a session takes, and the effort each asks for. Desktop pushes a person's
 * effort with the session's Ultracode setting beside it, so that write must give its effort and not a refusal.
 */

test("a boolean Ultracode setting neither supplies nor suppresses effort, and any other write is not taken", () => {
  for (const [name, settings, effort] of [
    ["an effort alone", { effortLevel: "high" }, "high"],
    ["an effort with Ultracode off beside it", { effortLevel: "high", ultracode: false }, "high"],
    ["an effort with Ultracode on beside it", { effortLevel: "high", ultracode: true }, "high"],
    ["the same write with its keys the other way round", { ultracode: false, effortLevel: "high" }, "high"],
    ["Ultracode off alone", { ultracode: false }, undefined],
    ["Ultracode on alone", { ultracode: true }, undefined],
  ] as const) {
    expect(flagWriteOf(settings), name).toEqual({ effort });
  }
  for (const [name, settings] of [
    ["an Ultracode that is not true or false", { effortLevel: "high", ultracode: "false" }],
    ["an Ultracode of null", { effortLevel: "high", ultracode: null }],
    ["an effort that is not text", { effortLevel: 7, ultracode: false }],
    ["an effort of only spaces", { effortLevel: "  ", ultracode: false }],
    ["an effort of null beside Ultracode", { effortLevel: null, ultracode: false }],
    ["another key beside them", { effortLevel: "high", ultracode: false, model: "x" }],
    ["a write with no keys", {}],
    ["no settings at all", undefined],
  ] as const) {
    expect(flagWriteOf(settings), name).toBeUndefined();
  }
});
