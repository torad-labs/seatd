// One run of a program a script starts, which never throws: a program that cannot start, as one PATH lacks, where
// Bun throws, is a failed run that says why. It loads no TypeScript, so the check may import it before its install.

import type { Environment } from "./environment.ts";

/** The line feed a program ends what it prints with. */
const LINE_END = /\n$/u;

/** Where a program runs, with what environment, and what it reads on its input. */
export interface RunPlace {
  readonly cwd: string;
  readonly env: Environment;
  /** What it reads on its standard input, nothing when not given. */
  readonly input?: string;
}

/** How one run ended, what it printed on its output, and what it said on its error output. */
export interface ProgramRun {
  readonly hasSucceeded: boolean;
  readonly out: Uint8Array;
  readonly said: string;
}

/** Runs `command` at `place`, as a failed run saying why when it cannot start. */
export function programRun(command: readonly string[], { cwd, env, input = "" }: RunPlace): ProgramRun {
  try {
    const run = Bun.spawnSync([...command], {
      cwd,
      env: { ...env },
      stdin: new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { hasSucceeded: run.success, out: run.stdout, said: run.stderr.toString().trim() };
  } catch (error) {
    return { hasSucceeded: false, out: new Uint8Array(0), said: String(error) };
  }
}

/**
 * The one line `run` printed, without the line feed it ends with, as a commit's name or a path. Only the line feed
 * goes, since a path may end in a space.
 */
export function printedLine(run: { readonly out: Uint8Array }): string {
  return new TextDecoder().decode(run.out).replace(LINE_END, "");
}
