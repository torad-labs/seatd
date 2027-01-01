import { expect, test } from "bun:test";
import { isStatusOffered, managedSessionLines, pipeLinesOf, predatesStatus } from "./doctor-pipe.policy.ts";

/*
 * `seatd doctor` shows what the installed seatd-pipe says of its running sessions. This protects that its line is
 * shown as it said it, that a warning always tells the person what to run, and that an answer doctor cannot read
 * (an older seatd-pipe, a crash, a line it does not know) is one warning saying so, never taken for a pass.
 */

const PIPE = "/opt/seatd/seatd-pipe";

function answer(checks: unknown): { code: number; text: string } {
  return { code: 0, text: JSON.stringify({ checks }) };
}

test("doctor shows the pipe's line with its own remediation, supplying the status command only for a warning without one", () => {
  const detail = "1 running seatd-pipe process(es) run a build replaced";
  const replaced = { name: "pipe-builds", status: "warn", detail } as const;
  const remediation = "start those sessions again";
  expect(pipeLinesOf(PIPE, answer([{ ...replaced, remediation }]))).toEqual([{ ...replaced, remediation }]);
  expect(pipeLinesOf(PIPE, answer([replaced]))).toEqual([
    { ...replaced, remediation: "run `seatd-pipe --check --status` to see it again" },
  ]);
  expect(
    pipeLinesOf(PIPE, answer([{ name: "pipe-builds", status: "ok", detail, remediation: null }])),
  ).toEqual([{ name: "pipe-builds", status: "ok", detail, remediation: undefined }]);
});

test("an answer doctor cannot read is one warning saying why, never a pass", () => {
  const unreadable = [
    { code: 2, text: "usage: seatd-pipe ..." },
    { code: 0, text: "not json" },
    answer([]),
    answer([{ name: "pipe-builds", status: "great", detail: "fine" }]),
    answer([{ name: "holder", status: "ok", detail: "fine" }]),
  ];

  for (const output of unreadable) {
    const lines = pipeLinesOf(PIPE, output);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ name: "pipe-builds", status: "warn" });
    expect(lines[0]?.detail).toStartWith(`${PIPE} did not say which build its sessions run: `);
  }
});

test("doctor warns only when seatd-pipe usage omits its status or managed workflow sessions", () => {
  const usage = "usage: seatd-pipe [--name NAME] [--] COMMAND [ARGUMENT ...]";
  const before = `${usage} | seatd-pipe --version|-V`;

  expect(isStatusOffered(before)).toBe(false);
  expect(isStatusOffered(`${before} | seatd-pipe --check --status [--json] [--root DIR]`)).toBe(true);
  expect(predatesStatus(PIPE)).toMatchObject([
    { name: "pipe-builds", status: "warn", remediation: "install seatd-pipe from the same release as seatd" },
  ]);
  expect(managedSessionLines(PIPE, usage)).toMatchObject([{ name: "workflow-sessions", status: "warn" }]);
  expect(managedSessionLines(PIPE, `${usage} [--managed-v2 NEW_DIR]`)).toEqual([]);
});
