import { expect, test } from "bun:test";
import {
  agentLinesOf,
  isStatusOffered,
  managedSessionLines,
  predatesChecks,
} from "./doctor-agents.policy.ts";

/*
 * `seatd doctor` shows what the installed seatd-pipe says of its agent checks. This protects that its lines are
 * shown as it said them, that a warning always tells the person what to run, and that an answer doctor cannot read
 * (an older seatd-pipe, a crash, a line it does not know) is one warning saying so, never taken for a pass.
 */

const PIPE = "/opt/seatd/seatd-pipe";

function answer(checks: unknown): { code: number; text: string } {
  return { code: 0, text: JSON.stringify({ checks }) };
}

test("the pipe's lines are shown as it said them", () => {
  const lines = agentLinesOf(
    PIPE,
    answer([
      {
        name: "agent-check",
        status: "ok",
        detail: "agy 1.5.32 passed on this build on 2026-12-17",
        remediation: null,
      },
      {
        name: "pipe-builds",
        status: "warn",
        detail: "1 running seatd-pipe process(es) run a build replaced",
        remediation: "start those sessions again",
      },
    ]),
  );

  expect(lines).toEqual([
    {
      name: "agent-check",
      status: "ok",
      detail: "agy 1.5.32 passed on this build on 2026-12-17",
      remediation: undefined,
    },
    {
      name: "pipe-builds",
      status: "warn",
      detail: "1 running seatd-pipe process(es) run a build replaced",
      remediation: "start those sessions again",
    },
  ]);
});

test("a warning with no remediation is given the command that shows the details", () => {
  const [line] = agentLinesOf(
    PIPE,
    answer([{ name: "agent-check", status: "warn", detail: "agy failed send-now" }]),
  );

  expect(line?.remediation).toBe("run `seatd-pipe --check --status` for what each agent check found");
});

test("an answer doctor cannot read is one warning saying why, never a pass", () => {
  const unreadable = [
    { code: 2, text: "usage: seatd-pipe ..." },
    { code: 0, text: "not json" },
    answer([]),
    answer([{ name: "agent-check", status: "great", detail: "fine" }]),
    answer([{ name: "holder", status: "ok", detail: "fine" }]),
  ];

  for (const output of unreadable) {
    const lines = agentLinesOf(PIPE, output);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ name: "agent-check", status: "warn" });
    expect(lines[0]?.detail).toStartWith(`${PIPE} did not say what its agent checks found: `);
  }
});

test("a seatd-pipe whose usage does not offer the checks' status is never asked for it", () => {
  const before = "usage: seatd-pipe [--name NAME] [--] COMMAND [ARGUMENT ...] | seatd-pipe --version|-V";

  expect(isStatusOffered(before)).toBe(false);
  expect(isStatusOffered(`${before} | seatd-pipe --check --status [--json] [--root DIR]`)).toBe(true);
  expect(predatesChecks(PIPE)).toEqual([
    {
      name: "agent-check",
      status: "warn",
      detail: `${PIPE} predates agent checks, so what its agents were checked for is unknown`,
      remediation: "install seatd-pipe from the same release as seatd, so the two read the same records",
    },
  ]);
});

test("a seatd-pipe that cannot run a workflow's sessions is said, and one that can is not", () => {
  const before = "usage: seatd-pipe [--name NAME] [--] COMMAND [ARGUMENT ...]";

  expect(managedSessionLines(PIPE, before)).toMatchObject([{ name: "workflow-sessions", status: "warn" }]);
  expect(managedSessionLines(PIPE, `${before} [--managed-v2 NEW_DIR]`)).toEqual([]);
});

test("what is wrong with the agent check data is shown, with what to fix", () => {
  const detail =
    "the agent check data has 1 problem, so the check it names is not run: pipeHarnessMap.harnesses.antigravity.check.bounds.givenMs must be a whole number of milliseconds, 0 or more";
  const [line] = agentLinesOf(
    PIPE,
    answer([
      { name: "check-data", status: "warn", detail, remediation: "correct it in harness-profiles.json" },
    ]),
  );

  expect(line).toEqual({
    name: "check-data",
    status: "warn",
    detail,
    remediation: "correct it in harness-profiles.json",
  });
});
