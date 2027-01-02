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

test("doctor shows each pipe check with its own remediation, supplying the status command only for a warning without one", () => {
  const detail =
    "the agent check data has 1 problem, so the check it names is not run: pipeHarnessMap.harnesses.antigravity.check.bounds.givenMs must be a whole number of milliseconds, 0 or more";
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
      { name: "check-data", status: "warn", detail, remediation: "correct it in harness-profiles.json" },
      { name: "agent-check", status: "warn", detail: "agy failed send-now" },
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
    {
      name: "check-data",
      status: "warn",
      detail,
      remediation: "correct it in harness-profiles.json",
    },
    {
      name: "agent-check",
      status: "warn",
      detail: "agy failed send-now",
      remediation: "run `seatd-pipe --check --status` for what each agent check found",
    },
  ]);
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

test("doctor warns only when seatd-pipe usage omits agent checks or managed workflow sessions", () => {
  const usage = "usage: seatd-pipe [--name NAME] [--] COMMAND [ARGUMENT ...]";
  const before = `${usage} | seatd-pipe --version|-V`;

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
  expect(managedSessionLines(PIPE, usage)).toMatchObject([{ name: "workflow-sessions", status: "warn" }]);
  expect(managedSessionLines(PIPE, `${usage} [--managed-v2 NEW_DIR]`)).toEqual([]);
});
