import { expect, test } from "bun:test";
import { HERE, owner, PID, START } from "./_acp-carried-fixtures.ts";
import {
  type CarriedClass,
  carriedClassOf,
  isLetGo,
  maySweep,
  type OriginScope,
  originScopeOf,
  refusalOf,
  unresolvedWordsOf,
} from "./acp-carried-launches.policy.ts";
import type { WitnessedGroup } from "./acp-command-stop.policy.ts";
import type { LaunchIdentity } from "./acp-launch-identity.policy.ts";

/*
 * What became of a command that outlived its connection, row by row: every reading of its launch record and of the
 * process it names, and when its folder may be removed. A wrong row here signals a process that only shares a pid,
 * or tells a person a running command has ended.
 */

/** Words that would tell a person the command is over. */
const AN_END = /no longer running|stopped|completed|failed/u;

test.each([
  { origin: HERE, host: HERE, scope: "same" },
  { origin: { ...HERE, bootId: "boot-0" }, host: HERE, scope: "rebooted" },
  { origin: { ...HERE, pidDomain: "pid:[2]" }, host: HERE, scope: "unknown" },
  { origin: { ...HERE, bootId: undefined }, host: HERE, scope: "unknown" },
  { origin: HERE, host: { ...HERE, bootId: undefined }, scope: "unknown" },
  // Two unknowns that are equal are not a match.
  {
    origin: { pidDomain: undefined, bootId: undefined },
    host: { pidDomain: undefined, bootId: undefined },
    scope: "unknown",
  },
  { origin: { ...HERE, bootId: undefined }, host: { ...HERE, bootId: undefined }, scope: "unknown" },
] as const)("launches recorded at $origin are $scope to a translator at $host", (given) => {
  expect(originScopeOf(given.origin, given.host)).toBe(given.scope);
});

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
    label: "the machine rebooted and an older build recorded it",
    scope: "rebooted",
    launch: { kind: "unversioned" },
    group: undefined,
    isGroupEmpty: undefined,
    found: GONE,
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
  { state: "dead", isReleased: false, rows: [GONE, GONE], may: true },
  { state: "dead", isReleased: false, rows: [], may: true },
  { state: "alive", isReleased: true, rows: [GONE], may: true },
  { state: "dead", isReleased: true, rows: [GONE, RESTORED], may: false },
  { state: "dead", isReleased: true, rows: [GONE, unknown("unverified")], may: false },
  { state: "dead", isReleased: true, rows: [unknown("olderBuild")], may: false },
  { state: "alive", isReleased: false, rows: [GONE], may: false },
  { state: "unknown", isReleased: false, rows: [GONE], may: false },
  { state: "unknown", isReleased: true, rows: [GONE], may: false },
  { state: "mine", isReleased: true, rows: [GONE], may: false },
] as const)(
  "a folder whose holder is $state (released: $isReleased) with rows $rows may be swept: $may",
  (given) => {
    const folder = owner({ isReleased: given.isReleased });
    expect(maySweep(folder, given.state, given.rows)).toBe(given.may);
    expect(isLetGo(folder, given.state) || !given.may).toBe(true);
  },
);
