import { expect, test } from "bun:test";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import type { BuildMark, CheckRecord, FileMark } from "./check-record.types.ts";
import { dueAt } from "./check-trigger.policy.ts";

/*
 * When a check starts by itself. Each start costs an agent conversation and several turns of the person's quota, so
 * this protects that it starts only when something changed that no record covers: a build installed and never
 * checked with this agent, or an agent replaced since its latest check; that each moment's switch turns it off;
 * that a session never starts the first check on a root; that one agent change starts one check, not one per
 * session; and that a run asked for some questions only is no check of the build, whatever it found.
 */

const PIPE: FileMark = { path: "/opt/seatd/seatd-pipe", size: 100, mtimeMs: 1000, inode: 7, device: 1 };
const AGY: FileMark = { path: "/opt/agy/agy", size: 50, mtimeMs: 500, inode: 11, device: 1 };
const NEW_AGY: FileMark = { ...AGY, size: 55, mtimeMs: 600, inode: 12 };
const BUILD: BuildMark = { version: "0.1.1", commit: "abc1234", file: PIPE };
const NEW_BUILD: BuildMark = { version: "0.1.2", commit: "def5678", file: { ...PIPE, inode: 8 } };

function checkWith(check: unknown): AgentCheck {
  const profiles = [{ provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check } } } }];
  const read: AgentCheck | undefined = readAgentChecks({ builtIn, profiles }).checks.antigravity;
  if (read === undefined) {
    throw new Error("the check did not read");
  }
  return read;
}

const CHECK = checkWith({ onAgentChange: true, onInstall: true });
const RECORD: CheckRecord = {
  harness: "antigravity",
  agent: { name: "agy", version: "1.5.32", file: AGY },
  build: BUILD,
  checkedAt: "2026-12-17T15:00:00.000Z",
  trigger: "command",
  outcome: "passed",
  reason: undefined,
  questions: [],
  only: undefined,
  conversation: undefined,
};
/** A run asked for one question by name, which it passed. */
const PARTIAL: CheckRecord = { ...RECORD, only: ["send-now"] };

const checked: Parameters<typeof dueAt>[1] = {
  check: CHECK,
  records: [RECORD],
  attempted: undefined,
  build: BUILD,
  agentFile: AGY,
};

test("install checks an enabled, previously unchecked build and agent pair", () => {
  expect(dueAt("install", checked)).toEqual({
    isDue: false,
    why: "this build was already checked with this agent",
  });
  expect(dueAt("install", { ...checked, build: NEW_BUILD })).toEqual({ isDue: true, why: "" });
  expect(dueAt("install", { ...checked, records: [PARTIAL] })).toEqual({ isDue: true, why: "" });
  expect(dueAt("install", { ...checked, check: checkWith({ onInstall: false }), records: [] })).toEqual({
    isDue: false,
    why: "onInstall is off in its profile",
  });
});

test("an opted-in session starts one check after a previously checked agent changes", () => {
  expect(dueAt("agentChange", { ...checked, records: [] })).toEqual({
    isDue: false,
    why: "it was never checked here, which is the install's or the person's to start",
  });
  expect(dueAt("agentChange", { ...checked, records: [PARTIAL] })).toEqual({
    isDue: false,
    why: "it was never checked here, which is the install's or the person's to start",
  });
  expect(dueAt("agentChange", checked)).toEqual({
    isDue: false,
    why: "the agent has not changed since its latest check",
  });
  const partialOnNew: CheckRecord = { ...PARTIAL, agent: { ...PARTIAL.agent, file: NEW_AGY } };
  expect(dueAt("agentChange", { ...checked, records: [RECORD, partialOnNew], agentFile: NEW_AGY })).toEqual({
    isDue: true,
    why: "",
  });
  const changed = { ...checked, agentFile: NEW_AGY };
  expect(dueAt("agentChange", changed)).toEqual({ isDue: true, why: "" });
  expect(dueAt("agentChange", { ...changed, attempted: NEW_AGY })).toEqual({
    isDue: false,
    why: "a check of this agent was already started",
  });
  expect(dueAt("agentChange", { ...changed, check: checkWith({ onAgentChange: false }) })).toEqual({
    isDue: false,
    why: "onAgentChange is off in its profile",
  });
});

test("built-in and omitted settings keep live checks manual across changes to the build and agent", () => {
  const definition = Object.fromEntries(
    Object.entries(builtIn.antigravity).filter(
      ([field]) => field !== "onInstall" && field !== "onAgentChange",
    ),
  );
  const read = readAgentChecks({ builtIn: { antigravity: definition }, profiles: [] });
  expect(read.problems).toEqual([]);
  const check: AgentCheck | undefined = read.checks.antigravity;
  if (check === undefined) {
    throw new Error("the check did not read");
  }
  for (const profile of [checkWith({}), check]) {
    const updated = { ...checked, check: profile, build: NEW_BUILD, agentFile: NEW_AGY };
    expect(dueAt("install", updated)).toEqual({ isDue: false, why: "onInstall is off in its profile" });
    expect(dueAt("agentChange", updated)).toEqual({
      isDue: false,
      why: "onAgentChange is off in its profile",
    });
    expect(dueAt("command", updated)).toEqual({ isDue: true, why: "" });
  }
});
