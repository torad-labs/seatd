import { expect, test } from "bun:test";
import type { ProcessFact, Read } from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";
import {
  groupPresenceOf,
  type RecordScope,
  type WitnessedGroup,
  type WitnessedLaunch,
  witnessedGroupOf,
} from "./acp-command-stop.policy.ts";
import type { ArrivalForm } from "./acp-launch-identity.policy.ts";

/*
 * What a stop may conclude about a witnessed launch's process group, row by row: every reading of the recorded pid
 * and what it allows. Only `live` is ever signalled, and no reading of the pid ever says a command has ended: that
 * is the system's to say of the group, in one answer alone (`groupPresenceOf`).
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

test.each([
  { label: "took the signal", refusal: undefined, says: "known" },
  // A group it would not let be signalled is still a group it has: macOS answers so for one all of whose processes
  // have exited and wait to be reaped.
  { label: "would not let the group be signalled (EPERM)", refusal: "EPERM", says: "known" },
  { label: "has no group of the number (ESRCH)", refusal: "ESRCH", says: "gone" },
] as const)("a system that $label says the group is $says", ({ refusal, says }) => {
  expect(groupPresenceOf(refusal)).toBe(says);
});

test.each(["EINVAL", "ERR_INVALID_ARG_TYPE", "ENOENT", ""])(
  "a refusal that says nothing of the group (%s) is no answer: the group is called neither known nor gone",
  (refusal) => {
    expect(groupPresenceOf(refusal)).toBeUndefined();
  },
);
