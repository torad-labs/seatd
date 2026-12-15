import { describe, expect, test } from "bun:test";
import { DONE_RESULT_MAX_BYTES, DONE_VERB, WORK_ID_MAX_BYTES } from "./verb-done.ts";
import { SEAT_DONE_VERBS } from "./verb-seat-result.ts";
import { VERB_ADDED_CAPABILITIES } from "./verbs.ts";

/** A reason's slug: what a caller branches on. */
function slugOf(args: Record<string, unknown>): string {
  const parsed = DONE_VERB.parseArguments(JSON.parse(JSON.stringify(args)));
  if (parsed.ok) {
    return "ok";
  }
  return parsed.error.reason.split(":")[0] ?? "";
}

/** "é" is two bytes of UTF-8, so a result of half the limit in it is exactly the limit. */
const AT_LIMIT = "é".repeat(DONE_RESULT_MAX_BYTES / 2);

const DONE_TABLE: readonly (readonly [string, Record<string, unknown>, string])[] = [
  ["a result is taken", { result: "shipped" }, "ok"],
  ["a result at the limit, counted in UTF-8 bytes, is taken", { result: AT_LIMIT }, "ok"],
  ["one byte past the limit is refused", { result: `${AT_LIMIT}x` }, "result-too-large"],
  ["an empty result is refused", { result: "" }, "result-empty"],
  ["a blank result is refused", { result: " \n\t" }, "result-empty"],
  ["a work id is taken", { result: "ok", workId: "task-1" }, "ok"],
  ["a blank work id is refused", { result: "ok", workId: " " }, "work-id-blank"],
  [
    "a long work id is refused",
    { result: "ok", workId: "w".repeat(WORK_ID_MAX_BYTES + 1) },
    "work-id-too-long",
  ],
];

describe("done's arguments", () => {
  test.each(DONE_TABLE)("%s", (_title, args, expected) => {
    expect(slugOf(args)).toBe(expected);
  });

  test("a result with no text field is malformed", () => {
    expect(DONE_VERB.parseArguments({}).ok).toBe(false);
  });
});

describe("result's arguments and replies", () => {
  test("an episode is a seat_<episode> id or nothing", () => {
    expect(SEAT_DONE_VERBS.result.parseArguments({ seat: "a", episode: "seat_3" }).ok).toBe(true);
    expect(SEAT_DONE_VERBS.result.parseArguments({ seat: "a" }).ok).toBe(true);
    expect(SEAT_DONE_VERBS.result.parseArguments({ seat: "a", episode: "3" }).ok).toBe(false);
  });

  test("a state this build does not know reads as unknown", () => {
    expect(SEAT_DONE_VERBS.result.readResult({ state: "paused", seat: "a", episode: "seat_3" })).toEqual({
      ok: true,
      value: { state: "unknown", seat: "a", episode: "seat_3", reason: undefined },
    });
  });

  test("seat-done takes the hello's place after isolated-seats-v1", () => {
    expect(VERB_ADDED_CAPABILITIES.at(-1)).toEqual({ capability: "seat-done", place: 48, optIn: undefined });
  });
});
