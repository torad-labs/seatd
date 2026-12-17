import { expect, test } from "bun:test";
import type { BuildMark, CheckRecord, FileMark } from "./check-record.types.ts";
import { agentCheckLine, pipeBuildsLine } from "./check-status.policy.ts";

/*
 * What `seatd doctor` tells a person about an agent check. This protects that a pass is claimed only for the agent
 * and build installed now; that a failure names its questions; that an agent replaced since its check, or a build
 * never checked, says so; and that running pipe sessions on a build replaced on disk are named by pid, while a
 * system where that cannot be read says it cannot.
 */

const PIPE: FileMark = { path: "/opt/seatd/seatd-pipe", size: 100, mtimeMs: 1000, inode: 7, device: 1 };
const OLD_PIPE: FileMark = { ...PIPE, size: 90, mtimeMs: 900, inode: 6 };
const AGY: FileMark = { path: "/opt/agy/agy", size: 50, mtimeMs: 500, inode: 11, device: 1 };
const NEW_AGY: FileMark = { ...AGY, size: 55, mtimeMs: 600, inode: 12 };
const BUILD: BuildMark = { version: "0.1.1", commit: "abc1234", file: PIPE };

function record(overrides: Partial<CheckRecord>): CheckRecord {
  return {
    harness: "antigravity",
    agent: { name: "agy", version: "1.5.32", file: AGY },
    build: BUILD,
    checkedAt: "2026-12-17T15:00:00.000Z",
    trigger: "command",
    outcome: "passed",
    reason: undefined,
    questions: [],
    ...overrides,
  };
}

function lineFor(
  records: readonly CheckRecord[],
  installed: { readonly agentFile: FileMark | undefined } = { agentFile: AGY },
): ReturnType<typeof agentCheckLine> {
  return agentCheckLine({
    harness: "antigravity",
    agent: "agy",
    records,
    build: BUILD,
    agentFile: installed.agentFile,
  });
}

test("an agent that passed on this build with the agent installed now is ok, with the day", () => {
  expect(lineFor([record({})])).toMatchObject({
    name: "agent-check",
    status: "ok",
    detail: "agy 1.5.32 passed on this build on 2026-12-17",
  });
});

test("a failed check names the questions that failed", () => {
  const failed = record({
    outcome: "failed",
    questions: [
      { id: "turn-ends-at-reply", verdict: "passed" },
      { id: "send-now", verdict: "failed" },
      { id: "parallel-commands", verdict: "failed" },
    ],
  });

  expect(lineFor([failed])).toMatchObject({
    status: "warn",
    detail: "agy 1.5.32 failed send-now, parallel-commands on this build on 2026-12-17",
  });
});

test("a pass on an earlier build does not count for this one", () => {
  const earlier = record({ build: { ...BUILD, version: "0.1.0", file: OLD_PIPE } });

  expect(lineFor([earlier]).detail).toBe(
    "agy has never been checked on this build, seatd-pipe 0.1.1 (abc1234)",
  );
});

test("an agent replaced since its check on this build is said to be unchecked", () => {
  const line = lineFor([record({})], { agentFile: NEW_AGY });

  expect(line.status).toBe("warn");
  expect(line.detail).toBe(
    "agy changed since it was checked on this build (agy 1.5.32 on 2026-12-17); the installed one was never checked",
  );
});

test("the latest record for this agent and build is the one shown", () => {
  const failed = record({ outcome: "failed", questions: [{ id: "send-now", verdict: "failed" }] });
  const passed = record({ checkedAt: "2026-12-18T09:00:00.000Z" });

  expect(lineFor([failed, passed]).detail).toBe("agy 1.5.32 passed on this build on 2026-12-18");
});

test("an agent not on PATH is said, with no claim about its check", () => {
  expect(lineFor([record({})], { agentFile: undefined }).detail).toBe(
    "agy is not on PATH here, so antigravity sessions cannot run or be checked",
  );
});

test("running pipes on a build replaced on disk are named by pid", () => {
  const line = pipeBuildsLine({
    installed: PIPE,
    running: [
      { pid: 41, file: PIPE },
      { pid: 42, file: OLD_PIPE },
    ],
  });

  expect(line.status).toBe("warn");
  expect(line.detail).toBe(
    "1 running seatd-pipe process(es) run a build replaced on disk since they started, not the installed one (pids 42); 1 run the installed build",
  );
});

test("running pipes all on the installed build are ok", () => {
  expect(pipeBuildsLine({ installed: PIPE, running: [{ pid: 41, file: PIPE }] })).toMatchObject({
    status: "ok",
    detail: "1 running seatd-pipe process(es), all on the installed build",
  });
});

test("a system where running builds cannot be read says so rather than guessing", () => {
  expect(pipeBuildsLine({ installed: PIPE, running: undefined }).detail).toBe(
    "which build each running pipe session runs cannot be read on this system",
  );
});
