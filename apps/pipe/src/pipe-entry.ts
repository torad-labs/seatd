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

/** `seatd-pipe`: the launcher, or one of the translators it starts itself as, by the first argument. */
async function runPipeCommand(args: readonly string[]): Promise<number> {
  if (args[0] === "--subscribe") {
    if (args.length !== SUBSCRIBE_ARGUMENTS || !args[1]?.startsWith("/")) {
      process.stderr.write("usage: seatd-pipe --subscribe /absolute/events/directory\n");
      return USAGE_EXIT;
    }
    return await subscribeToPipe(args[1]);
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
