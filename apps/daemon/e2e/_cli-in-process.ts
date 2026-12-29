import { runSeatd } from "../../cli/src/cli/seatd-run.service.ts";
import type { BootedDaemon } from "./_harness.ts";

/* The `seatd` command run in the test's own process against a booted daemon. */

/** A command still running, or ended once `code` settles. */
export interface CliRun {
  readonly lines: string[];
  /** What the command wrote to standard error, such as a usage refusal. */
  readonly errors: string[];
  readonly code: Promise<number>;
  /** Ends the command's standard input, which `--until-stdin-closes` ends it on. */
  closeStdin(): void;
}

export function startCli(daemon: BootedDaemon, argv: readonly string[]): CliRun {
  const lines: string[] = [];
  const errors: string[] = [];
  const stdin = Promise.withResolvers<string>();
  const code = runSeatd({
    argv,
    environment: {
      env: Object.fromEntries([
        ["SEATD_ROOT", daemon.home.rootDir],
        ["HOME", daemon.home.rootDir],
      ]),
      cwd: daemon.home.rootDir,
      isStdinTty: false,
      output: {
        out: (line: string): void => {
          lines.push(...line.split("\n").filter((part) => part.length > 0));
        },
        err: (line: string): void => {
          errors.push(line);
        },
      },
      readStdin: (): Promise<string> => stdin.promise,
    },
  });
  return { lines, errors, code, closeStdin: (): void => stdin.resolve("") };
}

/** Runs `seatd --json <command>` to its end and returns its exit code and the one JSON line it printed. */
export async function seatdJson(
  daemon: BootedDaemon,
  command: readonly string[],
): Promise<{ readonly code: number; readonly printed: unknown }> {
  const run = startCli(daemon, ["--json", ...command]);
  run.closeStdin();
  const code = await run.code;
  if (run.errors.length > 0) {
    throw new Error(`seatd wrote to standard error: ${run.errors.join("\n")}`);
  }
  return { code, printed: JSON.parse(run.lines.join("")) };
}
