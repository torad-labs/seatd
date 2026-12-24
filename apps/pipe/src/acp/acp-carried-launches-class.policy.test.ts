import { expect, test } from "bun:test";
import { PID, START } from "./_acp-carried-fixtures.ts";
import {
  type CarriedClass,
  carriedClassOf,
  maySweep,
  refusalOf,
  unresolvedWordsOf,
} from "./acp-carried-launches.policy.ts";
import type { WitnessedGroup } from "./acp-command-stop.policy.ts";
import type { LaunchIdentity } from "./acp-launch-identity.policy.ts";

/*
 * What became of a command that outlived its connection, row by row: every reading of its launch record and of the
 * process it names, and when its folder may be removed. A wrong row here signals a process that only shares a pid,
 * or tells a person a running command has ended. Where a launch was recorded, which is asked first, is
 * `acp-origin-proof.policy.test.ts`.
 */

/** Words that would tell a person the command is over. */
const AN_END = /no longer running|stopped|completed|failed/u;

const ONE: LaunchIdentity = { kind: "one", pid: PID, start: START, form: "ticks" };
const LIVE: WitnessedGroup = { kind: "live", pgid: PID };
const LEADERLESS: WitnessedGroup = { kind: "leaderless", pgid: PID, why: "absent" };
const ANOTHER_LIFE: WitnessedGroup = { kind: "leaderless", pgid: PID, why: "replaced" };
const UNVERIFIED: WitnessedGroup = { kind: "unverified", reason: "refused" };
const RESTORED: CarriedClass = { kind: "restored" };
const GONE: CarriedClass = { kind: "gone" };

function unknown(reason: "olderBuild" | "unidentified" | "ambiguous" | "unverified"): CarriedClass {
  return { kind: "unresolved", reason };
}

test("leader evidence restores a live group only on the same boot; only an empty leaderless group proves exit", () => {
  const unsure = unknown("unverified");
  for (const [label, group, isGroupEmpty, same] of [
    ["live", LIVE, undefined, RESTORED],
    ["unverified", UNVERIFIED, undefined, unsure],
    ["missing", undefined, undefined, unsure],
    ["gone, empty", LEADERLESS, true, GONE],
    ["gone, occupied", LEADERLESS, false, unsure],
    ["gone, unread", LEADERLESS, undefined, unsure],
    ["replaced, empty", ANOTHER_LIFE, true, GONE],
    ["replaced, occupied", ANOTHER_LIFE, false, unsure],
    ["replaced, unread", ANOTHER_LIFE, undefined, unsure],
  ] as const) {
    const evidence = { launch: ONE, group, isGroupEmpty };
    expect(carriedClassOf({ ...evidence, scope: "same" }), label).toEqual(same);
    expect(carriedClassOf({ ...evidence, scope: "rebooted" }), label).toEqual(GONE);
    expect(carriedClassOf({ ...evidence, scope: "unknown" }), label).toEqual(unsure);
  }
});

test("a reboot can settle only a positively identified, machine-specific launch", () => {
  for (const [launch, reason] of [
    [undefined, "unidentified"],
    [{ kind: "unidentified" }, "unidentified"],
    [{ kind: "ambiguous" }, "ambiguous"],
    [{ kind: "unversioned" }, "olderBuild"],
    [{ kind: "one", pid: PID, start: "Tue Dec 15 00:00:00 2026", form: "ctime" }, "unverified"],
    [{ kind: "one", pid: PID, start: START, form: "micros" }, "unverified"],
  ] as const) {
    const evidence = { launch, group: undefined, isGroupEmpty: undefined };
    const label = JSON.stringify({ launch });
    expect(carriedClassOf({ ...evidence, scope: "same" }), label).toEqual(unknown(reason));
    expect(carriedClassOf({ ...evidence, scope: "rebooted" }), label).toEqual(unknown(reason));
    expect(carriedClassOf({ ...evidence, scope: "unknown" }), label).toEqual(unknown("unverified"));
  }
});

test("a command not restored refuses Stop and an unresolved state is never described as ended", () => {
  expect(refusalOf(GONE)).toBe("none");
  for (const [reason, refusal] of [
    ["olderBuild", "unversioned"],
    ["unidentified", "unidentified"],
    ["ambiguous", "ambiguous"],
    ["unverified", "unverified"],
  ] as const) {
    expect(refusalOf({ kind: "unresolved", reason }), reason).toBe(refusal);
    const words = unresolvedWordsOf(reason);
    expect(words, reason).toStartWith("State unknown: ");
    expect(words, reason).toContain("could not be verified");
    expect(words, reason).not.toMatch(AN_END);
  }
});

test("only an empty folder or one whose commands are all verified gone may be swept", () => {
  for (const { label, commands, may } of [
    { label: "every command verified gone", commands: [GONE, GONE], may: true },
    { label: "no command at all", commands: [], may: true },
    { label: "one command still running", commands: [GONE, RESTORED], may: false },
    { label: "one command not verified", commands: [GONE, unknown("unverified")], may: false },
    {
      label: "one launch that never said which process it is",
      commands: [unknown("unidentified")],
      may: false,
    },
    { label: "one record of an older build", commands: [unknown("olderBuild")], may: false },
  ] as const) {
    expect(maySweep(commands), label).toBe(may);
  }
});
