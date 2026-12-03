/*
 * Which process group to signal for a Desktop `stop_task` of a command `agy` runs. `agy` runs each `run_command` as
 * `bash -c <CommandLine>`, its own child and the leader of its own process group (measured with agy 1.5.15, November
 * 24, 2026), so signalling that group stops the command and whatever it started, as stopping a Claude Code task does,
 * and `agy` then reports the command ended. Only a descendant of this process is ever chosen, so no other session's
 * command can be. A shell's command is compared by its exact argv (`/proc/<pid>/cmdline`), since `ps` shows a newline
 * inside an argument as `?`; where argv cannot be read, by `ps`'s line with control characters and runs of
 * whitespace made one space on both sides. Two running shells with the same command are told apart by nothing, so
 * neither is signalled. A call whose launch was witnessed (`acp-launch-witness.policy.ts`) is not matched by its
 * command at all: the process the shim recorded is the one signalled, whatever it has since become.
 */

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** How long the process has run, in seconds, when `ps` said. */
  readonly elapsedSeconds?: number | undefined;
  readonly args: string;
  /** The exact argv, when it could be read. */
  readonly argv?: readonly string[] | undefined;
}

type CommandGroup =
  | { readonly kind: "one"; readonly pgid: number }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous" };

const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh"]);
const SHELL_ARGV_LENGTH = 3;
const PS_ROW = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<pgid>\d+)\s+(?<etime>[\d:-]+)\s+(?<args>.*)$/u;
const ELAPSED = /^(?:(?:(?<days>\d+)-)?(?<hours>\d+):)?(?<minutes>\d+):(?<seconds>\d+)$/u;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86_400;
const MS_PER_SECOND = 1000;
/** What `ps`'s whole seconds and the shim's own start can differ by. */
const LAUNCH_SLACK_MS = 3000;
const LOOSE_SPACE = /[\s\p{Cc}?]+/gu;

/** `ps`'s elapsed time, `[[dd-]hh:]mm:ss`, in seconds. */
function elapsedSecondsOf(etime: string): number | undefined {
  const fields = ELAPSED.exec(etime)?.groups;
  if (fields === undefined) {
    return undefined;
  }
  return (
    Number(fields.days ?? 0) * SECONDS_PER_DAY +
    Number(fields.hours ?? 0) * SECONDS_PER_HOUR +
    Number(fields.minutes) * SECONDS_PER_MINUTE +
    Number(fields.seconds)
  );
}

/** `ps -A -ww -o pid=,ppid=,pgid=,etime=,args=` output as rows; a line that is not one is left out. */
function processRowsOf(text: string): readonly ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const fields = PS_ROW.exec(line)?.groups;
    if (fields !== undefined) {
      rows.push({
        pid: Number(fields.pid),
        ppid: Number(fields.ppid),
        pgid: Number(fields.pgid),
        elapsedSeconds: elapsedSecondsOf(fields.etime ?? ""),
        args: fields.args ?? "",
      });
    }
  }
  return rows;
}

/** The pids under `rootPid`, itself left out. */
function descendantsOf(rows: readonly ProcessRow[], rootPid: number): ReadonlySet<number> {
  const found = new Set<number>([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) {
      if (!found.has(row.pid) && found.has(row.ppid)) {
        found.add(row.pid);
        grew = true;
      }
    }
  }
  found.delete(rootPid);
  return found;
}

function shellNameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Whether `args`, a `ps` line, may be a shell running a command; the rows whose argv is worth reading. */
function mayRunCommand(args: string): boolean {
  const [program, flag] = args.split(" ");
  return SHELLS.has(shellNameOf(program ?? "")) && flag === "-c";
}

function loose(text: string): string {
  return text.replace(LOOSE_SPACE, " ").trim();
}

function runsCommand(row: ProcessRow, command: string): boolean {
  if (row.argv !== undefined) {
    const [program, flag, script] = row.argv;
    return (
      row.argv.length === SHELL_ARGV_LENGTH &&
      SHELLS.has(shellNameOf(program ?? "")) &&
      flag === "-c" &&
      script === command
    );
  }
  return mayRunCommand(row.args) && loose(row.args.slice(row.args.indexOf("-c") + 2)) === loose(command);
}

/**
 * The process group of the shell running `command` among `rootPid`'s descendants: one when exactly one shell runs it
 * and leads a group of its own (signalling the group would otherwise reach its parent), else none or ambiguous.
 */
function commandGroupOf(rows: readonly ProcessRow[], rootPid: number, command: string): CommandGroup {
  const descendants = descendantsOf(rows, rootPid);
  const shells = rows.filter((row) => descendants.has(row.pid) && runsCommand(row, command));
  const leaders = shells.filter((row) => row.pgid === row.pid);
  if (leaders.length > 1) {
    return { kind: "ambiguous" };
  }
  const [leader] = leaders;
  if (leader === undefined) {
    return { kind: "none" };
  }
  return { kind: "one", pgid: leader.pgid };
}

/**
 * The process group of a witnessed launch: the recorded pid while it is still that process, under `rootPid` and
 * leading its own group. A pid whose process began after the record was written is another process the number went
 * to, and nothing is signalled.
 */
function witnessedGroupOf(
  rows: readonly ProcessRow[],
  launch: { readonly rootPid: number; readonly pid: number; readonly atMs: number; readonly nowMs: number },
): CommandGroup {
  const row = rows.find((candidate) => candidate.pid === launch.pid);
  if (
    row === undefined ||
    row.pgid !== row.pid ||
    row.elapsedSeconds === undefined ||
    !descendantsOf(rows, launch.rootPid).has(row.pid) ||
    launch.nowMs - row.elapsedSeconds * MS_PER_SECOND > launch.atMs + LAUNCH_SLACK_MS
  ) {
    return { kind: "none" };
  }
  return { kind: "one", pgid: row.pgid };
}

export type { CommandGroup, ProcessRow };
export { commandGroupOf, descendantsOf, mayRunCommand, processRowsOf, witnessedGroupOf };
