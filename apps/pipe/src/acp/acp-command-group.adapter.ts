import { stripChildCredentials } from "../child-credentials.policy.ts";
import { groupMembersOf, type ProcessRow, wholeTableOf } from "./acp-command-stop.policy.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * Whether any process of a process group still runs, for the command stop and its watch
 * (`acp-command-stop.adapter.ts`). The group is named by its number alone: these reads say what runs under that
 * number now, never whose it is. That is verified, before anything is signalled, by the caller.
 *
 * `gone` is said only on evidence: the system knows no group of the number, or the process table lists the group's
 * members and every one has exited. A table that could not be read, is not whole, or lists nothing for a group the
 * system knows is `unreadable`, which is no answer.
 */

const PS_COLUMNS = "pid=,pgid=,stat=";
/** The most a process table is read as: a longer listing is not parsed. */
const LISTING_BYTES = 8_388_608;

type GroupState = "live" | "gone" | "unreadable";

/** What the system is asked about a group: whether it knows one of that number, and its whole process table. */
interface GroupReads {
  isKnown(pgid: number): boolean;
  table(): Promise<readonly ProcessRow[] | undefined>;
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

const HOST_READS: GroupReads = { isKnown: isGroupKnown, table: processTable };

/** Whether any process of the group still runs: none when the system knows no such group, else as the table says. */
async function groupStateFrom(pgid: number, reads: GroupReads): Promise<GroupState> {
  if (!reads.isKnown(pgid)) {
    return "gone";
  }
  const rows = await reads.table();
  if (rows === undefined) {
    return "unreadable";
  }
  const members = groupMembersOf(rows, pgid);
  if (members === "running") {
    return "live";
  }
  if (members === "exited") {
    return "gone";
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

export type { GroupReads, GroupState };
export { groupStateFrom, groupStateOf };
