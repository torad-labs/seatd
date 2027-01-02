import { privateSettings } from "../adapters/host-files/mcp-launch-files.adapter.ts";
import { desktopOwner } from "../drivers/agy/agy-owner.adapter.ts";
import { pickerModelsOf } from "../pipe/pipe-start-model.policy.ts";
import { runDirect } from "../stream/direct-pipe.adapter.ts";
import { launchLookup } from "../translators/desktop-lookup.policy.ts";
import { processAgyChildren } from "./acp-agy-children.adapter.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { type AcpBridgeConfig, parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { type LauncherWatch, launcherWatchOf, readLauncherIdentity } from "./acp-parent-watch.adapter.ts";
import { type AcpShutdownSignals, acpShutdownSignals } from "./acp-shutdown-signals.adapter.ts";
import { resolveFallbackClaudeVersion } from "./acp-version.adapter.ts";

/*
 * `seatd-pipe --agy`: one `agy` session on the terminal the pipe holds, from `process.stdin` to `process.stdout`, in
 * Claude Code's stream. Claude Desktop and an adapter of this pipe are spoken to alike.
 */

function log(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** How long the launcher waits after SIGTERM before it kills an outgoing translator (`pipe-child-stop.service.ts`). */
const LAUNCHER_KILL_MS = 5000;
/** What shutdown leaves before the launcher's kill, for the synchronous end and the process's own exit. */
const LAUNCHER_KILL_MARGIN_MS = 1000;

function shutdownBoundOf(bridge: AcpBridgeConfig): number | undefined {
  if (bridge.isLaunched) {
    return LAUNCHER_KILL_MS - LAUNCHER_KILL_MARGIN_MS;
  }
  return undefined;
}

async function runAcpProcess(
  bridge: AcpBridgeConfig,
  signals: AcpShutdownSignals,
  launcher: LauncherWatch,
): Promise<void> {
  const launch = {
    ...parseClaudeArgs(bridge.restArgv, {
      fallbackVersion: await resolveFallbackClaudeVersion(bridge.restArgv, Bun.env),
    }),
    modelIds: [...new Set(pickerModelsOf(bridge.restArgv))],
  };
  await runDirect({
    lookup: launchLookup(bridge.restArgv, Bun.env.ENABLE_TOOL_SEARCH, privateSettings),
    isStandIn: bridge.isLaunched,
    peerSocket: bridge.peerSocket,
    standard: desktopOwner(launch, Bun.env.HOME),
    prefix: bridge.prefix,
    binary: bridge.binary,
    launch,
    log,
    shutdown: Promise.race([signals.requested, launcher.closing]),
    cleanup: signals.cleanup,
  });
}

/** Runs `seatd-pipe --agy`. */
async function runAcp(argv: readonly string[]): Promise<number> {
  const bridge = parseAcpBridgeConfig(argv, Bun.env.HOME);
  const signals = acpShutdownSignals(shutdownBoundOf(bridge));
  // Read before anything waits: the launcher is the process it said it is, or this process's parent as it is now.
  const launcher = launcherWatchOf({
    boundMs: shutdownBoundOf(bridge),
    endWithin: signals.endWithin,
    endChildren: (): void => processAgyChildren.endAll(),
    log,
    launcher: bridge.launcher,
    identity: readLauncherIdentity,
  });
  // An end forced past its bound waits for nothing: no `agy` this process started is left behind it.
  signals.cleanup.add((): void => processAgyChildren.endAll());
  try {
    await runAcpProcess(bridge, signals, launcher);
    // Each `agy` was asked to end: the process stays until each is seen gone, and kills one that outstays the grace.
    await processAgyChildren.settle();
    // A shutdown that ran its course exits cleanly; only a forced end exits with the signal's status.
    return 0;
  } finally {
    // Whatever a step still waiting at the end made goes with the process.
    signals.cleanup.runSync();
    signals.dispose();
  }
}

export { runAcp };
