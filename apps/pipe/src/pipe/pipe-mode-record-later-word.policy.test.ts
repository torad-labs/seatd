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
 * Which word stands when several are open at once. An acceptance stands over every request asked before the accepted
 * one; a mode the program says it is still in is no new word; a refused bypass is no restriction; and a request no
 * answer can be matched to counts as refused when it comes.
 */
const BYPASS = "bypassPermissions";

test("a later acceptance supersedes an earlier request even if its refusal arrives last", () => {
  for (const [launched, earlier, accepted] of [
    ["default", "plan", "acceptEdits"],
    ["acceptEdits", "plan", "default"],
    ["default", "acceptEdits", BYPASS],
  ] as const) {
    const first = modeRequested(newModeRecord(launched), "a", earlier);
    const second = modeRequested(first, "b", accepted);
    const taken = modeAnswered(second, "b", true);
    expect(modeCarried(taken).carried, accepted).toBe(accepted);
    expect(modeCarried(modeAnswered(taken, "a", false)).carried, accepted).toBe(accepted);
  }
});

test("a repeat of the launch mode neither rewrites argv nor overrides a pending restriction", () => {
  const start = newModeRecord(BYPASS);
  expect(modeCarried(modeSaid(start, BYPASS)).carried).toBeUndefined();
  const redundant = modeRequested(start, "a", BYPASS);
  expect(modeCarried(modeAnswered(redundant, "a", false)).carried).toBeUndefined();
  const pending = modeRequested(start, "a", "default");
  const repeated = modeSaid(pending, BYPASS);
  expect(modeCarried(modeAnswered(repeated, "a", false)).carried).toBe("default");
  expect(modeCarried(modeAnswered(repeated, "a", true)).carried).toBe("default");
});

test("program identity changes only on replacement, not on requests, mode changes or answers", () => {
  const first = newModeRecord("default");
  const pending = modeRequested(first, "a", "plan");
  const accepted = modeAnswered(modeSaid(pending, "acceptEdits"), "a", true);
  expect(modeUnanswerable(accepted, "default").program).toBe(0);
  const second = modeCarried(pending);
  expect([first.program, second.program, modeCarried(second).program]).toEqual([0, 1, 2]);
});
