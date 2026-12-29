import { expect, test } from "bun:test";
import { episodeIdOf } from "./episode-id.ts";
import { formatSeatId, parseSeatId } from "./seat-id.ts";

const EPISODE_FORTY_TWO = 42;

test("formats and parses positive seat_<episode> ids and rejects non-ids", () => {
  const episode = episodeIdOf(EPISODE_FORTY_TWO);
  expect(formatSeatId(episode)).toBe("seat_42");
  expect<number | undefined>(parseSeatId("seat_42")).toBe(EPISODE_FORTY_TWO);
  expect(parseSeatId("seat_0")).toBeUndefined();
  expect(parseSeatId("seat_01")).toBeUndefined();
  expect(parseSeatId("seat_-1")).toBeUndefined();
  expect(parseSeatId("seat_worker")).toBeUndefined();
  expect(parseSeatId("worker-1")).toBeUndefined();
});
