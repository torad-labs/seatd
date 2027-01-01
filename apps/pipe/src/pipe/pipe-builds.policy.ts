/*
 * Whether the pipes running on this machine run the build that is installed, as `seatd doctor` shows it: a session
 * keeps the build it started with, so after an upgrade an old one may run on.
 */

interface BuildsLine {
  readonly name: "pipe-builds";
  readonly status: "ok" | "warn";
  readonly detail: string;
  readonly remediation: string | undefined;
}

/**
 * A running `seatd-pipe`, and the path of the file it runs as the system shows it (Linux's `/proc/<pid>/exe`): the
 * path, with " (deleted)" after it once that file was removed or replaced on disk; undefined where it cannot be read,
 * as for another user's process.
 */
interface RunningPipe {
  readonly pid: number;
  readonly exe: string | undefined;
}

/** What Linux puts after the path of a running program whose file was removed or replaced since it started. */
const DELETED_SUFFIX = " (deleted)";
const PIPE_NAME = "seatd-pipe";
const MULTICALL_NAME = "seatd";
const MULTICALL_APPLET = "pipe";
const PROC_EXE_PATTERN = /^\/proc\/\d+\/exe$/u;

function baseNameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function isPipeBinaryName(name: string, applet: string | undefined): boolean {
  return name === PIPE_NAME || (name === MULTICALL_NAME && applet === MULTICALL_APPLET);
}

/**
 * Whether a `/proc/<pid>/cmdline` can be a `seatd-pipe` process and merits reading `/proc/<pid>/exe`: either
 * `argv[0]` names `seatd-pipe` / `seatd pipe` directly, or it was launched through `/proc/<pid>/exe`.
 */
function isPipeCandidate(cmdline: string): boolean {
  const [program, applet] = cmdline.split("\0");
  return (
    program !== undefined && (isPipeBinaryName(baseNameOf(program), applet) || PROC_EXE_PATTERN.test(program))
  );
}

/**
 * Whether a Linux process described by `/proc/<pid>/cmdline` and (when readable) `/proc/<pid>/exe` is a running
 * `seatd-pipe`. Processes started through `/proc/<parentPid>/exe` carry argv[0] basename `"exe"`, so they are
 * recognized from their resolved `exe` target (with `" (deleted)"` stripped) rather than guessing when `exe` is
 * unreadable or points to an unrelated binary.
 */
function isPipeCommand(cmdline: string, exe?: string | undefined): boolean {
  const [program, applet] = cmdline.split("\0");
  if (program === undefined) {
    return false;
  }
  if (isPipeBinaryName(baseNameOf(program), applet)) {
    return true;
  }
  if (exe !== undefined && PROC_EXE_PATTERN.test(program)) {
    let target = exe;
    if (target.endsWith(DELETED_SUFFIX)) {
      target = target.slice(0, -DELETED_SUFFIX.length);
    }
    return isPipeBinaryName(baseNameOf(target), applet);
  }
  return false;
}

/** The running pipes' pids, by what is known of each against the installed file's path. */
interface SortedPipes {
  readonly current: number[];
  readonly replaced: number[];
  readonly elsewhere: number[];
  readonly unknown: number[];
}

function sortedPipes(installed: string, running: readonly RunningPipe[]): SortedPipes {
  const sorted: SortedPipes = { current: [], replaced: [], elsewhere: [], unknown: [] };
  for (const pipe of running) {
    if (pipe.exe === undefined) {
      sorted.unknown.push(pipe.pid);
    } else if (pipe.exe === installed) {
      sorted.current.push(pipe.pid);
    } else if (pipe.exe === `${installed}${DELETED_SUFFIX}`) {
      sorted.replaced.push(pipe.pid);
    } else {
      sorted.elsewhere.push(pipe.pid);
    }
  }
  return sorted;
}

/** What is known of the running pipes, one clause for each kind there is. */
function knownClauses(sorted: SortedPipes): readonly string[] {
  const clauses: readonly (readonly [readonly number[], string])[] = [
    [sorted.current, "run the installed build"],
    [sorted.elsewhere, "run a seatd-pipe installed at another path"],
    [sorted.unknown, "cannot be read here (another user's)"],
  ];
  return clauses
    .filter(([pids]) => pids.length > 0)
    .map(([pids, words]) => `${String(pids.length)} ${words}`);
}

/** Whether running pipe sessions run the installed build; what cannot be read is said, never guessed. */
function pipeBuildsLine(input: {
  readonly installed: string | undefined;
  readonly running: readonly RunningPipe[] | undefined;
}): BuildsLine {
  if (input.installed === undefined) {
    const detail = "this seatd-pipe runs from source, so no running session can be compared with an install";
    return { name: "pipe-builds", status: "ok", detail, remediation: undefined };
  }
  if (input.running === undefined) {
    const detail = "which build each running pipe session runs cannot be read on this system";
    return { name: "pipe-builds", status: "ok", detail, remediation: undefined };
  }
  const sorted = sortedPipes(input.installed, input.running);
  const known = knownClauses(sorted);
  const { replaced } = sorted;
  if (input.running.length === 0) {
    return {
      name: "pipe-builds",
      status: "ok",
      detail: "no other seatd-pipe is running",
      remediation: undefined,
    };
  }
  if (replaced.length === 0) {
    const detail = `${String(input.running.length)} running seatd-pipe process(es): ${known.join("; ")}`;
    return { name: "pipe-builds", status: "ok", detail, remediation: undefined };
  }
  return {
    name: "pipe-builds",
    status: "warn",
    detail: [
      `${String(replaced.length)} running seatd-pipe process(es) run the installed file as it was before it was replaced on disk (pids ${replaced.join(", ")})`,
      ...known,
    ].join("; "),
    remediation:
      "a session keeps the build it started with: start those sessions again to use the installed build",
  };
}

export type { BuildsLine, RunningPipe };
export { isPipeCandidate, isPipeCommand, pipeBuildsLine };
