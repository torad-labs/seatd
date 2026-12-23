import type { SelfCommand } from "@seatd/pipe-plan/local-plan";

/** What `seatd-pipe` is started as to run a program in a terminal for its launcher. */
const TERMINAL_MODE_FLAG = "--terminal";
const FLAGS = new Map<string, "root" | "group">([
  ["--root", "root"],
  ["--group", "group"],
]);
const FLAG_AND_VALUE = 2;

interface TerminalLaunch {
  /** The daemon's root, which a seat is not told in its environment. */
  readonly root: string | undefined;
  /** The group its session runs in, which the terminal's seat is to run in too. */
  readonly group: string | undefined;
  readonly argv: readonly [string, ...string[]];
}

function terminalCommand(self: SelfCommand, launch: TerminalLaunch): string[] {
  const command = [self.path, ...self.leadingArgs, TERMINAL_MODE_FLAG];
  for (const [flag, name] of FLAGS) {
    const value = launch[name];
    if (value !== undefined) {
      command.push(flag, value);
    }
  }
  return [...command, "--", ...launch.argv];
}

/** The arguments after the mode's flag, read back; undefined when they are not what a launcher gives. */
function terminalLaunchOf(args: readonly string[]): TerminalLaunch | undefined {
  const end = args.indexOf("--");
  const [program, ...rest] = args.slice(end + 1);
  if (end < 0 || program === undefined) {
    return undefined;
  }
  const given: { root?: string; group?: string } = {};
  for (let at = 0; at < end; at += FLAG_AND_VALUE) {
    const name = FLAGS.get(args[at] ?? "");
    const value = args[at + 1];
    if (name === undefined || value === undefined || at + 1 >= end || given[name] !== undefined) {
      return undefined;
    }
    given[name] = value;
  }
  return { root: given.root, group: given.group, argv: [program, ...rest] };
}

export { TERMINAL_MODE_FLAG, terminalCommand, terminalLaunchOf };
