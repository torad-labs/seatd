import { isVersionAsked, versionText } from "@seatd/protocol/build-identity";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { CLI_BUILD, CLI_VERSION } from "./cli-version.ts";
import { createProcessEnvironment } from "./process-environment.adapter.ts";
import { uncaughtErrorText } from "./terminal-safe.policy.ts";

type CliRun = (input: {
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
}) => Promise<number>;

const EXIT_UNCAUGHT = 1;

/** The exit code of `run` over this process's environment. What it throws is printed, and is exit 1. */
async function exitCodeOfRun(run: CliRun, args: readonly string[]): Promise<number> {
  try {
    return await run({ argv: args, environment: createProcessEnvironment() });
  } catch (error) {
    await Bun.stderr.write(`${uncaughtErrorText(error)}\n`);
    return EXIT_UNCAUGHT;
  }
}

/** A bin whose command does not read `--version` itself: answers it, or runs the command, and exits. */
async function runBin(run: CliRun, args: readonly string[]): Promise<never> {
  if (isVersionAsked(args)) {
    await Bun.stdout.write(versionText(CLI_BUILD, CLI_VERSION));
    process.exit(0);
  }
  process.exit(await exitCodeOfRun(run, args));
}

export { exitCodeOfRun, runBin };
