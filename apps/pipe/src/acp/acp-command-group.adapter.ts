import { stripChildCredentials } from "../child-credentials.policy.ts";
import { hasLiveMember, processRowsOf } from "./acp-command-stop.policy.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * Whether any process of a process group still runs, for the command stop and its watch
 * (`acp-command-stop.adapter.ts`). The group is named by its number alone: these reads say what runs under that
 * number now, never whose it is. That is verified, before anything is signalled, by the caller.
 */

const PS_COLUMNS = "pid=,pgid=,stat=";

type GroupState = "live" | "gone" | "unreadable";

/** Every user's processes with their groups and states, or nothing when `ps` could not say. */
async function processTable(): Promise<ReturnType<typeof processRowsOf> | undefined> {
  try {
    const listing = Bun.spawn(["ps", "-A", "-o", PS_COLUMNS], {
      env: stripChildCredentials(Bun.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await new Response(listing.stdout).text();
    if ((await listing.exited) !== 0) {
      return undefined;
    }
    return processRowsOf(text);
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

/** Whether any process of the group still runs: none when the system knows no such group, else as the table says. */
async function groupStateOf(pgid: number): Promise<GroupState> {
  if (!isGroupKnown(pgid)) {
    return "gone";
  }
  const rows = await processTable();
  if (rows === undefined) {
    return "unreadable";
  }
  if (hasLiveMember(rows, pgid)) {
    return "live";
  }
  return "gone";
}

export type { GroupState };
export { groupStateOf };
