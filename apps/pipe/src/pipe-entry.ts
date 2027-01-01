import { sayOnStderr } from "@seatd/host/stderr/say-on-stderr";
import { ownBuildIdentity } from "@seatd/protocol/build-identity";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { buildAdapterCommand } from "./adapters/host-files/adapter-build.adapter.ts";
import { findSource, listSources } from "./adapters/host-files/pipe-sources.adapter.ts";
import { runCheckCommand } from "./check/check-command.adapter.ts";
import { CHECK_RECORD_FLAG } from "./check/check-launch.policy.ts";
import { runCheckRecorder } from "./check/check-recorder.adapter.ts";
import { startCheckOnAgentChange } from "./check/check-trigger.adapter.ts";
import { pipeBindings } from "./composition/pipe-bindings.ts";
import { pipeEscape, pipeHost } from "./composition/platform.ts";
import { runStdio, runStdioOwner } from "./drivers/program-stdio.adapter.ts";
import {
  ACP_LAUNCH_HOOK_FLAG,
  ACP_LAUNCH_START_FLAG,
  AGY_MODE_FLAG,
  CODEX_MODE_FLAG,
} from "./pipe/pipe-model-launch.policy.ts";
import { pipeOptionsOf } from "./pipe/pipe-options.policy.ts";
import { createPipeProcessDeps } from "./pipe/pipe-process.adapter.ts";
import { runPipe } from "./pipe/pipe-run.service.ts";
import { starterMismatchLine } from "./pipe/pipe-starter-build.policy.ts";
import { subscribeToPipe } from "./pipe/pipe-subscribe.adapter.ts";
import { checkLivePipe } from "./stream/pipe-live-check.service.ts";
import { testRecording } from "./stream/pipe-recording-test.adapter.ts";
import { recoverCapture } from "./stream/pipe-recovery.service.ts";
import { readPipeStreamV2Command } from "./stream/pipe-stream-read.adapter.ts";
import { runTerminal } from "./terminal/terminal-command.adapter.ts";
import { TERMINAL_MODE_FLAG } from "./terminal/terminal-command.policy.ts";

const SUBSCRIBE_ARGUMENTS = 2;
const USAGE_EXIT = 2;
const SYNC_AGY_FLAG = "--sync-agy";
const CHECK_FLAG = "--check";
const READ_V2_FLAG = "--read-v2";

/**
 * Says, on standard error, when the seatd program that started this translator is another build. Whoever read that
 * stderr may be gone, and the translator starts all the same.
 */
function sayStarterMismatch(args: readonly string[]): void {
  const line = starterMismatchLine({
    args,
    own: ownBuildIdentity(Bun.version),
    given: Bun.env[SEATD_VARIABLE.starterBuild.current],
  });
  if (line !== undefined) {
    sayOnStderr(line);
  }
}

const SOURCE_PREFIX = 3;
async function streamCommand(args: readonly string[]): Promise<number | undefined> {
  if ((args[0] === "adapter" || args[0] === "translator") && args[1] === "test") {
    return await testRecording(args, pipeHost().signals);
  }
  if (args[0] === "adapter" && args[1] === "build") {
    return await buildAdapterCommand(args.slice(2));
  }
  if (args[0] === "--sources-v2" || args[0] === "--recover-v2") {
    return sourceCommand(args);
  }
  if (args[0] === READ_V2_FLAG) {
    if (args[1] !== "--source") {
      return await readPipeStreamV2Command(args.slice(1));
    }
    try {
      return await readPipeStreamV2Command([
        findSource(Bun.env, args[2] ?? ""),
        ...args.slice(SOURCE_PREFIX),
      ]);
    } catch (error) {
      process.stderr.write(`seatd-pipe: ${String(error)}\n`);
      return 1;
    }
  }
  if (args[0] === CHECK_FLAG && args[1] === "--v2") {
    return await checkLivePipe(args.slice(2), createPipeProcessDeps(pipeHost(), pipeBindings.process));
  }
}

function sourceCommand(args: readonly string[]): 0 | 1 | 2 {
  try {
    if (args[0] === "--sources-v2" && args.length === 1) {
      listSources(Bun.env);
      return 0;
    }
    if (args[0] === "--recover-v2" && args.length === 2 && args[1] !== undefined) {
      return recoverCapture(args[1], pipeHost().pathLease);
    }
    return USAGE_EXIT;
  } catch (error) {
    process.stderr.write(`seatd-pipe: ${String(error)}\n`);
    return 1;
  }
}

async function subscribe(args: readonly string[]): Promise<number> {
  if (args.length !== SUBSCRIBE_ARGUMENTS || !args[1]?.startsWith("/")) {
    process.stderr.write("usage: seatd-pipe --subscribe /absolute/events/directory\n");
    return USAGE_EXIT;
  }
  return await subscribeToPipe(args[1]);
}

function isStandaloneQuery(args: readonly string[]): boolean {
  if (args.length !== 1) {
    return false;
  }
  const option = pipeOptionsOf(args);
  return option === "help" || option === "version";
}

/** `seatd-pipe`: the launcher, or one of the translators it starts itself as, by the first argument. */
async function runPipeCommand(args: readonly string[]): Promise<number> {
  sayStarterMismatch(args);
  if (args[0] === "--subscribe") {
    return await subscribe(args);
  }
  if (args[0] === "--program-stdio-owner") {
    return await runStdioOwner(args.slice(1));
  }
  if (args[0] === "--program-stdio") {
    return await runStdio(args.slice(1));
  }
  if (args[0] === TERMINAL_MODE_FLAG) {
    return await runTerminal(args.slice(1), (root) =>
      pipeBindings.process.connectToDaemon({ env: Bun.env, rootFlag: root }),
    );
  }
  const utility = await streamCommand(args);
  if (utility !== undefined) {
    return utility;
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
  if (args[0] === "--managed-v2" || isStandaloneQuery(args)) {
    // Managed launches are already placed. Help and version start no program.
    return await runPipe(args, createPipeProcessDeps(pipeHost(), pipeBindings.process));
  }
  const escaped = await pipeEscape().run(args);
  if (escaped !== undefined) {
    return escaped;
  }
  if (args[0] === AGY_MODE_FLAG) {
    startCheckOnAgentChange();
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
