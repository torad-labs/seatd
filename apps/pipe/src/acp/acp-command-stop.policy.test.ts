import { expect, test } from "bun:test";
import type { ProcessFact, Read } from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";
import {
  confirmedExitOf,
  groupMembersOf,
  processRowsOf,
  type RecordScope,
  type WitnessedGroup,
  type WitnessedLaunch,
  wholeTableOf,
  witnessedGroupOf,
} from "./acp-command-stop.policy.ts";
import type { ArrivalForm } from "./acp-launch-identity.policy.ts";

/*
 * What a stop may conclude about a witnessed launch's process group, row by row: every reading of the recorded pid
 * and what it allows. Only `live` is ever signalled, and nothing here ever says a command has ended: that is the
 * process table's to say (`groupMembersOf`).
 */

const PID = 4242;
const OTHER_GROUP = 77;
const TICKS = "48211937";
const CTIME = "Sat Nov 21 16:22:33 2026";

function startOf(text: string): ProcessStart {
  const start = parseProcessStart(text);
  if (start === undefined) {
    throw new Error(`${text} is not a process start`);
  }
  return start;
}

function factOf(start: string, group: number): Read<ProcessFact> {
  return {
    kind: "known",
    value: {
      pid: PID,
      start: startOf(start),
      parent: 1,
      terminal: 0,
      group,
      foregroundGroup: 0,
      run: "sleeping",
      cpuTicks: 0,
      command: "sh",
    },
  };
}

const ABSENT: Read<never> = { kind: "absent" };
const REFUSED: Read<never> = { kind: "unreadable", reason: "the host did not answer" };
const LIVE: WitnessedGroup = { kind: "live", pgid: PID };
const NO_ONE_LIFE = "its start was not recorded in the form that names one life of a pid on this host";
const OWN: WitnessedLaunch = { pid: PID, start: TICKS, form: "ticks" };
const TO_THE_SECOND: WitnessedLaunch = { pid: PID, start: CTIME, form: "ctime" };

const NOT_THIS_HOST = "the boot or the pid space its launch was recorded in is not known to be this host's";

const ROWS: readonly {
  readonly label: string;
  readonly launch: WitnessedLaunch;
  readonly fact: Read<ProcessFact>;
  readonly ownForm: ArrivalForm | undefined;
  /** How this host stands to the one the launch was recorded on; the same host unless said. */
  readonly scope?: RecordScope;
  readonly expected: WitnessedGroup;
}[] = [
  {
    label: "the witnessed shell, in the life the record names, leading its own group",
    launch: OWN,
    fact: factOf(TICKS, PID),
    ownForm: "ticks",
    expected: LIVE,
  },
  {
    label: "another life of the recorded pid: whose that group is, the table must say",
    launch: OWN,
    fact: factOf("48211938", PID),
    ownForm: "ticks",
    expected: { kind: "leaderless", pgid: PID, why: "replaced" },
  },
  {
    label: "the witnessed shell in a group it does not lead: no group of its own to signal",
    launch: OWN,
    fact: factOf(TICKS, OTHER_GROUP),
    ownForm: "ticks",
    expected: { kind: "unverified", reason: "the witnessed shell does not lead a process group of its own" },
  },
  {
    label: "no live process of the recorded pid: its group is a number alone",
    launch: OWN,
    fact: ABSENT,
    ownForm: "ticks",
    expected: { kind: "leaderless", pgid: PID, why: "absent" },
  },
  {
    label: "a pid the host will not read",
    launch: OWN,
    fact: REFUSED,
    ownForm: "ticks",
    expected: { kind: "unverified", reason: "the host did not answer" },
  },
  {
    label:
      "a start recorded to the second, with a process of that pid running: which life it is, nothing says",
    launch: TO_THE_SECOND,
    fact: factOf(TICKS, PID),
    ownForm: "ticks",
    expected: { kind: "unverified", reason: NO_ONE_LIFE },
  },
  {
    // Not `leaderless`: a record that names no one life says nothing of what its pid's absence means either.
    label: "a start recorded to the second, and no process of that pid: nothing is concluded of its group",
    launch: TO_THE_SECOND,
    fact: ABSENT,
    ownForm: "micros",
    expected: { kind: "unverified", reason: NO_ONE_LIFE },
  },
  {
    label: "a start in another host's own form, and no process of that pid",
    launch: { pid: PID, start: TICKS, form: "micros" },
    fact: ABSENT,
    ownForm: "ticks",
    expected: { kind: "unverified", reason: NO_ONE_LIFE },
  },
  {
    label: "a host with no form of its own, and no process of that pid",
    launch: OWN,
    fact: ABSENT,
    ownForm: undefined,
    expected: { kind: "unverified", reason: NO_ONE_LIFE },
  },
  {
    label:
      "the witnessed shell as recorded, on a host whose boot or pid space is not known to be the record's",
    launch: OWN,
    fact: factOf(TICKS, PID),
    ownForm: "ticks",
    scope: "unknown",
    expected: { kind: "unverified", reason: NOT_THIS_HOST },
  },
  {
    label: "the witnessed shell as recorded, on another boot of the host",
    launch: OWN,
    fact: factOf(TICKS, PID),
    ownForm: "ticks",
    scope: "rebooted",
    expected: { kind: "unverified", reason: NOT_THIS_HOST },
  },
  {
    label:
      "no process of the recorded pid, on a host whose boot or pid space is not known to be the record's",
    launch: OWN,
    fact: ABSENT,
    ownForm: "ticks",
    scope: "unknown",
    expected: { kind: "unverified", reason: NOT_THIS_HOST },
  },
  {
    label: "a start in another host's own form, though its digits are the running process's",
    launch: { pid: PID, start: TICKS, form: "micros" },
    fact: factOf(TICKS, PID),
    ownForm: "ticks",
    expected: { kind: "unverified", reason: NO_ONE_LIFE },
  },
  {
    label: "a host with no form of its own",
    launch: OWN,
    fact: factOf(TICKS, PID),
    ownForm: undefined,
    expected: { kind: "unverified", reason: NO_ONE_LIFE },
  },
];

test.each(ROWS)("a stop finds $label", ({ launch, fact, ownForm, scope, expected }) => {
  expect(witnessedGroupOf(launch, { fact, ownForm, scope: scope ?? "same" })).toEqual(expected);
});

test("a process table lists each process once", () => {
  expect(processRowsOf("    1     1 Ss\n 4242  4242 S+\n\n 4300  4242 Z\n")).toEqual([
    { pid: 1, pgid: 1, state: "Ss" },
    { pid: PID, pgid: PID, state: "S+" },
    { pid: 4300, pgid: PID, state: "Z" },
  ]);
});

test.each([
  { label: "a line that is not a row", table: "    1     1 Ss\nps: nothing\n 4300  4242 Z\n" },
  { label: "a row cut short", table: "    1     1 Ss\n 4300  42" },
  { label: "nothing at all", table: "" },
  { label: "blank lines alone", table: "\n\n" },
])("a table with $label is no table: nothing is read from part of one", ({ table }) => {
  expect(processRowsOf(table)).toBeUndefined();
});

test.each([
  { label: "a running member", table: " 4300 4242 S\n", members: "running" },
  { label: "a stopped member", table: " 4300 4242 T\n", members: "running" },
  {
    label: "only members that exited and wait to be reaped",
    table: " 4242 4242 Z\n 4300 4242 Z+\n",
    members: "exited",
  },
  {
    label: "an exited leader beside a running member",
    table: " 4242 4242 Z\n 4300 4242 R\n",
    members: "running",
  },
  // Listing none of a group is no evidence that it ended: the group may be one the table left out.
  { label: "only other groups' processes", table: " 4300 77 S\n 77 77 S\n", members: "unlisted" },
] as const)("a group with $label is $members", ({ table, members }) => {
  expect(groupMembersOf(processRowsOf(table) ?? [], PID)).toBe(members);
});

const SELF = 900;
const WHOLE = "    1     1 Ss\n  900   900 S\n";

test("a whole table lists the first process of the pid space, the process that asked, and each pid once", () => {
  const listing = `${WHOLE} 4242  4242 S\n`;
  expect(wholeTableOf(listing, SELF)).toEqual(processRowsOf(listing));
  expect(wholeTableOf(listing, SELF)).toBeDefined();
});

test.each([
  { label: "leaves out the process that asked for it", table: "    1     1 Ss\n 4242  4242 Z\n" },
  { label: "leaves out the first process of the pid space", table: "  900   900 S\n 4242  4242 Z\n" },
  { label: "lists a pid twice", table: `${WHOLE} 4242  4242 Z\n 4242  4242 S\n` },
  { label: "has a line that is not a row", table: `${WHOLE}ps: nothing\n` },
])("a listing that $label is no whole table", ({ table }) => {
  expect(wholeTableOf(table, SELF)).toBeUndefined();
});

const EXITED_ONCE = processRowsOf(" 4242 4242 Z\n 4300 4242 Z\n") ?? [];

test.each([
  { label: "the same exited members", second: " 4242 4242 Z\n 4300 4242 Z\n", says: "exited" },
  { label: "fewer of them, the rest reaped", second: " 4242 4242 Z\n 77 77 S\n", says: "exited" },
  {
    label: "a member that runs, which the first missed",
    second: " 4242 4242 Z\n 4301 4242 S\n",
    says: "running",
  },
  { label: "a member the first listed as exited, running", second: " 4242 4242 S\n", says: "running" },
  {
    label: "an exited member the first did not list",
    second: " 4242 4242 Z\n 4301 4242 Z\n",
    says: "unsettled",
  },
  { label: "none of the group", second: " 77 77 S\n", says: "unlisted" },
] as const)("a second listing with $label says the exit is $says", ({ second, says }) => {
  expect(confirmedExitOf({ first: EXITED_ONCE, second: processRowsOf(second), pgid: PID })).toBe(says);
});

test("a second listing that could not be read leaves the exit unsettled", () => {
  expect(confirmedExitOf({ first: EXITED_ONCE, second: undefined, pgid: PID })).toBe("unsettled");
});
