import { createProcessEnvironment } from "./process-environment.adapter.ts";
import { runSeatd } from "./seatd-run.service.ts";
import { uncaughtErrorText } from "./terminal-safe.policy.ts";

const EXIT_UNCAUGHT = 1;

async function exitCodeOfRun(args: readonly string[]): Promise<number> {
  try {
    return await runSeatd({ argv: args, environment: createProcessEnvironment() });
  } catch (error) {
    await Bun.stderr.write(`${uncaughtErrorText(error)}\n`);
    return EXIT_UNCAUGHT;
  }
}

async function runSeatdEntry(args: readonly string[]): Promise<never> {
  process.exit(await exitCodeOfRun(args));
}

export { runSeatdEntry };
