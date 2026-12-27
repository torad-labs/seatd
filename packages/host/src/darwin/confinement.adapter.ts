import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import {
  type ConfinedProcess,
  type ConfinementAvailability,
  type ConfinementBackend,
  type ConfinementLaunchSpec,
  isPathWithin,
  normalizeAbsolutePath,
  validateConfinementSpec,
} from "../confinement.port.ts";
import { BROKER_FD_VARIABLE } from "../scope-variables.ts";
import { createDarwinBrokerPair, type DarwinBrokerPair } from "./broker-channel.adapter.ts";
import { trackDarwinProcessTree } from "./process-tree.adapter.ts";

interface DarwinConfinementOptions {
  /** Override path to `sandbox-exec`; set to empty string to disable. */
  readonly sandboxExecPath?: string;
}

const DEFAULT_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DARWIN_PERL = "/usr/bin/perl";
const SETPGID_EXEC = "use POSIX qw(setpgid); setpgid(0, 0); exec { $ARGV[0] } @ARGV or exit 127;";
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const PREFLIGHT_TIMEOUT_MS = 5000;
const UNSAFE_SBPL = /["\\\r\n\0]/u;

function sbplQuote(path: string): string {
  if (UNSAFE_SBPL.test(path)) {
    throw new Error(`confinement_invalid_spec: unsafe character in sandbox path: ${path}`);
  }
  return `"${path}"`;
}

function expandPathVariants(paths: readonly string[]): readonly string[] {
  const expanded = new Set<string>();
  for (const raw of paths) {
    const normalized = normalizeAbsolutePath(raw);
    expanded.add(normalized);
    if (existsSync(normalized)) {
      expanded.add(realpathSync(normalized));
    }
    if (normalized.startsWith("/tmp/") || normalized === "/tmp") {
      expanded.add(`/private${normalized}`);
    }
    if (normalized.startsWith("/var/") || normalized === "/var") {
      expanded.add(`/private${normalized}`);
    }
  }
  return [...expanded];
}

function buildSeatbeltProfile(input: {
  readonly writableDirs: readonly string[];
  readonly deniedPaths: readonly string[];
}): string {
  const writableFilters = expandPathVariants(input.writableDirs)
    .map((dir) => `(subpath ${sbplQuote(dir)})`)
    .join(" ");
  const deniedFilters = expandPathVariants(input.deniedPaths)
    .map((entry) => `(subpath ${sbplQuote(entry)})`)
    .join(" ");

  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny signal)",
    "(allow signal (target self))",
    "(allow signal (target same-sandbox))",
    "(deny network-outbound (remote ip))",
    "(deny network-inbound)",
    "(deny network-bind)",
    "(deny network-outbound (remote unix-socket))",
    `(allow network-outbound (remote unix-socket ${writableFilters}))`,
    "(deny file-write*)",
    `(allow file-write* ${writableFilters} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper"))`,
  ];
  if (deniedFilters.length > 0) {
    lines.push(`(deny file-read* ${deniedFilters})`);
    lines.push(`(deny file-write* ${deniedFilters})`);
  }
  return lines.join("\n");
}

function buildSafeEnv(
  spec: ConfinementLaunchSpec,
  options: { readonly workspace: string; readonly scratchDir: string; readonly shouldAttachBroker: boolean },
): Record<string, string> {
  const entries: [string, string][] = [
    ["PATH", DEFAULT_PATH],
    ["HOME", options.workspace],
    ["TMPDIR", options.scratchDir],
  ];
  if (spec.env !== undefined) {
    for (const [key, value] of Object.entries(spec.env)) {
      if (key !== BROKER_FD_VARIABLE) {
        entries.push([key, value]);
      }
    }
  }
  if (options.shouldAttachBroker) {
    entries.push([BROKER_FD_VARIABLE, "3"]);
  }
  return Object.fromEntries(entries);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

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

function assertDisjoint(path: string, label: string, denied: readonly string[]): void {
  for (const blocked of denied) {
    if (isPathWithin(path, blocked) || isPathWithin(blocked, path)) {
      throw new Error(`confinement_invalid_spec: resolved ${label} overlaps denied path ${blocked}`);
    }
  }
}

function resolveDarwinPaths(spec: ConfinementLaunchSpec): {
  readonly workspace: string;
  readonly scratchDir: string;
  readonly hasOwnedScratch: boolean;
  readonly denied: readonly string[];
} {
  if (spec.homeDir === undefined || spec.homeDir.length === 0) {
    throw new Error("confinement_invalid_spec: homeDir is required on macOS to deny user credentials");
  }
  const { workspace, scratchDir: validatedScratch, denied } = validateConfinementSpec(spec);
  if (!(existsSync(workspace) && lstatSync(workspace).isDirectory())) {
    throw new Error(`confinement_invalid_spec: workspace directory does not exist: ${workspace}`);
  }
  const resolvedWorkspace = realpathSync(workspace);
  const expandedDenied = expandPathVariants(denied);
  assertDisjoint(resolvedWorkspace, "workspace", expandedDenied);
  const hasOwnedScratch = validatedScratch === undefined;
  const scratchDir = validatedScratch ?? mkdtempSync("/tmp/seatd-k3-scratch-");
  if (!existsSync(scratchDir)) {
    mkdirSync(scratchDir, { recursive: true });
  }
  const resolvedScratch = realpathSync(scratchDir);
  if (resolvedScratch === "/" || (!hasOwnedScratch && isPathWithin(resolvedScratch, resolvedWorkspace))) {
    throw new Error("confinement_invalid_spec: scratchDir must be a non-root path outside workspace");
  }
  assertDisjoint(resolvedScratch, "scratchDir", expandedDenied);
  return {
    workspace: resolvedWorkspace,
    scratchDir: resolvedScratch,
    hasOwnedScratch,
    denied: expandedDenied,
  };
}

function spawnSandbox(
  cmd: readonly string[],
  options: {
    readonly workspace: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number | undefined;
    readonly input: string | undefined;
    readonly brokerPair: DarwinBrokerPair | undefined;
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

function launchDarwinConfined(binary: string, spec: ConfinementLaunchSpec): ConfinedProcess {
  const { workspace, scratchDir, hasOwnedScratch, denied } = resolveDarwinPaths(spec);
  const profile = buildSeatbeltProfile({ writableDirs: [workspace, scratchDir], deniedPaths: denied });
  const shouldAttachBroker = spec.shouldAttachBroker === true;
  if (shouldAttachBroker && spec.stdin !== undefined) {
    throw new Error("Choose either broker messaging or plain input");
  }
  const env = buildSafeEnv(spec, { workspace, scratchDir, shouldAttachBroker });
  let brokerPair: DarwinBrokerPair | undefined;
  if (shouldAttachBroker) {
    brokerPair = createDarwinBrokerPair();
  }
  const hasOwnProcessGroup = existsSync(DARWIN_PERL);
  let innerCmd: readonly string[] = spec.argv;
  if (hasOwnProcessGroup) {
    innerCmd = [DARWIN_PERL, "-e", SETPGID_EXEC, "--", ...spec.argv];
  }
  const launchCmd = [binary, "-p", profile, ...innerCmd];
  let child: ReturnType<typeof spawnSandbox>;
  try {
    child = spawnSandbox(launchCmd, {
      workspace,
      env,
      timeoutMs: spec.timeoutMs,
      input: spec.stdin,
      brokerPair,
    });
  } catch (error) {
    brokerPair?.closeChildFd();
    brokerPair?.channel.close();
    if (hasOwnedScratch) {
      rmSync(scratchDir, { recursive: true, force: true });
    }
    throw error;
  }
  brokerPair?.closeChildFd();
  const tracker = trackDarwinProcessTree(child.pid, { hasOwnProcessGroup });
  return {
    pid: child.pid,
    backend: "darwin-sandbox-exec",
    ...(brokerPair !== undefined && { broker: brokerPair.channel }),
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited.finally(() => {
      brokerPair?.channel.close();
      tracker.killAll();
      if (hasOwnedScratch) {
        rmSync(scratchDir, { recursive: true, force: true });
      }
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
      return launchDarwinConfined(binary, spec);
    },
  };
}

export type { DarwinConfinementOptions };
export { createDarwinConfinement };
