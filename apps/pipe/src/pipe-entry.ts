import { ownBuildIdentity } from "@seatd/protocol/build-identity";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { runCheckCommand } from "./check/check-command.adapter.ts";
import { CHECK_RECORD_FLAG } from "./check/check-launch.policy.ts";
import { runCheckRecorder } from "./check/check-recorder.adapter.ts";
import { startCheckOnAgentChange } from "./check/check-trigger.adapter.ts";
import { pipeBindings } from "./composition/pipe-bindings.ts";
import { pipeEscape, pipeHost } from "./composition/platform.ts";
import {
  ACP_LAUNCH_HOOK_FLAG,
  ACP_LAUNCH_START_FLAG,
  ACP_MODE_FLAG,
} from "./pipe/pipe-model-launch.policy.ts";
import { createPipeProcessDeps } from "./pipe/pipe-process.adapter.ts";
import { runPipe } from "./pipe/pipe-run.service.ts";
import { CODEX_MODE_FLAG, starterMismatchLine } from "./pipe/pipe-starter-build.policy.ts";
import { subscribeToPipe } from "./pipe/pipe-subscribe.adapter.ts";
import { readPipeStreamV2Command } from "./stream-v2/pipe-stream-v2-read.adapter.ts";

const SUBSCRIBE_ARGUMENTS = 2;
const USAGE_EXIT = 2;
const SYNC_AGY_FLAG = "--sync-agy";
const CHECK_FLAG = "--check";
const READ_V2_FLAG = "--read-v2";

/** Says, on standard error, when the seatd program that started this translator is another build. */
async function sayStarterMismatch(args: readonly string[]): Promise<void> {
  const line = starterMismatchLine({
    args,
    own: ownBuildIdentity(Bun.version),
    given: Bun.env[SEATD_VARIABLE.starterBuild.current],
  });
  if (line !== undefined) {
    await Bun.stderr.write(line);
  }
}

/** `seatd-pipe`: the launcher, or one of the translators it starts itself as, by the first argument. */
async function runPipeCommand(args: readonly string[]): Promise<number> {
  await sayStarterMismatch(args);
  if (args[0] === "--subscribe") {
    if (args.length !== SUBSCRIBE_ARGUMENTS || !args[1]?.startsWith("/")) {
      process.stderr.write("usage: seatd-pipe --subscribe /absolute/events/directory\n");
      return USAGE_EXIT;
    }
    return await subscribeToPipe(args[1]);
  }
  if (args[0] === READ_V2_FLAG) {
    return await readPipeStreamV2Command(args.slice(1));
  }
  if (args[0] === CHECK_FLAG) {
    return await runCheckCommand(args.slice(1));
  }
  if (args[0] === CHECK_RECORD_FLAG) {
    return await runCheckRecorder(args.slice(1));
  }
  if (args[0] === ACP_LAUNCH_HOOK_FLAG) {
    return await pipeBindings.runAcpLaunchHook(args.slice(1));
  }
  if (args[0] === ACP_LAUNCH_START_FLAG) {
    return pipeBindings.runAcpLaunchStart(args.slice(1));
  }
  const escaped = await pipeEscape().run(args);
  if (escaped !== undefined) {
    return escaped;
  }
  if (args[0] === ACP_MODE_FLAG) {
    startCheckOnAgentChange(args.slice(1));
    return await pipeBindings.runAcp(args.slice(1));
  }
  if (args[0] === CODEX_MODE_FLAG) {
    return await pipeBindings.runCodex(args.slice(1));
  }
  if (args[0] === SYNC_AGY_FLAG) {
    await pipeBindings.runSyncAgy(args.slice(1));
    return 0;
  }
  return await runPipe(args, createPipeProcessDeps(pipeHost(), pipeBindings.process));
}

async function runPipeEntry(args: readonly string[]): Promise<never> {
  process.exit(await runPipeCommand(args));
}

export { runPipeEntry };
