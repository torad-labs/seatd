import { describe, expect, test } from "bun:test";
import { DONE_RESULT_MAX_BYTES, DONE_VERB, WORK_ID_MAX_BYTES } from "./verb-done.ts";
import { SEAT_DONE_VERBS } from "./verb-seat-result.ts";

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

test("a completion must fit both its result and work-id byte budgets", () => {
  expect(DONE_VERB.parseArguments({}).ok).toBe(false);
  expect(slugOf({ result: "" })).toBe("result-empty");
  expect(slugOf({ result: " \n\t" })).toBe("result-empty");
  expect(slugOf({ result: AT_LIMIT })).toBe("ok");
  expect(slugOf({ result: `${AT_LIMIT}x` })).toBe("result-too-large");
  const workId = "w".repeat(WORK_ID_MAX_BYTES);
  expect(slugOf({ result: "ok", workId })).toBe("ok");
  expect(slugOf({ result: "ok", workId: " " })).toBe("work-id-blank");
  expect(slugOf({ result: "ok", workId: `${workId}w` })).toBe("work-id-too-long");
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
});
