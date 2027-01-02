import type { ExecInPlace } from "@seatd/host/exec-in-place.port";
import { bundleCommand } from "./pipe-app-bundle.adapter.ts";
import { EXEC_USAGE, execRequestOf } from "./pipe-exec-options.policy.ts";

/*
 * `seatd-pipe --exec`: the pipe becomes the program it was asked for. The program is found as any launch of the pipe
 * finds one: an application's folder is the program inside it, a bare name is looked up on the PATH the program gets,
 * and a file the system says is no program, a script with no `#!` line, is run by the shell. Then the pipe replaces
 * itself with it, and everything it set up goes with it: the program keeps the pid, the terminal and the session, and
 * the pipe keeps nothing. It answers only when the program could not start: on its standard error, with 127 when there
 * is no such program, as a shell does, and 126 when there is one that cannot run.
 */

const USAGE_EXIT = 2;
const NOT_FOUND_EXIT = 127;
const CANNOT_RUN_EXIT = 126;
/** The exits the pipe itself gives, which are only for a program that did not start. */
type ExecFailureExit = typeof USAGE_EXIT | typeof NOT_FOUND_EXIT | typeof CANNOT_RUN_EXIT;
const SHELL = "/bin/sh";
const NOT_FOUND: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

function write(line: string): void {
  process.stderr.write(`${line}\n`);
}

function say(line: string): void {
  write(`seatd-pipe: ${line}`);
}

/** The environment the program gets: the pipe's own, which is what it was given, and what it carried past itself. */
function programEnv(carried: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(Bun.env)) {
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return { ...env, ...carried };
}

/** Becomes the program `args` name, and so returns only the exit that says why it could not. */
function runPipeExec(args: readonly string[], execInPlace: ExecInPlace): ExecFailureExit {
  const request = execRequestOf(args);
  if (request === undefined) {
    write(EXEC_USAGE);
    return USAGE_EXIT;
  }
  const env = programEnv(request.carried);
  const argv = bundleCommand(request.argv);
  const [command = ""] = argv;
  let path: string | null = command;
  if (!command.includes("/")) {
    // The PATH the program gets is the pipe's own: nothing carried past the pipe is a PATH.
    path = Bun.which(command);
  }
  if (path === null) {
    say(`${command} was not found on PATH`);
    return NOT_FOUND_EXIT;
  }
  let failure = execInPlace({ path, argv, env });
  if (failure === "ENOEXEC") {
    failure = execInPlace({ path: SHELL, argv: [SHELL, path, ...argv.slice(1)], env });
  }
  say(`${command} did not start: ${failure}`);
  if (NOT_FOUND.has(failure)) {
    return NOT_FOUND_EXIT;
  }
  return CANNOT_RUN_EXIT;
}

export type { ExecFailureExit };
export { runPipeExec };
