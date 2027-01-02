import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import {
  type ConfinedProcess,
  type ConfinementAvailability,
  type ConfinementBackend,
  type ConfinementLaunchSpec,
  validateConfinementSpec,
} from "../confinement.port.ts";
import { assertDisjoint, buildSafeEnv, DEFAULT_PATH, shellQuote } from "../confinement-launch.ts";
import type { PipeLauncher } from "../piped-launch.ts";
import type { BrokerPair } from "../posix/broker-channel.ts";
import { spawnWithBroker } from "../posix/confined-spawn.ts";
import { createProcessSignals } from "../posix/process-signals.adapter.ts";
import { createLinuxBrokerPair } from "./broker-channel.adapter.ts";
import { buildBwrapArgs } from "./confinement-args.policy.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

interface LinuxConfinementOptions {
  /** Override path to bubblewrap (`bwrap`) binary; set to empty string to disable. */
  readonly bwrapPath?: string;
  /** The pipe each sandbox is started through. Without one it is started directly. */
  readonly launcher?: PipeLauncher;
}

const PREFLIGHT_TIMEOUT_MS = 5000;
const UNAVAILABLE_REASON = "no verified Linux bwrap confinement backend available";

function resolveBinary(override: string | undefined, name: string): string | undefined {
  if (override !== undefined) {
    if (override.length > 0 && existsSync(override)) {
      return override;
    }
    return undefined;
  }
  return Bun.which(name) ?? undefined;
}

function tryRealpath(path: string): string | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  return realpathSync(path);
}

async function probeBwrap(bwrap: string): Promise<boolean> {
  const probeDir = mkdtempSync("/tmp/seatd-k3-preflight-");
  const secretDir = `${probeDir}/secret`;
  const workspace = `${probeDir}/ws`;
  try {
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const env = Object.fromEntries([
      ["PATH", DEFAULT_PATH],
      ["HOME", workspace],
      ["TMPDIR", "/tmp"],
    ]);
    const args = buildBwrapArgs(
      {
        argv: ["/bin/sh", "-c", `test ! -e ${shellQuote(secretDir)} && test -w ${shellQuote(workspace)}`],
        workspace,
        deniedPaths: [secretDir],
      },
      { workspace, denied: [secretDir], env },
    );
    const proc = Bun.spawn([bwrap, ...args], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: PREFLIGHT_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return (await proc.exited) === 0;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

function resolvePaths(spec: ConfinementLaunchSpec): {
  readonly workspace: string;
  readonly denied: readonly string[];
} {
  const { workspace, denied } = validateConfinementSpec(spec);
  const resolvedWorkspace = tryRealpath(workspace);
  if (resolvedWorkspace === undefined || !lstatSync(resolvedWorkspace).isDirectory()) {
    throw new Error(`confinement_invalid_spec: workspace directory does not exist: ${workspace}`);
  }
  const allDenied = new Set<string>(denied);
  for (const entry of denied) {
    const real = tryRealpath(entry);
    if (real !== undefined) {
      allDenied.add(real);
    }
  }
  assertDisjoint({ path: resolvedWorkspace, label: "workspace" }, allDenied);
  return { workspace: resolvedWorkspace, denied: [...allDenied] };
}

/**
 * Ends all of a launcher's group. `bwrap` is in it, and one that has only just started does not end with the launcher
 * by itself yet.
 */
function endLauncherGroup(pgid: number, isReaped: boolean): void {
  const signals = createProcessSignals({ facts: createLinuxProcessFacts() });
  signals.signalGroup({ pgid, leader: { kind: "child", isReaped } }, "SIGKILL");
}

function launchLinuxConfined(
  spec: ConfinementLaunchSpec,
  { binary, launcher }: { readonly binary: string; readonly launcher: PipeLauncher | undefined },
): ConfinedProcess {
  const { workspace, denied } = resolvePaths(spec);
  const env = buildSafeEnv(spec, { workspace, tmpDir: "/tmp" });
  const cmdArgs = buildBwrapArgs(spec, { workspace, denied, env });
  let brokerPair: BrokerPair | undefined;
  if (spec.shouldAttachBroker === true) {
    brokerPair = createLinuxBrokerPair();
  }
  let child: ReturnType<typeof spawnWithBroker>;
  try {
    child = spawnWithBroker([binary, ...cmdArgs], {
      workspace,
      // bwrap itself reads none. The program's is among its arguments, where one variable may be as long as any other.
      env: {},
      timeoutMs: spec.timeoutMs,
      input: spec.stdin,
      brokerPair,
      launcher,
    });
  } catch (error) {
    brokerPair?.closeChildFd();
    brokerPair?.channel.close();
    throw error;
  }
  brokerPair?.closeChildFd();
  return {
    pid: child.pid,
    backend: "linux-bwrap",
    ...(brokerPair !== undefined && { broker: brokerPair.channel }),
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited.finally(() => {
      brokerPair?.channel.close();
      if (launcher !== undefined) {
        endLauncherGroup(child.pid, true);
      }
    }),
    kill(): void {
      brokerPair?.channel.close();
      if (child.exitCode === null && child.signalCode === null) {
        if (launcher !== undefined) {
          endLauncherGroup(child.pid, false);
        }
        child.kill("SIGKILL");
      }
    },
  };
}

/**
 * Real Linux K3 OS confinement adapter using unprivileged user+mount+pid+ipc+uts+net namespaces
 * via bubblewrap (`bwrap`) with an empty tmpfs root. Fails closed if `bwrap` cannot enforce the boundary.
 */
function createLinuxConfinement(options: LinuxConfinementOptions = {}): ConfinementBackend {
  let cachedBinary: string | undefined;

  async function verifiedBinary(): Promise<string | undefined> {
    if (cachedBinary === undefined) {
      const bwrap = resolveBinary(options.bwrapPath, "bwrap");
      if (bwrap !== undefined && (await probeBwrap(bwrap))) {
        cachedBinary = bwrap;
      }
    }
    return cachedBinary;
  }

  return {
    async preflight(): Promise<ConfinementAvailability> {
      if ((await verifiedBinary()) === undefined) {
        return { available: false, reason: UNAVAILABLE_REASON };
      }
      return { available: true, backend: "linux-bwrap" };
    },

    async spawn(spec: ConfinementLaunchSpec): Promise<ConfinedProcess> {
      const binary = await verifiedBinary();
      if (binary === undefined) {
        throw new Error(`confinement_unavailable: ${UNAVAILABLE_REASON}`);
      }
      return launchLinuxConfined(spec, { binary, launcher: options.launcher });
    },
  };
}

export { createLinuxConfinement };
