import type { SelfCommand } from "@seatd/pipe-plan/local-plan";

/** What `seatd-pipe` is started as to run a program in a terminal for its launcher. */
const TERMINAL_MODE_FLAG = "--terminal";
const ROOT_FLAG = "--root";

interface TerminalLaunch {
  /** The daemon's root, which a seat is not told in its environment. */
  readonly root: string | undefined;
  readonly argv: readonly [string, ...string[]];
}

function terminalCommand(self: SelfCommand, { root, argv }: TerminalLaunch): string[] {
  const command = [self.path, ...self.leadingArgs, TERMINAL_MODE_FLAG];
  if (root !== undefined) {
    command.push(ROOT_FLAG, root);
  }
  return [...command, "--", ...argv];
}

/** The arguments after the mode's flag, read back; undefined when they are not what a launcher gives. */
function terminalLaunchOf(args: readonly string[]): TerminalLaunch | undefined {
  const end = args.indexOf("--");
  const [program, ...rest] = args.slice(end + 1);
  if (end < 0 || program === undefined) {
    return undefined;
  }
  const [flag, root, ...others] = args.slice(0, end);
  if (flag === undefined) {
    return { root: undefined, argv: [program, ...rest] };
  }
  if (flag !== ROOT_FLAG || root === undefined || others.length > 0) {
    return undefined;
  }
  return { root, argv: [program, ...rest] };
}

export { TERMINAL_MODE_FLAG, terminalCommand, terminalLaunchOf };
