import { expect, test } from "bun:test";
import { type GroupReads, type GroupState, groupStateFrom } from "./acp-command-group.adapter.ts";
import { type ProcessRow, wholeTableOf } from "./acp-command-stop.policy.ts";

/*
 * What is said of a process group from what the system answers about it, row by row. A command is called gone only on
 * the system's own evidence; everything short of that is no answer.
 */

const GROUP = 4242;
const SELF = 900;

/** The system's answers in the order it is asked: whether it knows the group, each time, and its table. */
function reads(known: readonly boolean[], table: string | undefined): GroupReads {
  let rows: readonly ProcessRow[] | undefined;
  if (table !== undefined) {
    rows = wholeTableOf(table, SELF);
  }
  let asked = 0;
  return {
    isKnown: (): boolean => {
      asked += 1;
      return known[Math.min(asked, known.length) - 1] === true;
    },
    table: () => Promise.resolve(rows),
  };
}

const KNOWN = [true];
const UNKNOWN = [false];

const OWN_ROW = "  900   900 S\n";

const ROWS: readonly {
  readonly label: string;
  readonly known: readonly boolean[];
  readonly table: string | undefined;
  readonly state: GroupState;
}[] = [
  { label: "the system knows no group of the number", known: UNKNOWN, table: undefined, state: "gone" },
  {
    label: "a member still runs",
    known: KNOWN,
    table: `${OWN_ROW} 4300  4242 S\n`,
    state: "live",
  },
  {
    label: "every member listed has exited and waits to be reaped",
    known: KNOWN,
    table: `${OWN_ROW} 4242  4242 Z\n 4300  4242 Z+\n`,
    state: "gone",
  },
  {
    label: "an exited leader stands beside a member that runs",
    known: KNOWN,
    table: `${OWN_ROW} 4242  4242 Z\n 4300  4242 R\n`,
    state: "live",
  },
  { label: "the table could not be read", known: KNOWN, table: undefined, state: "unreadable" },
  {
    label: "the system knows the group and the table lists none of it",
    known: KNOWN,
    table: `${OWN_ROW}   77    77 S\n`,
    state: "unreadable",
  },
  {
    label: "the group's last process was reaped between the two reads, as the system then says",
    known: [true, false],
    table: `${OWN_ROW}   77    77 S\n`,
    state: "gone",
  },
  {
    label: "the table was cut short before the process that asked for it",
    known: KNOWN,
    table: " 4242  4242 Z\n",
    state: "unreadable",
  },
  {
    label: "a line of the table is not a row",
    known: KNOWN,
    table: `${OWN_ROW} 4242  4242 Z\nps: could not read\n`,
    state: "unreadable",
  },
  { label: "the table is empty", known: KNOWN, table: "", state: "unreadable" },
];

test.each(ROWS)("when $label, the group is $state", async ({ known, table, state }) => {
  expect(await groupStateFrom(GROUP, reads(known, table))).toBe(state);
});
