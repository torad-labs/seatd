import { ownBuildIdentity, starterMismatch } from "@seatd/protocol/build-identity";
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
import { subscribeToPipe } from "./pipe/pipe-subscribe.adapter.ts";

const SUBSCRIBE_ARGUMENTS = 2;
const USAGE_EXIT = 2;
const CODEX_MODE_FLAG = "--codex";
const SYNC_AGY_FLAG = "--sync-agy";
const CHECK_FLAG = "--check";

/** The modes another seatd program starts `seatd-pipe` in: a translator, and the hook and start an agent runs. */
const STARTED_MODES: ReadonlySet<string> = new Set([
  ACP_LAUNCH_HOOK_FLAG,
  ACP_LAUNCH_START_FLAG,
  ACP_MODE_FLAG,
  CODEX_MODE_FLAG,
]);

/**
 * Says, on standard error, when the seatd program that started this one is another build: an install replaces the
 * file a running launcher starts its translator from, not the launcher (build-identity.ts).
 */
async function sayStarterMismatch(args: readonly string[]): Promise<void> {
  const [mode] = args;
  if (mode === undefined || !STARTED_MODES.has(mode)) {
    return;
  }
  const mismatch = starterMismatch({
    program: `seatd-pipe ${mode}`,
    own: ownBuildIdentity(Bun.version),
    given: Bun.env[SEATD_VARIABLE.starterBuild.current],
  });
  if (mismatch !== undefined) {
    await Bun.stderr.write(`seatd-pipe: ${mismatch}\n`);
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
