import { stripChildCredentials } from "../child-credentials.policy.ts";
import { commandGroupOf, descendantsOf, mayRunCommand, processRowsOf } from "./acp-command-stop.policy.ts";
import { errorCode } from "./acp-error.policy.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";

const PROC_READ_IGNORED = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM", "ENOTDIR"]);

/*
 * Stops a command `agy` runs, for a Desktop `stop_task` (`acp-command-stop.policy.ts`): reads the process table once,
 * the exact argv of each of this process's descendants that may be a shell running a command, and signals the one
 * command's own process group with SIGTERM.
 */

async function argvOf(pid: number): Promise<readonly string[] | undefined> {
  try {
    const raw = await Bun.file(`/proc/${pid}/cmdline`).text();
    const parts = raw.split("\0");
    if (parts.at(-1) === "") {
      parts.pop();
    }
    return parts;
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && PROC_READ_IGNORED.has(code)) {
      return undefined;
    }
    throw error;
  }
}

/** Whether the command was found among `rootPid`'s descendants, alone, and its process group signalled. */
async function stopCommandUnder(rootPid: number, command: string): Promise<CommandStop> {
  const listing = Bun.spawn(["ps", "-A", "-ww", "-o", "pid=,ppid=,pgid=,args="], {
    env: stripChildCredentials(Bun.env),
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(listing.stdout).text();
  await listing.exited;
  const rows = processRowsOf(text);
  const descendants = descendantsOf(rows, rootPid);
  const withArgv = await Promise.all(
    rows.map(async (row) => {
      if (!(descendants.has(row.pid) && mayRunCommand(row.args))) {
        return row;
      }
      return { ...row, argv: await argvOf(row.pid) };
    }),
  );
  const group = commandGroupOf(withArgv, rootPid, command);
  if (group.kind !== "one") {
    return group.kind;
  }
  try {
    process.kill(-group.pgid, "SIGTERM");
    return "stopped";
  } catch (error: unknown) {
    if (errorCode(error) === "ESRCH") {
      return "none";
    }
    throw error;
  }
}

export { stopCommandUnder };
