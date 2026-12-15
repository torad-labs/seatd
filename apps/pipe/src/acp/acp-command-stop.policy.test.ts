import { expect, test } from "bun:test";
import type { ProcessFact, Read } from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";
import {
  groupMembersOf,
  processRowsOf,
  type WitnessedGroup,
  type WitnessedLaunch,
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

const ROWS: readonly {
  readonly label: string;
  readonly launch: WitnessedLaunch;
  readonly fact: Read<ProcessFact>;
  readonly ownForm: ArrivalForm | undefined;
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
    label: "a start recorded to the second, and no process of that pid: its group is a number alone",
    launch: TO_THE_SECOND,
    fact: ABSENT,
    ownForm: "micros",
    expected: { kind: "leaderless", pgid: PID, why: "absent" },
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

test.each(ROWS)("a stop finds $label", ({ launch, fact, ownForm, expected }) => {
  expect(witnessedGroupOf(launch, { fact, ownForm })).toEqual(expected);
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
