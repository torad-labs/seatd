import { expect, test } from "bun:test";
import { parseRecordedCorpus } from "./pipe-protocol-corpus.policy.ts";

/*
 * Reading back a recording `seatd-pipe --record <dir>` made: a line says when, which way and for which seat, or it is
 * not read at all, so a recording that lost one of them is refused rather than checked as though it were whole.
 */

const WHOLE = { ts: "2026-12-17T12:00:00.000Z", dir: "app->cli", seat: "desk" } as const;

test("a recorded line with its time, direction and seat is read, with the extras it carries", () => {
  const read = parseRecordedCorpus(
    `${JSON.stringify({ ...WHOLE, hostSession: "local_1", cliSessionId: "cli-1", frame: { type: "user" } })}\n`,
  );
  expect(read).toEqual([
    { ...WHOLE, hostSession: "local_1", cliSessionId: "cli-1", frame: { type: "user" } },
  ]);
});
test("a recorded line needs time, a recognized direction and a seat", () => {
  for (const [missing, line] of [
    ["its time", { dir: WHOLE.dir, seat: WHOLE.seat }],
    ["its direction", { ts: WHOLE.ts, seat: WHOLE.seat }],
    ["a direction of either way", { ...WHOLE, dir: "sideways" }],
    ["its seat", { ts: WHOLE.ts, dir: WHOLE.dir }],
  ] as const) {
    expect(() => parseRecordedCorpus(`${JSON.stringify(line)}\n`), missing).toThrow(
      "Recorded corpus line missing required ts, dir, or seat metadata",
    );
  }
});

test("a recorded line that is not a JSON object is refused", () => {
  expect(() => parseRecordedCorpus("[1, 2]\n")).toThrow("Recorded corpus line must be a JSON object");
});
