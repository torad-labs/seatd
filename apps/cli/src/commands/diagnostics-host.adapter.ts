import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { isUnitInstalled, systemctlFolders, systemctlIn } from "../adapters/systemd/user-units.adapter.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import { type InstalledServices, SERVICE_FILES } from "../cli/doctor-remediation.policy.ts";
import { hostPlatform, hostPlatformName, translationFacts } from "../composition/platform.ts";

/*
 * What `version` and `doctor` read of the host they run on: its platform, Bun, the source's commit, and whether the
 * user's systemd can be reached, which a Linux seat's scope is started through (`systemd-run --user`, the daemon's
 * seat-scopes.adapter.ts). Each read is the host's; the checks that judge them are in diagnostics-checks.service.ts.
 */

/** Where systemd-logind makes each user's runtime folder, and the user manager's private socket inside it. */
const USER_RUNTIME_PARENT = "/run/user";
const MANAGER_SOCKET = "systemd/private";
/** The folders only root can write, where the daemon looks for systemd-run (seat-scopes.adapter.ts). */
const SYSTEMD_RUN_PATH = "/usr/bin:/bin:/usr/local/bin";
const GIT_TIMEOUT_MS = 2000;

/** How long a probe waits for a socket to accept: a live one accepts at once, so doctor stays fast. */
const CONNECT_TIMEOUT_MS = 250;
/** The bus address's form for a socket path, the only form probed; any other is taken at its word. */
const UNIX_PATH_ADDRESS = /(?:^|;)unix:(?:[^;]*,)?path=(?<path>[^,;]+)/u;
const UNREACHABLE_SOCKET_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ENOTSOCK",
  "EINVAL",
  "ECONNRESET",
  "EPIPE",
]);
const MISSING_GIT_OR_SOURCE_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function isUnreachableSocketError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code !== undefined && UNREACHABLE_SOCKET_CODES.has(code);
}

function isMissingGitOrSourceError(error: unknown): boolean {
  if (error instanceof TypeError) {
    return true;
  }
  const code = errorCodeOf(error);
  return code !== undefined && MISSING_GIT_OR_SOURCE_CODES.has(code);
}

/**
 * Whether something accepts a connection at the Unix socket `path` within a moment. A socket file nobody listens on
 * is refused, and a path with nothing at it is not found: both are not answering.
 */
async function isAnsweringAt(path: string): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), CONNECT_TIMEOUT_MS);
  try {
    const socket = await Bun.connect({
      unix: path,
      socket: { data: (): void => undefined, error: (): void => resolve(false) },
    });
    socket.end();
    resolve(true);
  } catch (error: unknown) {
    if (isUnreachableSocketError(error)) {
      resolve(false);
    } else {
      clearTimeout(timer);
      throw error;
    }
  }
  const isAnswering = await promise;
  clearTimeout(timer);
  return isAnswering;
}

/** The socket path a session bus address names, or undefined for an address of another kind. */
function busSocketOf(address: string): string | undefined {
  return UNIX_PATH_ADDRESS.exec(address)?.groups?.path;
}

/** The session bus at `address`: answering when its socket accepts, or an address of a kind not probed here. */
async function busAt(address: string): Promise<UserBus> {
  const socket = busSocketOf(address);
  if (socket === undefined) {
    return { kind: "reachable", via: `DBUS_SESSION_BUS_ADDRESS (${address})` };
  }
  if (await isAnsweringAt(socket)) {
    return { kind: "reachable", via: `the session bus at ${socket}` };
  }
  return { kind: "unreachable", reason: `no session bus answers at ${socket} (DBUS_SESSION_BUS_ADDRESS)` };
}

/** Where a Mac's per-user launch agents are installed, under the home folder (docs/deployment.md). */
const LAUNCH_AGENTS = "Library/LaunchAgents";

/** Whether the user manager knows both units; undefined when there is no systemctl or it could not ask. */
async function userUnitsOf(env: Environment): Promise<InstalledServices | undefined> {
  const program = systemctlIn(systemctlFolders({ env }));
  if (program === undefined) {
    return undefined;
  }
  const [isHolderInstalled, isDaemonInstalled] = await Promise.all([
    isUnitInstalled(program, { unit: SERVICE_FILES.linux.holder, env }),
    isUnitInstalled(program, { unit: SERVICE_FILES.linux.daemon, env }),
  ]);
  if (isHolderInstalled === undefined || isDaemonInstalled === undefined) {
    return undefined;
  }
  return { isHolderInstalled, isDaemonInstalled };
}

/** The runtime's names of the host, as `version --json` gives them. */
interface HostFacts {
  readonly platform: string;
  readonly arch: string;
  readonly bun: string;
}

/** How the user's systemd looked: unreachable with why, reachable, or not this platform's to have. */
type UserBus =
  | { readonly kind: "notLinux" }
  | { readonly kind: "noSystemdRun" }
  | { readonly kind: "unreachable"; readonly reason: string }
  | { readonly kind: "reachable"; readonly via: string };

/** Whether both launch agents are in the home folder's LaunchAgents; undefined without an absolute HOME. */
export async function launchAgentsIn(home: string | undefined): Promise<InstalledServices | undefined> {
  if (home === undefined || !home.startsWith("/")) {
    return undefined;
  }
  const folder = `${home}/${LAUNCH_AGENTS}`;
  const [isHolderInstalled, isDaemonInstalled] = await Promise.all([
    Bun.file(`${folder}/${SERVICE_FILES.darwin.holder}`).exists(),
    Bun.file(`${folder}/${SERVICE_FILES.darwin.daemon}`).exists(),
  ]);
  return { isHolderInstalled, isDaemonInstalled };
}

export function hostFacts(): HostFacts {
  return { platform: hostPlatformName(), arch: process.arch, bun: Bun.version };
}

/**
 * The seatd programs of this user, other than this one, `processes` shows translated, by pid. macOS names a program
 * started through a link by the link's target, so an installed daemon, holder and launcher all read `seatd`.
 */
export function translatedSeatdsIn(processes: ProcessFacts): readonly number[] {
  const pids = processes.ofUser();
  if (pids.kind !== "known") {
    return [];
  }
  return pids.value.filter((pid) => {
    if (pid === process.pid || processes.isTranslated?.(pid) !== true) {
      return false;
    }
    const fact = processes.fact(pid);
    return fact.kind === "known" && fact.value.command.startsWith("seatd");
  });
}

/** What Rosetta 2 translates of seatd on this host: this program, and which others that run. Nothing off a Mac. */
export function translatedHere(): { readonly isOwn: boolean; readonly running: readonly number[] } {
  const processes = translationFacts();
  if (processes?.isTranslated === undefined) {
    return { isOwn: false, running: [] };
  }
  return { isOwn: processes.isTranslated(process.pid), running: translatedSeatdsIn(processes) };
}

/** The commit this source tree is at, when the CLI runs from a git checkout with git on PATH; undefined otherwise. */
export function sourceCommit(): string | undefined {
  const sourceDir = Bun.fileURLToPath(new URL(".", import.meta.url));
  try {
    const git = Bun.spawnSync(["git", "-C", sourceDir, "rev-parse", "--short", "HEAD"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: GIT_TIMEOUT_MS,
    });
    const commit = git.stdout.toString().trim();
    if (git.exitCode === 0 && commit !== "") {
      return commit;
    }
    return undefined;
  } catch (error: unknown) {
    if (isMissingGitOrSourceError(error)) {
      // No git on PATH, or a compiled program whose source folder is not on disk: the commit is not known.
      return undefined;
    }
    throw error;
  }
}

/**
 * Which of the holder's and the daemon's services are installed for this host's service manager, so doctor names a
 * start command only for one that is there; undefined where it cannot tell, or on a host with neither manager.
 */
export function installedServices(env: Environment): Promise<InstalledServices | undefined> {
  const platform = hostPlatform();
  if (platform === "darwin") {
    return launchAgentsIn(env.HOME);
  }
  if (platform === "linux") {
    return userUnitsOf(env);
  }
  return Promise.resolve(undefined);
}

/**
 * Whether a holder answers at `path`: something accepts a connection there. Its handshake is the daemon's to make.
 */
export function holderAnswers(path: string): Promise<boolean> {
  return isAnsweringAt(path);
}

/**
 * The user's systemd as `systemd-run --user` finds it: through XDG_RUNTIME_DIR's manager socket when that is set,
 * else the bus address, else the folder systemd-logind made for the user, which the daemon falls back to too
 * (daemon-environment.ts, userRuntimeOf).
 */
export async function userBus(env: Environment): Promise<UserBus> {
  if (hostPlatform() !== "linux") {
    return { kind: "notLinux" };
  }
  // The option is spelled PATH, which the naming rule reads as a property name.
  if (Bun.which("systemd-run", Object.fromEntries([["PATH", SYSTEMD_RUN_PATH]])) === null) {
    return { kind: "noSystemdRun" };
  }
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (runtimeDir !== undefined && runtimeDir !== "") {
    const socket = `${runtimeDir}/${MANAGER_SOCKET}`;
    if (await isAnsweringAt(socket)) {
      return { kind: "reachable", via: socket };
    }
    return { kind: "unreachable", reason: `no user manager answers at ${socket}` };
  }
  const busAddress = env.DBUS_SESSION_BUS_ADDRESS;
  if (busAddress !== undefined && busAddress !== "") {
    return busAt(busAddress);
  }
  const fallback = `${USER_RUNTIME_PARENT}/${process.getuid?.() ?? ""}/${MANAGER_SOCKET}`;
  if (await isAnsweringAt(fallback)) {
    return { kind: "reachable", via: fallback };
  }
  return {
    kind: "unreachable",
    reason: `XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS are unset and no user manager answers at ${fallback}`,
  };
}
