/**
 * Pure K3 OS/container confinement and pre-connected broker channel contracts.
 * Platform implementations live under `linux/` and `darwin/` and are chosen in each app's composition root.
 */

/** Collects the deduplicated list of absolute paths denied to a confined child. */
function collectDeniedPaths(spec: Pick<ConfinementLaunchSpec, "deniedPaths" | "homeDir">): readonly string[] {
  const unique = new Set<string>();
  for (const entry of spec.deniedPaths) {
    unique.add(normalizeAbsolutePath(entry));
  }
  if (spec.homeDir !== undefined && spec.homeDir.length > 0) {
    const home = normalizeAbsolutePath(spec.homeDir);
    for (const sub of DEFAULT_DENIED_HOME_SUBDIRS) {
      unique.add(`${home}/${sub}`);
    }
  }
  return [...unique];
}

export type ConfinementBackendKind = "linux-bwrap" | "darwin-sandbox-exec";

export type ConfinementAvailability =
  | { readonly available: true; readonly backend: ConfinementBackendKind }
  | { readonly available: false; readonly reason: string };

export interface ConfinementLaunchSpec {
  /** Executable and arguments to run inside the confined OS boundary. */
  readonly argv: readonly string[];
  /** Fresh disposable writable workspace directory exposed to the confined child as its cwd and HOME. */
  readonly workspace: string;
  /** Absolute paths that the confined child must not stat, read, write, or connect to. */
  readonly deniedPaths: readonly string[];
  /** Optional host paths exposed read-only inside the confined boundary (with deniedPaths still masked). */
  readonly readOnlyPaths?: readonly string[];
  /** Optional host home directory whose credential subdirectories must be excluded. */
  readonly homeDir?: string;
  /** Explicit minimal child environment variables; ambient host variables are never inherited. */
  readonly env?: Readonly<Record<string, string>>;
  /** Wall-clock timeout in milliseconds; the confined child is terminated on expiry. */
  readonly timeoutMs?: number;
  /** One bounded input record for a plain executable. No broker fd is inherited in this mode. */
  readonly stdin?: string;
  /** When true, attach a pre-connected AF_UNIX socketpair passed as SEATD_BROKER_FD. */
  readonly shouldAttachBroker?: boolean;
}

export interface BrokerChannel {
  /** Whether the host end has been closed. */
  readonly isClosed: boolean;
  /** Reads the next bytes from the host end; resolves to null on EOF or close. */
  read(): Promise<Uint8Array | null>;
  /** Writes UTF-8 text or raw bytes to the host end. */
  write(chunk: Uint8Array | string): Promise<void>;
  /** Immediately severs and closes the host end. Idempotent. */
  close(): void;
}

export interface ConfinedProcess {
  readonly pid: number;
  readonly backend: ConfinementBackendKind;
  readonly broker?: BrokerChannel;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

export interface ConfinementBackend {
  /**
   * Fail-closed pre-flight check verifying OS confinement actually enforces boundaries on this host.
   * Never reports available when confinement cannot be enforced.
   */
  preflight(): Promise<ConfinementAvailability>;
  /**
   * Launches an untrusted child inside the verified OS confinement boundary.
   * Throws an explicit error when confinement is unavailable or the launch spec violates invariants.
   */
  spawn(spec: ConfinementLaunchSpec): Promise<ConfinedProcess>;
}

/** Standard user credential directories and files excluded from every K3 confined child. */
export const DEFAULT_DENIED_HOME_SUBDIRS: readonly string[] = [
  ".claude",
  ".codex",
  ".gemini",
  ".splice",
  ".ssh",
  ".config",
  ".gnupg",
  ".aws",
  ".netrc",
  ".npmrc",
  ".docker",
  ".kube",
  ".seatd-pipes",
  "Library/Keychains",
];

/** Normalizes a POSIX absolute path by resolving `.` and `..` segments and collapsing redundant slashes. */
export function normalizeAbsolutePath(raw: string): string {
  if (!raw.startsWith("/")) {
    throw new Error(`Expected an absolute path: ${raw}`);
  }
  const parts: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") {
      // Skip empty and current-dir segments.
    } else if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join("/")}`;
}

/** Reports whether `candidate` is equal to `parent` or strictly inside `parent`. */
export function isPathWithin(candidate: string, parent: string): boolean {
  const normalizedCandidate = normalizeAbsolutePath(candidate);
  const normalizedParent = normalizeAbsolutePath(parent);
  if (normalizedParent === "/") {
    return true;
  }
  return normalizedCandidate === normalizedParent || normalizedCandidate.startsWith(`${normalizedParent}/`);
}

/** Validates basic K3 confinement launch invariants before invoking any OS backend. */
export function validateConfinementSpec(spec: ConfinementLaunchSpec): {
  readonly workspace: string;
  readonly denied: readonly string[];
} {
  if (spec.argv.length === 0 || spec.argv[0] === undefined || spec.argv[0].length === 0) {
    throw new Error("confinement_invalid_spec: argv must not be empty");
  }
  const workspace = normalizeAbsolutePath(spec.workspace);
  if (workspace === "/") {
    throw new Error("confinement_invalid_spec: workspace must not be /");
  }
  const denied = collectDeniedPaths(spec);
  for (const blocked of denied) {
    if (isPathWithin(workspace, blocked) || isPathWithin(blocked, workspace)) {
      throw new Error(`confinement_invalid_spec: workspace overlaps denied path ${blocked}`);
    }
  }
  return { workspace, denied };
}
