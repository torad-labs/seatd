import { createProcessEnvironment } from "../cli/process-environment.adapter.ts";
import { uncaughtErrorText } from "../cli/terminal-safe.policy.ts";
import { runSend, type SendExitCode } from "./send.service.ts";

const EXIT_UNCAUGHT = 1;

async function exitCodeOfRun(args: readonly string[]): Promise<SendExitCode | typeof EXIT_UNCAUGHT> {
  try {
    return await runSend({ argv: args, environment: createProcessEnvironment() });
  } catch (error) {
    await Bun.stderr.write(`${uncaughtErrorText(error)}\n`);
    return EXIT_UNCAUGHT;
  }
}

async function runSendEntry(args: readonly string[]): Promise<never> {
  process.exit(await exitCodeOfRun(args));
}

export { runSendEntry };
