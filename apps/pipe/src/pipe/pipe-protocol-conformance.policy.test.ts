import { describe, expect, test } from "bun:test";
import { DEFAULT_VOLATILE_KEYS, diffFrameStreams } from "./pipe-protocol-corpus.policy.ts";

const DURATION_A = 120;
const DURATION_B = 480;

function wire(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(entries);
}

describe("protocol frame diffing", () => {
  test("diffs frame streams accurately and ignores configured volatile fields when requested", () => {
    const expected = [
      { type: "system", subtype: "session_state_changed", state: "running", uuid: "u-1" },
      wire([
        ["type", "result"],
        ["subtype", "success"],
        ["is_error", false],
        ["duration_ms", DURATION_A],
      ]),
    ];
    const actualSame = [
      { type: "system", subtype: "session_state_changed", state: "running", uuid: "u-99" },
      wire([
        ["type", "result"],
        ["subtype", "success"],
        ["is_error", false],
        ["duration_ms", DURATION_B],
      ]),
    ];
    const actualReordered = [actualSame[1], actualSame[0]];

    expect(diffFrameStreams(expected, actualSame, { volatileKeys: DEFAULT_VOLATILE_KEYS })).toEqual([]);
    expect(diffFrameStreams(expected, actualReordered, { volatileKeys: DEFAULT_VOLATILE_KEYS })).toHaveLength(
      2,
    );
  });
});
