import type { ServiceManager } from "@seatd/host/host-service.port";
import type { ProofFinding } from "@seatd/protocol/root-folder";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";

/*
 * What the daemon config's tests share: the config loaded over an environment the test writes out,
 * with the filesystem's two looks, at the legacy root's host token and at the user's runtime
 * folder, as the one thing faked.
 */

const DEFAULT_ENTRIES: readonly EnvEntry[] = [["HOME", "/home/tester"]];
/** A daemon no service manager runs, as a developer starts one by hand. */
const UNMANAGED: ServiceManager = { isManaged: false, ownVariables: [] };

function entriesOrHome(entries: readonly EnvEntry[]): readonly EnvEntry[] {
  if (entries.length === 0) {
    return DEFAULT_ENTRIES;
  }
  return entries;
}

/** An environment variable and its value, or `undefined` for one the daemon does not have. */
export type EnvEntry = readonly [string, string | undefined];

/** The user's runtime folder as the host has it, and how many times the daemon looked for it. */
export interface RuntimeOptions {
  readonly found: string | undefined;
  /** The service manager that runs the daemon; absent, none does. */
  readonly serviceManager?: ServiceManager;
  /** The longest socket path the host binds; absent, the config bounds no name by it. */
  readonly socketPathBytes?: number;
  readonly looks?: { count: number };
}

/** The config the daemon loads where the runtime folder was looked for, and how often it was. */
export interface FoundRuntime {
  readonly config: DaemonConfig;
  readonly looks: number;
}

/** The pid the daemon is told it runs as. */
export const DAEMON_PID = 4242;

/** The seats a daemon holds when it is told nothing. */
export const DEFAULT_SEATS = 64;

/** The most seats a daemon may be told to hold. */
export const SEATS_CEILING = 256;

/** The memory the host is told it has, so a setting that is a share of it has a size: 64 GiB. */
export const HOST_MEMORY_BYTES = 68_719_476_736;

/** Optional defaults for actual programs: claude, codex and openclaw. */
export const BUILT_IN_PROFILES = 3;

export function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

/**
 * The config over an environment, with the legacy root's host token found as `finding` says and
 * each path looked at kept in `asked`, and the user's runtime folder as `runtime` says. The looks
 * are the filesystem's, so they are the one thing faked.
 */
export function loadWith(
  proof: { readonly finding: ProofFinding; readonly asked?: string[] },
  entries: readonly EnvEntry[],
  runtime: RuntimeOptions = { found: undefined },
): DaemonConfig {
  return loadDaemonConfig({
    env: Object.fromEntries(entriesOrHome(entries)),
    pid: DAEMON_PID,
    cwd: "/work",
    execPath: "/opt/seatd/bin/seatd",
    hostMemoryBytes: HOST_MEMORY_BYTES,
    serviceManager: runtime.serviceManager ?? UNMANAGED,
    socketPathBytes: runtime.socketPathBytes,
    findLegacyProof: (path: string): ProofFinding => {
      proof.asked?.push(path);
      return proof.finding;
    },
    findUserRuntimeDir: (): string | undefined => {
      if (runtime.looks !== undefined) {
        runtime.looks.count += 1;
      }
      return runtime.found;
    },
  });
}

/** The config on a machine where no daemon ever ran in `~/.torad`. */
export function load(...entries: readonly EnvEntry[]): DaemonConfig {
  return loadWith({ finding: { kind: "none" } }, entries);
}

/** The config of a daemon the service manager `serviceManager` runs. */
export function loadManaged(serviceManager: ServiceManager, ...entries: readonly EnvEntry[]): DaemonConfig {
  return loadWith({ finding: { kind: "none" } }, entries, { found: undefined, serviceManager });
}

/** The config of a daemon on a host that binds socket paths of at most `socketPathBytes`. */
export function loadOnHost(socketPathBytes: number, ...entries: readonly EnvEntry[]): DaemonConfig {
  return loadWith({ finding: { kind: "none" } }, entries, { found: undefined, socketPathBytes });
}

/** Why the daemon refuses to start on an environment; a start it accepts fails the test. */
export function refusalOf(...entries: readonly EnvEntry[]): string {
  try {
    load(...entries);
  } catch (refusal) {
    if (refusal instanceof Error) {
      return refusal.message;
    }
    return String(refusal);
  }
  throw new Error("the daemon started on an environment it should refuse");
}

/** The config over an environment, on a host where the user's runtime folder is `found`. */
export function loadFinding(found: string | undefined, ...entries: readonly EnvEntry[]): FoundRuntime {
  const looks = { count: 0 };
  const config = loadWith({ finding: { kind: "none" } }, entries, { found, looks });
  return { config, looks: looks.count };
}
