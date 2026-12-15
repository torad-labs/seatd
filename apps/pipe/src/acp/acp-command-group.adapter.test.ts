import { expect, test } from "bun:test";
import { type GroupReads, type GroupState, groupStateFrom } from "./acp-command-group.adapter.ts";
import { type ProcessRow, wholeTableOf } from "./acp-command-stop.policy.ts";

/*
 * What is said of a process group from what the system answers about it, row by row. A command is called gone only on
 * the system's own evidence; everything short of that is no answer. One listing in which every member has exited is
 * not that evidence until a second, read after it, bears it out. The system's answers are the edge here.
 */

const GROUP = 4242;
const SELF = 900;

/**
 * The system's answers in the order it is asked: whether it knows the group, each time; its table; and the table it
 * gives when asked again, the same one unless another is said.
 */
function reads(
  known: readonly boolean[],
  tables: { readonly first: string | undefined; readonly again?: string | undefined },
): GroupReads {
  const rowsOf = (table: string | undefined): readonly ProcessRow[] | undefined => {
    if (table === undefined) {
      return undefined;
    }
    return wholeTableOf(table, SELF);
  };
  let again = tables.first;
  if ("again" in tables) {
    ({ again } = tables);
  }
  let asked = 0;
  return {
    isKnown: (): boolean => {
      asked += 1;
      return known[Math.min(asked, known.length) - 1] === true;
    },
    table: () => Promise.resolve(rowsOf(tables.first)),
    tableAgain: () => Promise.resolve(rowsOf(again)),
  };
}

const KNOWN = [true];
const UNKNOWN = [false];

/** The rows every whole table has: the first process of the pid space, and the process that asked. */
const OWN_ROWS = "    1     1 Ss\n  900   900 S\n";
const EXITED_LEADER = " 4242  4242 Z\n";
const ALL_EXITED = `${OWN_ROWS}${EXITED_LEADER} 4300  4242 Z+\n`;

const ROWS: readonly {
  readonly label: string;
  readonly known: readonly boolean[];
  readonly table: string | undefined;
  /** The table as it reads when asked again; the same when none is said. */
  readonly again?: string | undefined;
  readonly state: GroupState;
}[] = [
  { label: "the system knows no group of the number", known: UNKNOWN, table: undefined, state: "gone" },
  {
    label: "a member still runs",
    known: KNOWN,
    table: `${OWN_ROWS} 4300  4242 S\n`,
    state: "live",
  },
  {
    label: "every member listed has exited and waits to be reaped, in two listings alike",
    known: KNOWN,
    table: ALL_EXITED,
    state: "gone",
  },
  {
    label: "every member listed has exited, and one of them was reaped before the second listing",
    known: KNOWN,
    table: ALL_EXITED,
    again: `${OWN_ROWS}${EXITED_LEADER}`,
    state: "gone",
  },
  {
    label: "an exited leader stands beside a member that runs",
    known: KNOWN,
    table: `${OWN_ROWS}${EXITED_LEADER} 4300  4242 R\n`,
    state: "live",
  },
  {
    label:
      "the listing was cut after the asker and the exited leader, short of a member the next one shows running",
    known: KNOWN,
    table: `${OWN_ROWS}${EXITED_LEADER}`,
    again: `${OWN_ROWS}${EXITED_LEADER} 4300  4242 S\n`,
    state: "live",
  },
  {
    label: "the next listing has an exited member the first did not list",
    known: KNOWN,
    table: `${OWN_ROWS}${EXITED_LEADER}`,
    again: `${OWN_ROWS}${EXITED_LEADER} 4300  4242 Z\n`,
    state: "unreadable",
  },
  {
    label: "every member listed has exited and the table could not be read again",
    known: KNOWN,
    table: ALL_EXITED,
    again: undefined,
    state: "unreadable",
  },
  {
    label: "every member listed has exited and the next listing was cut short before the asker",
    known: KNOWN,
    table: ALL_EXITED,
    again: `    1     1 Ss\n${EXITED_LEADER}`,
    state: "unreadable",
  },
  {
    label: "the exited members were reaped before the second listing, as the system then says",
    known: [true, false],
    table: ALL_EXITED,
    again: OWN_ROWS,
    state: "gone",
  },
  {
    label: "the exited members are in no second listing, though the system still knows the group",
    known: KNOWN,
    table: ALL_EXITED,
    again: OWN_ROWS,
    state: "unreadable",
  },
  { label: "the table could not be read", known: KNOWN, table: undefined, state: "unreadable" },
  {
    label: "the system knows the group and the table lists none of it",
    known: KNOWN,
    table: `${OWN_ROWS}   77    77 S\n`,
    state: "unreadable",
  },
  {
    label: "the group's last process was reaped between the two reads, as the system then says",
    known: [true, false],
    table: `${OWN_ROWS}   77    77 S\n`,
    state: "gone",
  },
  {
    label: "the table was cut short before the process that asked for it",
    known: KNOWN,
    table: `    1     1 Ss\n${EXITED_LEADER}`,
    state: "unreadable",
  },
  {
    label: "the table lists a pid twice, exited in one row and running in the other",
    known: KNOWN,
    table: `${OWN_ROWS}${EXITED_LEADER} 4242  4242 S\n`,
    state: "unreadable",
  },
  {
    label: "the table lists an exited member twice",
    known: KNOWN,
    table: `${OWN_ROWS}${EXITED_LEADER}${EXITED_LEADER}`,
    state: "unreadable",
  },
  {
    label: "the table shows nothing of the first process of the pid space, so not all the system has",
    known: KNOWN,
    table: `  900   900 S\n${EXITED_LEADER}`,
    state: "unreadable",
  },
  {
    label: "a line of the table is not a row",
    known: KNOWN,
    table: `${OWN_ROWS}${EXITED_LEADER}ps: could not read\n`,
    state: "unreadable",
  },
  { label: "the table is empty", known: KNOWN, table: "", state: "unreadable" },
];

test.each(ROWS)("when $label, the group is $state", async (row) => {
  let tables: Parameters<typeof reads>[1] = { first: row.table };
  if ("again" in row) {
    tables = { first: row.table, again: row.again };
  }
  expect(await groupStateFrom(GROUP, reads(row.known, tables))).toBe(row.state);
});
