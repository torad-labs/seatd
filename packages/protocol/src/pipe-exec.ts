/*
 * `seatd-pipe --exec`: the pipe starts a terminal seat's program by becoming it. It is started on the seat's terminal in
 * the program's place, finds the program as every launch of the pipe finds one, and replaces itself with it, so the
 * program keeps the pid, the terminal and the session the holder gave, and the pipe keeps nothing. Its starter and the
 * pipe share this contract.
 */

/** The first argument of a launch the pipe turns into its program. */
const PIPE_EXEC_FLAG = "--exec";
/** `--set NAME=VALUE`: a variable the program gets back, which the pipe itself must start without. */
const PIPE_EXEC_SET_FLAG = "--set";

/**
 * What Bun reads of its environment as it starts, before any of the pipe's own code runs: each would make the pipe
 * something else (`BUN_BE_BUN` the Bun command itself, `BUN_OPTIONS` Bun's options spliced into its arguments,
 * `BUN_INSPECT` an inspector). A program's own value is carried past the pipe in its arguments, and given back.
 */
const PIPE_RUNTIME_VARIABLES: readonly string[] = ["BUN_BE_BUN", "BUN_OPTIONS", "BUN_INSPECT"];

interface ExecLaunch {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The launch that starts `program` through `pipe`, the command that runs the pipe: the program's argv after `--`. A
 * scope's wrapper, as Linux's `systemd-run ... -- choom -n 300 --`, goes before it, and replaces itself with it too.
 */
function pipeExecLaunch(pipe: readonly string[], program: ExecLaunch): ExecLaunch {
  const carried: string[] = [];
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(program.env)) {
    if (PIPE_RUNTIME_VARIABLES.includes(name)) {
      carried.push(PIPE_EXEC_SET_FLAG, `${name}=${value}`);
    } else {
      env[name] = value;
    }
  }
  return { argv: [...pipe, PIPE_EXEC_FLAG, ...carried, "--", ...program.argv], env };
}

export { PIPE_EXEC_FLAG, PIPE_EXEC_SET_FLAG, PIPE_RUNTIME_VARIABLES, pipeExecLaunch };
