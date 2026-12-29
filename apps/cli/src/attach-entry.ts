import { isVersionAsked, versionText } from "@seatd/protocol/build-identity";
import { parseAttachInvocation } from "./cli/args.policy.ts";
import { CLI_BUILD, CLI_VERSION } from "./cli/cli-version.ts";
import { createProcessEnvironment } from "./cli/process-environment.adapter.ts";
import { uncaughtErrorText } from "./cli/terminal-safe.policy.ts";
import {
  ATTACH_EXIT_BAD_INVOCATION,
  ATTACH_EXIT_LOST,
  type AttachExitCode,
  runAttach,
} from "./commands/attach.handler.ts";

async function runCli(args: readonly string[]): Promise<AttachExitCode | typeof ATTACH_EXIT_BAD_INVOCATION> {
  const environment = createProcessEnvironment();
  const invocation = parseAttachInvocation(args);
  if (invocation === undefined) {
    environment.output.err("usage: seatd-attach [--raw] [--safe] <seat>");
    return ATTACH_EXIT_BAD_INVOCATION;
  }
  return await runAttach({
    seat: invocation.seat,
    attach: { isSafeRender: invocation.isSafeRender },
    environment,
    rootFlag: undefined,
  });
}

async function runAttachEntry(args: readonly string[]): Promise<never> {
  if (isVersionAsked(args)) {
    await Bun.stdout.write(versionText(CLI_BUILD, CLI_VERSION));
    process.exit(0);
  }
  try {
    process.exit(await runCli(args));
  } catch (error) {
    console.error(uncaughtErrorText(error));
    process.exit(ATTACH_EXIT_LOST);
  }
}

export { runAttachEntry };
