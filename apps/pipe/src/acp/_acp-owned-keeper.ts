/*
 * The keeper of what a test process leaves behind. `bun test` ends its process without an exit event (no `exit`,
 * `beforeExit` or `unload` fires, and a test that timed out in the last file never reaches a file's end), so what a
 * test registered for its process's life, and did not end, would stay: a child that still runs, a group, a folder.
 * `_acp-owned-processes.ts` starts this program once, beside the process, and tells it what is held in one line of
 * JSON each time that changes. The pipe it reads closes when the process ends, however it ends, and the keeper then
 * ends what the last line held: a child or group is killed (a group only while a member still runs the command the
 * test named, so a number the system has since given to a stranger is never signalled), and a folder is removed.
 */

interface Held {
  readonly kind: "child" | "group" | "folder";
  /** A process id, a group id, or a folder's path. */
  readonly target: string;
  /** For a group: what a member's command line must name. */
  readonly mark?: string;
}

const SPACES = /\s+/u;

function parsed(line: string): readonly Held[] {
  try {
    const value: unknown = JSON.parse(line);
    if (Array.isArray(value)) {
      return value;
    }
  } catch (error: unknown) {
    reportError(error);
  }
  return [];
}

/** Whether a live member of group `pgid` runs a command line naming `mark`. */
function isOwnGroup(pgid: string, mark: string): boolean {
  const listed = Bun.spawnSync(["ps", "-A", "-o", "pgid=,args="], { stdout: "pipe", stderr: "ignore" });
  return listed.stdout
    .toString()
    .split("\n")
    .some((row) => row.trim().split(SPACES)[0] === pgid && row.includes(mark));
}

function ended(held: Held): void {
  if (held.kind === "folder") {
    Bun.spawnSync(["rm", "-rf", "--", held.target]);
  } else if (held.kind === "child") {
    Bun.spawnSync(["kill", "-KILL", "--", held.target]);
  } else if (isOwnGroup(held.target, held.mark ?? "")) {
    Bun.spawnSync(["kill", "-KILL", "--", `-${held.target}`]);
  }
}

let holding: readonly Held[] = [];
let unread = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  unread += decoder.decode(chunk, { stream: true });
  const lines = unread.split("\n");
  unread = lines.pop() ?? "";
  const last = lines.at(-1);
  if (last !== undefined) {
    holding = parsed(last);
  }
}
// The pipe closed: the process it served is gone.
for (const held of holding.toReversed()) {
  ended(held);
}
