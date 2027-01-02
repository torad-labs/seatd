import { PIPE_EXEC_SET_FLAG, PIPE_RUNTIME_VARIABLES } from "@seatd/protocol/pipe-exec";

/* What `seatd-pipe --exec` is given: the variables it carries past itself, and the program it becomes. */

const EXEC_USAGE = "usage: seatd-pipe --exec [--set NAME=VALUE]... -- COMMAND [ARGUMENT ...]";
const ASSIGNMENT = /^(?<name>[^=]+)=(?<value>[\s\S]*)$/u;

interface ExecRequest {
  /** What the program's environment gets back, the pipe's own having started without it. */
  readonly carried: Readonly<Record<string, string>>;
  readonly argv: readonly string[];
}

/**
 * The request in `args`, which are what follows `--exec`, or undefined when they are not one. Only a variable the pipe
 * must start without is carried, so nothing else can be set through it; the program is everything after `--`.
 */
function execRequestOf(args: readonly string[]): ExecRequest | undefined {
  const carried: [string, string][] = [];
  let index = 0;
  while (args[index] === PIPE_EXEC_SET_FLAG) {
    const { name, value } = ASSIGNMENT.exec(args[index + 1] ?? "")?.groups ?? {};
    if (name === undefined || value === undefined || !PIPE_RUNTIME_VARIABLES.includes(name)) {
      return undefined;
    }
    carried.push([name, value]);
    index += 2;
  }
  const argv = args.slice(index + 1);
  if (args[index] !== "--" || argv.length === 0 || argv[0] === "") {
    return undefined;
  }
  return { carried: Object.fromEntries(carried), argv };
}

export { EXEC_USAGE, execRequestOf };
