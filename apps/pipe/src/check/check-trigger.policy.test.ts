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
 * that a session never starts the first check on a root; and that one agent change starts one check, not one per
 * session.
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

const CHECK = checkWith({});
const RECORD: CheckRecord = {
  harness: "antigravity",
  agent: { name: "agy", version: "1.5.32", file: AGY },
  build: BUILD,
  checkedAt: "2026-12-17T15:00:00.000Z",
  trigger: "command",
  outcome: "passed",
  reason: undefined,
  questions: [],
  conversation: undefined,
};

test("an install of a build never checked with this agent is due", () => {
  const due = dueAt("install", {
    check: CHECK,
    records: [RECORD],
    attempted: undefined,
    build: NEW_BUILD,
    agentFile: AGY,
  });

  expect(due).toEqual({ isDue: true, why: "" });
});

test("an install of a build already checked with this agent is not due", () => {
  const due = dueAt("install", {
    check: CHECK,
    records: [RECORD],
    attempted: undefined,
    build: BUILD,
    agentFile: AGY,
  });

  expect(due).toEqual({ isDue: false, why: "this build was already checked with this agent" });
});

test("onInstall off stops the install start", () => {
  const due = dueAt("install", {
    check: checkWith({ onInstall: false }),
    records: [],
    attempted: undefined,
    build: BUILD,
    agentFile: AGY,
  });

  expect(due.isDue).toBe(false);
});

test("an agent replaced since its latest check is due once", () => {
  const input = { check: CHECK, records: [RECORD], build: BUILD, agentFile: NEW_AGY };

  expect(dueAt("agentChange", { ...input, attempted: undefined }).isDue).toBe(true);
  expect(dueAt("agentChange", { ...input, attempted: NEW_AGY })).toEqual({
    isDue: false,
    why: "a check of this agent was already started",
  });
});

test("a session never starts the first check on a root", () => {
  const due = dueAt("agentChange", {
    check: CHECK,
    records: [],
    attempted: undefined,
    build: BUILD,
    agentFile: AGY,
  });

  expect(due.isDue).toBe(false);
});

test("an unchanged agent is not due at a session start", () => {
  const due = dueAt("agentChange", {
    check: CHECK,
    records: [RECORD],
    attempted: undefined,
    build: BUILD,
    agentFile: AGY,
  });

  expect(due).toEqual({ isDue: false, why: "the agent has not changed since its latest check" });
});

test("onAgentChange off stops the session-start check", () => {
  const due = dueAt("agentChange", {
    check: checkWith({ onAgentChange: false }),
    records: [RECORD],
    attempted: undefined,
    build: BUILD,
    agentFile: NEW_AGY,
  });

  expect(due.isDue).toBe(false);
});

test("a person's own command always runs", () => {
  const due = dueAt("command", {
    check: checkWith({ onInstall: false, onAgentChange: false }),
    records: [RECORD],
    attempted: undefined,
    build: BUILD,
    agentFile: AGY,
  });

  expect(due.isDue).toBe(true);
});
