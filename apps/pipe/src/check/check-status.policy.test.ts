import { expect, test } from "bun:test";
import type { BuildMark, CheckRecord, FileMark } from "./check-record.types.ts";
import {
  agentCheckLine,
  checkDataLines,
  type ErrorsLog,
  isPipeCandidate,
  isPipeCommand,
  pipeBuildsLine,
} from "./check-status.policy.ts";

/*
 * What `seatd doctor` tells a person about an agent check. This protects that a pass is claimed only for the agent
 * and build installed now; that a failure names its questions; that an agent replaced since its check, or a build
 * never checked, says so; that a person without the agent is told so plainly, with no warning; and that running pipe
 * sessions on the installed file as it was before it was replaced are named by pid, while a process whose file
 * cannot be read, or that runs another install, is said as such and never called replaced. And that errors a check a
 * session started wrote, unseen, are named where the person looks, until a later run of that check; and that a run
 * asked for some questions only is named beside the line and never counted as the build's check.
 */

const PIPE: FileMark = { path: "/opt/seatd/seatd-pipe", size: 100, mtimeMs: 1000, inode: 7, device: 1 };
const OLD_PIPE: FileMark = { ...PIPE, size: 90, mtimeMs: 900, inode: 6 };
const AGY: FileMark = { path: "/opt/agy/agy", size: 50, mtimeMs: 500, inode: 11, device: 1 };
const NEW_AGY: FileMark = { ...AGY, size: 55, mtimeMs: 600, inode: 12 };
const MINUTE_MS = 60_000;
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
    only: undefined,
    conversation: undefined,
    ...overrides,
  };
}

function lineFor(
  records: readonly CheckRecord[],
  installed: { readonly agentFile: FileMark | undefined; readonly errors?: ErrorsLog } = { agentFile: AGY },
): ReturnType<typeof agentCheckLine> {
  return agentCheckLine({
    harness: "antigravity",
    agent: "agy",
    records,
    build: BUILD,
    agentFile: installed.agentFile,
    errors: installed.errors,
  });
}

test("doctor reports the latest whole check on the installed agent and build, naming only failed questions", () => {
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
  const passed = record({ checkedAt: "2026-12-18T09:00:00.000Z" });

  expect(lineFor([failed, passed]).detail).toBe("agy 1.5.32 passed on this build on 2026-12-18");
  const partial = record({
    checkedAt: "2026-12-19T09:00:00.000Z",
    questions: [{ id: "send-now", verdict: "passed" }],
    only: ["send-now"],
  });
  const named = "; a run on 2026-12-19 asked only send-now (passed), which is no check of the build";

  expect(lineFor([failed, partial])).toMatchObject({
    status: "warn",
    detail: `agy 1.5.32 failed send-now, parallel-commands on this build on 2026-12-17${named}`,
  });
  expect(lineFor([partial])).toMatchObject({
    status: "warn",
    detail: `agy has never been checked on this build, seatd-pipe 0.1.1 (abc1234)${named}`,
  });
});

test("doctor names the questions that did not apply, so a pass is not taken for theirs", () => {
  const questions = [
    { id: "turn-ends-at-reply", verdict: "passed" },
    { id: "model-change-mid-turn", verdict: "notApplicable" },
    { id: "model-change-subagent", verdict: "notApplicable" },
  ] as const;

  expect(lineFor([record({ questions })]).detail).toBe(
    "agy 1.5.32 passed on this build on 2026-12-17; model-change-mid-turn, model-change-subagent did not apply",
  );
});

test("a successful check no longer applies after the pipe or the agent is replaced or removed", () => {
  const current = record({});
  expect(lineFor([current])).toMatchObject({
    name: "agent-check",
    status: "ok",
    detail: "agy 1.5.32 passed on this build on 2026-12-17",
  });
  const earlier = record({ build: { ...BUILD, version: "0.1.0", file: OLD_PIPE } });

  expect(lineFor([earlier]).detail).toBe(
    "agy has never been checked on this build, seatd-pipe 0.1.1 (abc1234)",
  );
  const line = lineFor([current], { agentFile: NEW_AGY });

  expect(line.status).toBe("warn");
  expect(line.detail).toBe(
    "agy changed since it was checked on this build (agy 1.5.32 on 2026-12-17); the installed one was never checked",
  );
  expect(lineFor([current], { agentFile: undefined })).toMatchObject({
    status: "ok",
    detail: "agy is not installed here, so there are no antigravity sessions to check",
    remediation: undefined,
  });
});

test("errors a check a session started wrote after its latest run began are named, older ones are not", () => {
  const file = "/srv/seatd/agent-checks/antigravity-agentChange-errors.log";
  const checkedMs = Date.parse("2026-12-17T15:00:00.000Z");
  const after = { file, changedMs: checkedMs + MINUTE_MS };
  const before = { file, changedMs: checkedMs - MINUTE_MS };

  expect(lineFor([record({})], { agentFile: AGY, errors: after })).toMatchObject({
    status: "ok",
    detail: `agy 1.5.32 passed on this build on 2026-12-17; a check a session started wrote errors to ${file}`,
  });
  expect(lineFor([record({})], { agentFile: AGY, errors: before }).detail).toBe(
    "agy 1.5.32 passed on this build on 2026-12-17",
  );
  expect(lineFor([], { agentFile: AGY, errors: before }).detail).toEndWith(`wrote errors to ${file}`);
});

const INSTALLED = "/opt/seatd/seatd-pipe";

test("only a replaced executable warns; other paths, and builds that cannot be read, are told as such", () => {
  const line = pipeBuildsLine({
    installed: INSTALLED,
    running: [
      { pid: 41, exe: INSTALLED },
      { pid: 42, exe: `${INSTALLED} (deleted)` },
    ],
  });

  expect(line.status).toBe("warn");
  expect(line.detail).toBe(
    "1 running seatd-pipe process(es) run the installed file as it was before it was replaced on disk (pids 42); 1 run the installed build",
  );
  const others = pipeBuildsLine({
    installed: INSTALLED,
    running: [
      { pid: 41, exe: INSTALLED },
      { pid: 43, exe: undefined },
      { pid: 44, exe: "/home/someone/.local/lib/seatd/seatd-pipe" },
    ],
  });

  expect(others).toMatchObject({
    status: "ok",
    detail:
      "3 running seatd-pipe process(es): 1 run the installed build; 1 run a seatd-pipe installed at another path; 1 cannot be read here (another user's)",
  });

  expect(pipeBuildsLine({ installed: INSTALLED, running: undefined }).detail).toBe(
    "which build each running pipe session runs cannot be read on this system",
  );
});

test("check data that does not read is a warning saying what is wrong and where to fix it", () => {
  const problem =
    "pipeHarnessMap.harnesses.antigravity.check.bounds.givenMs must be a whole number of milliseconds, 0 or more";

  expect(checkDataLines([], "/root/harness-profiles.json")).toEqual([]);
  expect(checkDataLines([problem], "/root/harness-profiles.json")).toEqual([
    {
      name: "check-data",
      status: "warn",
      detail: `the agent check data has 1 problem, so a check it names is not run: ${problem}`,
      remediation:
        "correct pipeHarnessMap.harnesses.<id>.check in /root/harness-profiles.json, or remove it to use the built-in check",
    },
  ]);
});

test("proc-launched seatd-pipe processes are recognized by their exe target without matching unrelated binaries", () => {
  const procMulticall = ["/proc/4100/exe", "pipe", "--check", "antigravity", ""].join("\0");
  const procStandalone = ["/proc/4100/exe", "--agy", ""].join("\0");
  const procDaemon = ["/proc/4100/exe", "daemon", ""].join("\0");
  const directPipe = ["/opt/seatd/seatd-pipe", "--agy", ""].join("\0");
  const directMulticall = ["/opt/seatd/seatd", "pipe", "--agy", ""].join("\0");
  const unrelated = ["/usr/bin/python3", "script.py", ""].join("\0");

  expect(isPipeCandidate(procMulticall)).toBe(true);
  expect(isPipeCandidate(procStandalone)).toBe(true);
  expect(isPipeCandidate(directPipe)).toBe(true);
  expect(isPipeCandidate(directMulticall)).toBe(true);
  expect(isPipeCandidate(unrelated)).toBe(false);

  expect(isPipeCommand(directPipe, undefined)).toBe(true);
  expect(isPipeCommand(directMulticall, undefined)).toBe(true);
  expect(isPipeCommand("/opt/seatd/seatd\0daemon\0", "/opt/seatd/seatd")).toBe(false);

  expect(isPipeCommand(procMulticall, "/opt/seatd/seatd")).toBe(true);
  expect(isPipeCommand(procMulticall, "/opt/seatd/seatd (deleted)")).toBe(true);
  expect(isPipeCommand(procStandalone, "/opt/seatd/seatd-pipe")).toBe(true);
  expect(isPipeCommand(procStandalone, "/opt/seatd/seatd-pipe (deleted)")).toBe(true);
  expect(isPipeCommand(procDaemon, "/opt/seatd/seatd")).toBe(false);
  expect(isPipeCommand(procMulticall, "/usr/bin/python3")).toBe(false);
  expect(isPipeCommand(procStandalone, "/usr/bin/python3")).toBe(false);
  expect(isPipeCommand(procMulticall, undefined)).toBe(false);
  expect(isPipeCommand(procStandalone, undefined)).toBe(false);
});
