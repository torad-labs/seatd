import { isVersionAsked, versionText } from "@seatd/protocol/build-identity";
import { CLI_BUILD, CLI_VERSION } from "../cli/cli-version.ts";
import { createProcessEnvironment } from "../cli/process-environment.adapter.ts";
import { uncaughtErrorText } from "../cli/terminal-safe.policy.ts";
import { runSeat } from "./seat-run.service.ts";

const EXIT_UNCAUGHT = 1;

async function exitCodeOfRun(args: readonly string[]): Promise<number> {
  try {
    return await runSeat({ argv: args, environment: createProcessEnvironment() });
  } catch (error) {
    await Bun.stderr.write(`${uncaughtErrorText(error)}\n`);
    return EXIT_UNCAUGHT;
  }
}

async function runSeatEntry(args: readonly string[]): Promise<never> {
  if (isVersionAsked(args)) {
    await Bun.stdout.write(versionText(CLI_BUILD, CLI_VERSION));
    process.exit(0);
  }
  process.exit(await exitCodeOfRun(args));
}

export { runSeatEntry };
