import { expect, test } from "bun:test";
import type { ProcessFact, ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import {
  type ProcessStart,
  parseProcessStart,
  type StartForm,
  startAsItself,
} from "@seatd/host/process-start";
import {
  hasLiveMember,
  type LeaderReads,
  processRowsOf,
  type WitnessedGroup,
  witnessedGroupOf,
} from "./acp-command-stop.policy.ts";

/*
 * What a stop may conclude about a witnessed launch's process group, row by row: every reading of the recorded pid
 * and what it allows. Only `live` is ever signalled.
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

function identityOf(start: string): Read<ProcessIdentity> {
  return { kind: "known", value: { pid: PID, start: startOf(start), parent: 1, terminal: 0 } };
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
const LEADERLESS: WitnessedGroup = { kind: "leaderless", pgid: PID };

/** A host whose starts are also written as a UTC ctime second, as macOS's are for what `ps` prints. */
function startAsCtime(start: ProcessStart, form: StartForm): string | undefined {
  if (form === "start") {
    return start;
  }
  return CTIME;
}

const ROWS: readonly {
  readonly label: string;
  readonly recorded: string;
  readonly reads: LeaderReads;
  readonly expected: WitnessedGroup;
}[] = [
  {
    label: "the witnessed shell, in the life the record names, leading its own group",
    recorded: TICKS,
    reads: { identity: identityOf(TICKS), fact: factOf(TICKS, PID) },
    expected: LIVE,
  },
  {
    label: "another life of the recorded pid: the launch's group had emptied before the number went on",
    recorded: TICKS,
    reads: { identity: identityOf("48211938"), fact: factOf("48211938", PID) },
    expected: { kind: "gone" },
  },
  {
    label: "the witnessed shell in a group it does not lead: no group of its own to signal",
    recorded: TICKS,
    reads: { identity: identityOf(TICKS), fact: factOf(TICKS, OTHER_GROUP) },
    expected: { kind: "unverified", reason: "the witnessed shell does not lead a process group of its own" },
  },
  {
    label: "no live process of the recorded pid: its group is a number alone",
    recorded: TICKS,
    reads: { identity: ABSENT, fact: ABSENT },
    expected: LEADERLESS,
  },
  {
    label: "the witnessed shell exiting between its two reads",
    recorded: TICKS,
    reads: { identity: identityOf(TICKS), fact: ABSENT },
    expected: LEADERLESS,
  },
  {
    label: "a pid the host will not identify",
    recorded: TICKS,
    reads: { identity: REFUSED, fact: REFUSED },
    expected: { kind: "unverified", reason: "the host did not answer" },
  },
  {
    label: "the witnessed shell, whose group the host will not say",
    recorded: TICKS,
    reads: { identity: identityOf(TICKS), fact: REFUSED },
    expected: { kind: "unverified", reason: "the host did not answer" },
  },
];

test.each(ROWS)("a stop finds $label", ({ recorded, reads, expected }) => {
  expect(witnessedGroupOf({ pid: PID, start: recorded }, reads, startAsItself)).toEqual(expected);
});

test("a start recorded as its UTC second names the same life on a host that writes its starts so", () => {
  const reads = { identity: identityOf(TICKS), fact: factOf(TICKS, PID) };
  expect(witnessedGroupOf({ pid: PID, start: CTIME }, reads, startAsCtime)).toEqual(LIVE);
  expect(witnessedGroupOf({ pid: PID, start: "Sat Nov 21 16:22:34 2026" }, reads, startAsCtime)).toEqual({
    kind: "gone",
  });
});

test("a start recorded in a form the host does not write tells no life from another, so nothing is concluded", () => {
  // A shim with no readable /proc records what `ps` prints, on a host that writes its starts only as themselves.
  const reads = { identity: identityOf(TICKS), fact: factOf(TICKS, PID) };
  expect(witnessedGroupOf({ pid: PID, start: CTIME }, reads, startAsItself)).toEqual({
    kind: "unverified",
    reason: "this host does not write a start in the form the launch's was recorded in",
  });
});

test("a process table lists each process once, and a line that is not one is left out", () => {
  expect(processRowsOf("    1     1 Ss\n 4242  4242 S+\n\nps: nothing\n 4300  4242 Z\n")).toEqual([
    { pid: 1, pgid: 1, state: "Ss" },
    { pid: PID, pgid: PID, state: "S+" },
    { pid: 4300, pgid: PID, state: "Z" },
  ]);
});

test.each([
  { label: "a running member", table: " 4300 4242 S\n", isLive: true },
  { label: "a stopped member", table: " 4300 4242 T\n", isLive: true },
  {
    label: "only members that exited and wait to be reaped",
    table: " 4242 4242 Z\n 4300 4242 Z+\n",
    isLive: false,
  },
  { label: "an exited leader beside a running member", table: " 4242 4242 Z\n 4300 4242 R\n", isLive: true },
  { label: "only other groups' processes", table: " 4300 77 S\n 77 77 S\n", isLive: false },
  { label: "no process at all", table: "", isLive: false },
])("a group with $label runs: $isLive", ({ table, isLive }) => {
  expect(hasLiveMember(processRowsOf(table), PID)).toBe(isLive);
});
