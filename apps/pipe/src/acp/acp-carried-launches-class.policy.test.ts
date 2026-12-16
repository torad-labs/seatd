import { expect, test } from "bun:test";
import { PID, START } from "./_acp-carried-fixtures.ts";
import {
  type CarriedClass,
  carriedClassOf,
  maySweep,
  type OriginScope,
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

interface ClassRow {
  readonly label: string;
  readonly scope: OriginScope;
  readonly launch: LaunchIdentity | undefined;
  readonly group: WitnessedGroup | undefined;
  readonly isGroupEmpty: boolean | undefined;
  readonly found: CarriedClass;
}

const CLASSES: readonly ClassRow[] = [
  {
    label: "its shell leads its group",
    scope: "same",
    launch: ONE,
    group: LIVE,
    isGroupEmpty: undefined,
    found: RESTORED,
  },
  {
    label: "its shell exited and its group is empty",
    scope: "same",
    launch: ONE,
    group: LEADERLESS,
    isGroupEmpty: true,
    found: GONE,
  },
  {
    label: "its shell exited and something of its group runs",
    scope: "same",
    launch: ONE,
    group: LEADERLESS,
    isGroupEmpty: false,
    found: unknown("unverified"),
  },
  {
    label: "its shell exited and its group was not read",
    scope: "same",
    launch: ONE,
    group: LEADERLESS,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
  {
    label: "another life has its pid and its group is empty",
    scope: "same",
    launch: ONE,
    group: ANOTHER_LIFE,
    isGroupEmpty: true,
    found: GONE,
  },
  // A pid that names another process proves nothing of what the recorded shell left behind.
  {
    label: "another life has its pid and a group of that number runs",
    scope: "same",
    launch: ONE,
    group: ANOTHER_LIFE,
    isGroupEmpty: false,
    found: unknown("unverified"),
  },
  {
    label: "another life has its pid and its group was not read",
    scope: "same",
    launch: ONE,
    group: ANOTHER_LIFE,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
  {
    label: "its process could not be read",
    scope: "same",
    launch: ONE,
    group: UNVERIFIED,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
  {
    label: "no process was read at all",
    scope: "same",
    launch: ONE,
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
  {
    label: "its launch was not recorded",
    scope: "same",
    launch: undefined,
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unidentified"),
  },
  {
    label: "its launch names no one shell",
    scope: "same",
    launch: { kind: "unidentified" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unidentified"),
  },
  {
    label: "two launches claim it",
    scope: "same",
    launch: { kind: "ambiguous" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("ambiguous"),
  },
  // Never "no longer running": an older build's record says nothing of which process it is.
  {
    label: "an older build recorded it",
    scope: "same",
    launch: { kind: "unversioned" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("olderBuild"),
  },
  // Where its pid and start cannot be compared with this host's, a process that matches them proves nothing.
  {
    label: "it was recorded somewhere unknown and a process matches it",
    scope: "unknown",
    launch: ONE,
    group: LIVE,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
  {
    label: "it was recorded somewhere unknown and no process matches it",
    scope: "unknown",
    launch: ONE,
    group: LEADERLESS,
    isGroupEmpty: true,
    found: unknown("unverified"),
  },
  // No process outlives its machine's boot, whatever shares its pid and start now.
  {
    label: "the machine rebooted and a process matches it",
    scope: "rebooted",
    launch: ONE,
    group: LIVE,
    isGroupEmpty: undefined,
    found: GONE,
  },
  {
    label: "the machine rebooted and no process was read",
    scope: "rebooted",
    launch: ONE,
    group: undefined,
    isGroupEmpty: undefined,
    found: GONE,
  },
  // A reboot says nothing of a record that names no one process: what it is evidence of stays unknown.
  {
    label: "the machine rebooted and an older build recorded it",
    scope: "rebooted",
    launch: { kind: "unversioned" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("olderBuild"),
  },
  {
    label: "the machine rebooted and its launch was not recorded",
    scope: "rebooted",
    launch: undefined,
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unidentified"),
  },
  {
    label: "the machine rebooted and its launch names no one shell",
    scope: "rebooted",
    launch: { kind: "unidentified" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unidentified"),
  },
  {
    label: "the machine rebooted and two launches claim it",
    scope: "rebooted",
    launch: { kind: "ambiguous" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("ambiguous"),
  },
  // Nor of a start that is not in the form the proven machine writes: no process of this machine is known by it.
  {
    label: "the machine rebooted and its start was recorded to the second",
    scope: "rebooted",
    launch: { kind: "one", pid: PID, start: "Tue Dec 15 00:00:00 2026", form: "ctime" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
  {
    label: "the machine rebooted and its start is in the form a Mac writes",
    scope: "rebooted",
    launch: { kind: "one", pid: PID, start: START, form: "micros" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
  // Where it was recorded is asked first: an older build's record from somewhere unknown is no more than unverified.
  {
    label: "it was recorded somewhere unknown by an older build",
    scope: "unknown",
    launch: { kind: "unversioned" },
    group: undefined,
    isGroupEmpty: undefined,
    found: unknown("unverified"),
  },
];

test.each(CLASSES)("a carried command is $found.kind when $label", (row) => {
  expect(carriedClassOf(row)).toEqual(row.found);
});

test("only a command restored is ever signalled: every other finding has a refusal that signals nothing", () => {
  expect(refusalOf(GONE)).toBe("none");
  expect(refusalOf({ kind: "unresolved", reason: "olderBuild" })).toBe("unversioned");
  expect(refusalOf({ kind: "unresolved", reason: "unidentified" })).toBe("unidentified");
  expect(refusalOf({ kind: "unresolved", reason: "ambiguous" })).toBe("ambiguous");
  expect(refusalOf({ kind: "unresolved", reason: "unverified" })).toBe("unverified");
});

test.each(["olderBuild", "unidentified", "ambiguous", "unverified"] as const)(
  "a command unresolved as %s is said to be unknown, never ended",
  (reason) => {
    const words = unresolvedWordsOf(reason);
    expect(words).toStartWith("State unknown: ");
    expect(words).toContain("could not be verified");
    expect(words).not.toMatch(AN_END);
  },
);

test.each([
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
] as const)("a folder nobody holds that records $label may be swept: $may", (given) => {
  expect(maySweep(given.commands)).toBe(given.may);
});
