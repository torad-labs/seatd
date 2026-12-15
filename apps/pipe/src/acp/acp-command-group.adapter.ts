import { stripChildCredentials } from "../child-credentials.policy.ts";
import { confirmedExitOf, groupMembersOf, type ProcessRow, wholeTableOf } from "./acp-command-stop.policy.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * Whether any process of a process group still runs, for the command stop and its watch
 * (`acp-command-stop.adapter.ts`). The group is named by its number alone: these reads say what runs under that
 * number now, never whose it is. That is verified, before anything is signalled, by the caller.
 *
 * `gone` is said only on evidence: the system knows no group of the number, or the process table lists the group's
 * members and every one has exited, in two listings read one after the other that agree. One listing alone can miss
 * a member that runs. A table that could not be read, is not whole, is not borne out by the second, or lists nothing
 * for a group the system knows is `unreadable`, which is no answer.
 */

const PS_COLUMNS = "pid=,pgid=,stat=";
/** The most a process table is read as: a longer listing is not parsed. */
const LISTING_BYTES = 8_388_608;

type GroupState = "live" | "gone" | "unreadable";

/** What the system is asked about a group: whether it knows one of that number, and its whole process table. */
interface GroupReads {
  isKnown(pgid: number): boolean;
  table(): Promise<readonly ProcessRow[] | undefined>;
  /** The table read again, begun only after `table` had answered. */
  tableAgain(): Promise<readonly ProcessRow[] | undefined>;
}

/**
 * Every user's processes with their groups and states, or nothing when `ps` could not say: it failed, wrote more
 * than a table can be, or wrote what is not a whole table (`wholeTableOf`).
 */
async function processTable(): Promise<readonly ProcessRow[] | undefined> {
  try {
    const listing = Bun.spawn(["ps", "-A", "-o", PS_COLUMNS], {
      env: stripChildCredentials(Bun.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const bytes = await new Response(listing.stdout).arrayBuffer();
    if ((await listing.exited) !== 0 || bytes.byteLength > LISTING_BYTES) {
      return undefined;
    }
    return wholeTableOf(new TextDecoder().decode(bytes), process.pid);
  } catch (error: unknown) {
    if (error instanceof Error) {
      return undefined;
    }
    throw error;
  }
}

/** Whether the system knows a process group of this number at all; one it knows may hold only exited processes. */
function isGroupKnown(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH") {
      return false;
    }
    if (code === "EPERM") {
      return true;
    }
    throw error;
  }
}

const HOST_READS: GroupReads = { isKnown: isGroupKnown, table: processTable, tableAgain: processTable };

/** Whether any process of the group still runs: none when the system knows no such group, else as the table says. */
async function groupStateFrom(pgid: number, reads: GroupReads): Promise<GroupState> {
  if (!reads.isKnown(pgid)) {
    return "gone";
  }
  const rows = await reads.table();
  if (rows === undefined) {
    return "unreadable";
  }
  let members = groupMembersOf(rows, pgid);
  if (members === "exited") {
    // Every member it lists has exited. It may have been cut short of one that runs, or read while the group
    // forked, so it is believed only when a listing read after it says the same.
    const settled = confirmedExitOf({ first: rows, second: await reads.tableAgain(), pgid });
    if (settled === "exited") {
      return "gone";
    }
    if (settled === "unsettled") {
      return "unreadable";
    }
    members = settled;
  }
  if (members === "running") {
    return "live";
  }
  // The system knew the group a moment ago and the table lists none of it. Its last process may have been reaped
  // between the two reads, which the system itself then says; else one of the two reads is not the whole.
  if (!reads.isKnown(pgid)) {
    return "gone";
  }
  return "unreadable";
}

function groupStateOf(pgid: number): Promise<GroupState> {
  return groupStateFrom(pgid, HOST_READS);
}

/**
 * The system's reads with its process table read once and answered again to every later asker, for one pass over
 * many groups; and so its second table, read once after the first. A table read before a group was asked about still
 * says truly that a group in it had no running process, since a process that ended stays ended; one it does not list
 * is asked of the system again, as always.
 */
function groupReadsOfOnePass(): GroupReads {
  let table: Promise<readonly ProcessRow[] | undefined> | undefined;
  let again: Promise<readonly ProcessRow[] | undefined> | undefined;
  const first = (): Promise<readonly ProcessRow[] | undefined> => {
    table ??= processTable();
    return table;
  };
  return {
    isKnown: isGroupKnown,
    table: first,
    tableAgain: (): Promise<readonly ProcessRow[] | undefined> => {
      again ??= first().then(processTable);
      return again;
    },
  };
}

export type { GroupReads, GroupState };
export { groupReadsOfOnePass, groupStateFrom, groupStateOf };
