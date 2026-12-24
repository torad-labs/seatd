import { expect, test } from "bun:test";
import {
  modeAnswered,
  modeCarried,
  modeRequested,
  modeSaid,
  modeUnanswerable,
  newModeRecord,
} from "./pipe-mode-record.policy.ts";

/*
 * The mode a replacement program is started in, as each thing asked, answered and said leaves it, read in the order
 * it came. A request counts by its outcome: a refused or unanswered one changes nothing, unless it could only
 * restrict the session (to plan, or off a settled bypass). No mode at all means the first launch's own argv.
 */
const BYPASS = "bypassPermissions";

test("an unanswered, unmatchable or refused request can only restrict; acceptance sets the exact seed", () => {
  for (const [launched, mode, restricted] of [
    ["default", "acceptEdits", undefined],
    ["default", BYPASS, undefined],
    ["default", "plan", "plan"],
    [undefined, "plan", "plan"],
    [BYPASS, "default", "default"],
  ] as const) {
    const label = `${launched} to ${mode}`;
    const start = newModeRecord(launched);
    const asked = modeRequested(start, "a", mode);
    expect(modeCarried(start).carried, label).toBeUndefined();
    expect(modeCarried(asked).carried, label).toBe(restricted);
    expect(modeCarried(modeUnanswerable(start, mode)).carried, label).toBe(restricted);
    expect(modeCarried(modeAnswered(asked, "a", false)).carried, label).toBe(restricted);
    expect(modeCarried(modeAnswered(asked, "a", true)).carried, label).toBe(mode);
  }
});

test("leaving accepted plan on refusal is impossible on both the original and the replacement", () => {
  for (const launched of ["default", BYPASS]) {
    const asked = modeRequested(newModeRecord(launched), "a", "plan");
    const accepted = modeAnswered(asked, "a", true);
    for (const program of [accepted, modeCarried(accepted)]) {
      const move = modeRequested(program, "b", "default");
      expect(
        modeCarried(modeAnswered(move, "b", false)).carried,
        `${launched} program ${program.program}`,
      ).toBe("plan");
    }
  }
});

test("a changed status supersedes a refusal regardless of arrival order, but an acceptance can override it", () => {
  const reported = "acceptEdits";
  for (const [launched, mode, earlier] of [
    ["default", BYPASS, reported],
    ["default", "plan", "plan"],
    [BYPASS, "plan", "plan"],
  ] as const) {
    const start = newModeRecord(launched);
    const before = modeRequested(modeSaid(start, reported), "a", mode);
    const asked = modeRequested(start, "a", mode);
    const during = modeSaid(asked, reported);
    const label = `${launched} to ${mode}`;
    expect(modeCarried(during).carried, label).toBe(reported);
    expect(modeCarried(modeAnswered(during, "a", false)).carried, label).toBe(reported);
    expect(modeCarried(modeAnswered(during, "a", true)).carried, label).toBe(mode);
    const accepted = modeAnswered(asked, "a", true);
    expect(modeCarried(modeSaid(accepted, reported)).carried, label).toBe(reported);
    expect(modeCarried(modeAnswered(before, "a", false)).carried, label).toBe(earlier);
  }
});

test("a second request restricts only an accepted bypass, not one merely pending", () => {
  const first = modeRequested(newModeRecord("default"), "a", BYPASS);
  for (const mode of ["acceptEdits", "default"]) {
    const both = modeRequested(first, "b", mode);
    const firstRefused = modeAnswered(both, "a", false);
    expect(modeCarried(modeAnswered(firstRefused, "b", false)).carried, mode).toBeUndefined();
    expect(modeCarried(modeAnswered(firstRefused, "b", true)).carried, mode).toBe(mode);
    const secondRefused = modeAnswered(both, "b", false);
    expect(modeCarried(modeAnswered(secondRefused, "a", false)).carried, mode).toBeUndefined();
    const firstAccepted = modeAnswered(both, "a", true);
    expect(modeCarried(modeAnswered(firstAccepted, "b", false)).carried, mode).toBe(mode);
  }
});

test("unknown and previous-program answers cannot grant bypass", () => {
  const start = newModeRecord("default");
  expect(modeCarried(modeAnswered(modeAnswered(start, "z", true), "z", false)).carried).toBeUndefined();
  const next = modeCarried(modeRequested(start, "a", BYPASS));
  expect(modeCarried(modeAnswered(next, "a", true)).carried).toBeUndefined();
});

test("reusing an open id and evicting the oldest request both settle it as refused", () => {
  const kept = 32;
  for (const [mode, reused, carried] of [
    [BYPASS, "acceptEdits", undefined],
    ["plan", BYPASS, "plan"],
  ] as const) {
    const first = modeRequested(newModeRecord("default"), "first", mode);
    const second = modeRequested(first, "first", reused);
    expect(
      second.open.map((request) => request.mode),
      mode,
    ).toEqual([reused]);
    expect(modeCarried(modeAnswered(second, "first", false)).carried, mode).toBe(carried);

    let record = first;
    for (let ask = 0; ask < kept - 1; ask += 1) {
      record = modeRequested(record, `later-${ask}`, "acceptEdits");
    }
    expect(record.open, mode).toHaveLength(kept);
    expect(record.open[0]?.id, mode).toBe("first");
    expect(modeAnswered(record, "first", true).settled, mode).toBe(mode);
    record = modeRequested(record, `later-${kept - 1}`, "acceptEdits");
    expect(record.open, mode).toHaveLength(kept);
    expect(record.open[0]?.id, mode).toBe("later-0");
    expect(modeAnswered(record, "first", true), mode).toBe(record);
    expect(modeCarried(record).carried, mode).toBe(carried);
  }
});
