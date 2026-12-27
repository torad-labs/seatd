import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import {
  type ConfinedProcess,
  type ConfinementAvailability,
  type ConfinementBackend,
  type ConfinementLaunchSpec,
  isPathWithin,
  validateConfinementSpec,
} from "../confinement.port.ts";
import { createLinuxBrokerPair, type LinuxBrokerPair } from "./broker-channel.adapter.ts";
import { buildBwrapArgs, buildSafeEnv, DEFAULT_PATH, shellQuote } from "./confinement-args.policy.ts";

interface LinuxConfinementOptions {
  /** Override path to bubblewrap (`bwrap`) binary; set to empty string to disable. */
  readonly bwrapPath?: string;
}

const PREFLIGHT_TIMEOUT_MS = 5000;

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
      { workspace, scratchDir: undefined, denied: [secretDir], env },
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

function requireDirectory(path: string, label: string): string {
  const resolved = tryRealpath(path);
  if (resolved === undefined || !lstatSync(resolved).isDirectory()) {
    throw new Error(`confinement_invalid_spec: ${label} does not exist: ${path}`);
  }
  return resolved;
}

function assertDisjoint(candidate: string, denied: ReadonlySet<string>, label: string): void {
  for (const blocked of denied) {
    if (isPathWithin(candidate, blocked) || isPathWithin(blocked, candidate)) {
      throw new Error(`confinement_invalid_spec: resolved ${label} overlaps denied path ${blocked}`);
    }
  }
}

function resolvePaths(spec: ConfinementLaunchSpec): {
  readonly workspace: string;
  readonly scratchDir: string | undefined;
  readonly denied: readonly string[];
} {
  const { workspace, scratchDir, denied } = validateConfinementSpec(spec);
  const resolvedWorkspace = requireDirectory(workspace, "workspace directory");
  let resolvedScratch: string | undefined;
  if (scratchDir !== undefined) {
    resolvedScratch = requireDirectory(scratchDir, "scratchDir");
  }
  const allDenied = new Set<string>(denied);
  for (const entry of denied) {
    const real = tryRealpath(entry);
    if (real !== undefined) {
      allDenied.add(real);
    }
  }
  assertDisjoint(resolvedWorkspace, allDenied, "workspace");
  if (resolvedScratch !== undefined) {
    assertDisjoint(resolvedScratch, allDenied, "scratchDir");
  }
  return { workspace: resolvedWorkspace, scratchDir: resolvedScratch, denied: [...allDenied] };
}

function spawnWithBroker(
  cmd: readonly string[],
  options: {
    readonly workspace: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number | undefined;
    readonly input: string | undefined;
    readonly brokerPair: LinuxBrokerPair | undefined;
  },
) {
  if (options.input !== undefined) {
    return Bun.spawn([...cmd], {
      cwd: options.workspace,
      env: options.env,
      stdin: new Blob([options.input]),
      stdout: "pipe",
      stderr: "pipe",
      ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs, killSignal: "SIGKILL" as const }),
    });
  }
  let stdio: ["ignore", "pipe", "pipe"] | ["ignore", "pipe", "pipe", number] = ["ignore", "pipe", "pipe"];
  if (options.brokerPair !== undefined) {
    stdio = ["ignore", "pipe", "pipe", options.brokerPair.childFd];
  }
  if (options.timeoutMs !== undefined) {
    return Bun.spawn([...cmd], {
      cwd: options.workspace,
      env: options.env,
      stdio,
      timeout: options.timeoutMs,
      killSignal: "SIGKILL",
    });
  }
  return Bun.spawn([...cmd], { cwd: options.workspace, env: options.env, stdio });
}

function launchLinuxConfined(binary: string, spec: ConfinementLaunchSpec): ConfinedProcess {
  const { workspace, scratchDir, denied } = resolvePaths(spec);
  const shouldAttachBroker = spec.shouldAttachBroker === true;
  if (shouldAttachBroker && spec.stdin !== undefined) {
    throw new Error("Choose either broker messaging or plain input");
  }
  const env = buildSafeEnv(spec, workspace, shouldAttachBroker);
  const cmdArgs = buildBwrapArgs(spec, { workspace, scratchDir, denied, env });
  let brokerPair: LinuxBrokerPair | undefined;
  if (shouldAttachBroker) {
    brokerPair = createLinuxBrokerPair();
  }
  let child: ReturnType<typeof spawnWithBroker>;
  try {
    child = spawnWithBroker([binary, ...cmdArgs], {
      workspace,
      env,
      timeoutMs: spec.timeoutMs,
      input: spec.stdin,
      brokerPair,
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
    }),
    kill(): void {
      brokerPair?.channel.close();
      if (child.exitCode === null && child.signalCode === null) {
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

  async function verify(): Promise<ConfinementAvailability> {
    if (cachedBinary !== undefined) {
      return { available: true, backend: "linux-bwrap" };
    }
    const bwrap = resolveBinary(options.bwrapPath, "bwrap");
    if (bwrap !== undefined && (await probeBwrap(bwrap))) {
      cachedBinary = bwrap;
      return { available: true, backend: "linux-bwrap" };
    }
    return {
      available: false,
      reason: "no verified Linux bwrap confinement backend available",
    };
  }

  return {
    preflight: verify,

    async spawn(spec: ConfinementLaunchSpec): Promise<ConfinedProcess> {
      const availability = await verify();
      if (!availability.available) {
        throw new Error(`confinement_unavailable: ${availability.reason}`);
      }
      if (cachedBinary === undefined) {
        throw new Error("confinement_unavailable: missing confinement binary");
      }
      return launchLinuxConfined(cachedBinary, spec);
    },
  };
}

export type { LinuxConfinementOptions };
export { createLinuxConfinement };
