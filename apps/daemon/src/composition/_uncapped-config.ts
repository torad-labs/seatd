import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";

const SOCKET_PATH_BYTES = 108;

/** The config of a daemon that holds its own terminals, on a Linux host with the user bus the test names. */
export function configOf(options: {
  readonly rootDir: AbsolutePath;
  readonly isUncappedAllowed: boolean;
  readonly xdgRuntimeDir?: string | undefined;
  readonly dbusSessionBusAddress?: string | undefined;
  readonly fallbackRuntimeDir?: string | undefined;
}): DaemonConfig {
  const entries: [string, string][] = [
    ["SEATD_ROOT", options.rootDir],
    ["HOME", options.rootDir],
    ["SEATD_TERMINAL_HOLDER", "off"],
  ];
  if (options.isUncappedAllowed) {
    entries.push(["SEATD_ALLOW_UNCAPPED", "1"]);
  }
  if (options.xdgRuntimeDir !== undefined) {
    entries.push(["XDG_RUNTIME_DIR", options.xdgRuntimeDir]);
  }
  if (options.dbusSessionBusAddress !== undefined) {
    entries.push(["DBUS_SESSION_BUS_ADDRESS", options.dbusSessionBusAddress]);
  }
  return loadDaemonConfig({
    env: Object.fromEntries(entries),
    pid: process.pid,
    cwd: options.rootDir,
    execPath: process.execPath,
    hostMemoryBytes: undefined,
    serviceManager: { isManaged: false, ownVariables: [] },
    socketPathBytes: SOCKET_PATH_BYTES,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => options.fallbackRuntimeDir,
  });
}
