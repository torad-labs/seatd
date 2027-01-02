import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { resolvedProgram } from "../confined-program.ts";
import {
  type ConfinedProcess,
  type ConfinementAvailability,
  type ConfinementBackend,
  type ConfinementLaunchSpec,
  validateConfinementSpec,
} from "../confinement.port.ts";
import { assertDisjoint, buildSafeEnv, shellQuote } from "../confinement-launch.ts";
import type { PipeLauncher } from "../piped-launch.ts";
import type { BrokerPair } from "../posix/broker-channel.ts";
import { spawnWithBroker } from "../posix/confined-spawn.ts";
import { createDarwinBrokerPair } from "./broker-channel.adapter.ts";
import { expandPathVariants } from "./confinement-paths.adapter.ts";
import { trackDarwinProcessTree } from "./process-tree.adapter.ts";
import { buildSeatbeltProfile } from "./seatbelt-profile.ts";

interface DarwinConfinementOptions {
  /** Override path to `sandbox-exec`; set to empty string to disable. */
  readonly sandboxExecPath?: string;
  /** The pipe each sandbox is started through. Without one it is started directly. */
  readonly launcher?: PipeLauncher;
}

type LaunchOptions = Pick<DarwinConfinementOptions, "launcher"> & { readonly binary: string };

const DEFAULT_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DARWIN_PERL = "/usr/bin/perl";
const SETPGID_EXEC = "use POSIX qw(setpgid); setpgid(0, 0); exec { $ARGV[0] } @ARGV or exit 127;";
const PREFLIGHT_TIMEOUT_MS = 5000;

async function probeSandboxExec(binary: string): Promise<boolean> {
  const probeDir = mkdtempSync("/tmp/seatd-k3-preflight-");
  const secretDir = `${probeDir}/secret`;
  const workspace = `${probeDir}/ws`;
  try {
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const profile = buildSeatbeltProfile({
      writableDirs: [workspace],
      deniedPaths: [secretDir],
    });
    const probeCmd = `! /bin/ls ${shellQuote(secretDir)} >/dev/null 2>&1 && test -w ${shellQuote(workspace)}`;
    const proc = Bun.spawn([binary, "-p", profile, "/bin/sh", "-c", probeCmd], {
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

function resolveDarwinPaths(
  spec: ConfinementLaunchSpec,
  scratchPath: string,
): {
  readonly workspace: string;
  readonly scratchDir: string;
  readonly denied: readonly string[];
} {
  if (spec.homeDir === undefined || spec.homeDir.length === 0) {
    throw new Error("confinement_invalid_spec: homeDir is required on macOS to deny user credentials");
  }
  const { workspace, denied } = validateConfinementSpec(spec);
  if (!(existsSync(workspace) && lstatSync(workspace).isDirectory())) {
    throw new Error(`confinement_invalid_spec: workspace directory does not exist: ${workspace}`);
  }
  const resolvedWorkspace = realpathSync(workspace);
  const expandedDenied = expandPathVariants(denied);
  assertDisjoint({ path: resolvedWorkspace, label: "workspace" }, expandedDenied);
  const resolvedScratch = realpathSync(scratchPath);
  assertDisjoint({ path: resolvedScratch, label: "scratchDir" }, expandedDenied);
  return {
    workspace: resolvedWorkspace,
    scratchDir: resolvedScratch,
    denied: expandedDenied,
  };
}

function launchInScratch(
  spec: ConfinementLaunchSpec,
  options: LaunchOptions & { readonly scratchPath: string },
): ConfinedProcess {
  const { launcher } = options;
  // What this launch and others before it wrote is in the pipe's journals, and no confined program's to read.
  const journals = [...(launcher?.folders ?? [])];
  if (launcher?.journals !== undefined) {
    journals.push(launcher.journals);
  }
  const { workspace, scratchDir, denied } = resolveDarwinPaths(
    { ...spec, deniedPaths: [...spec.deniedPaths, ...journals] },
    options.scratchPath,
  );
  const profile = buildSeatbeltProfile({ writableDirs: [workspace, scratchDir], deniedPaths: denied });
  const env = buildSafeEnv(spec, { workspace, tmpDir: scratchDir });
  let brokerPair: BrokerPair | undefined;
  if (spec.shouldAttachBroker === true) {
    brokerPair = createDarwinBrokerPair();
  }
  // A launcher leads a group of its own, and the sandbox is in it.
  const isGroupLeader = launcher === undefined && existsSync(DARWIN_PERL);
  const [program = "", ...programArgs] = spec.argv;
  let innerCmd: readonly string[] = [resolvedProgram(program, env.PATH), ...programArgs];
  if (isGroupLeader) {
    innerCmd = [DARWIN_PERL, "-e", SETPGID_EXEC, "--", ...innerCmd];
  }
  const launchCmd = [options.binary, "-p", profile, ...innerCmd];
  let child: ReturnType<typeof spawnWithBroker>;
  try {
    child = spawnWithBroker(launchCmd, {
      workspace,
      env,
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
  const tracker = trackDarwinProcessTree(child.pid, {
    hasOwnProcessGroup: isGroupLeader || launcher !== undefined,
  });
  return {
    pid: child.pid,
    backend: "darwin-sandbox-exec",
    ...(brokerPair !== undefined && { broker: brokerPair.channel }),
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited.finally(() => {
      brokerPair?.channel.close();
      tracker.killAll();
      rmSync(options.scratchPath, { recursive: true, force: true });
    }),
    kill(): void {
      brokerPair?.channel.close();
      tracker.killAll();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    },
  };
}

/** Launches with a scratch folder of its own, which goes when the launch fails or ends. */
function launchDarwinConfined(options: LaunchOptions, spec: ConfinementLaunchSpec): ConfinedProcess {
  const scratchPath = mkdtempSync("/tmp/seatd-k3-scratch-");
  try {
    return launchInScratch(spec, { ...options, scratchPath });
  } catch (error) {
    rmSync(scratchPath, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Real macOS K3 OS confinement adapter using Seatbelt (`sandbox-exec`) with fail-closed preflight
 * and pre-connected `SEATD_BROKER_FD` socketpair injection.
 */
function createDarwinConfinement(options: DarwinConfinementOptions = {}): ConfinementBackend {
  const binary = options.sandboxExecPath ?? DEFAULT_SANDBOX_EXEC;
  let verified: boolean | undefined;

  async function verify(): Promise<ConfinementAvailability> {
    if (verified === true) {
      return { available: true, backend: "darwin-sandbox-exec" };
    }
    if (binary.length === 0 || !existsSync(binary)) {
      return { available: false, reason: "sandbox-exec binary not found" };
    }
    if (await probeSandboxExec(binary)) {
      verified = true;
      return { available: true, backend: "darwin-sandbox-exec" };
    }
    return { available: false, reason: "sandbox-exec preflight failed to enforce file denial" };
  }

  return {
    preflight: verify,

    async spawn(spec: ConfinementLaunchSpec): Promise<ConfinedProcess> {
      const availability = await verify();
      if (!availability.available) {
        throw new Error(`confinement_unavailable: ${availability.reason}`);
      }
      return launchDarwinConfined({ ...options, binary }, spec);
    },
  };
}

export { createDarwinConfinement };
