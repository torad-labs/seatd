import { type Env, envValue } from "./daemon-environment.ts";

/*
 * How the daemon reaches the user's systemd: the ways it gives a capped seat's `systemd-run`, and the
 * environment it gives systemd's own commands.
 */

/** How the daemon reaches the user's systemd, as `userRuntimeOf` works it out. */
interface UserRuntime {
  readonly userBus: UserBus;
  readonly systemdCommandEnv: Readonly<Record<string, string>> | undefined;
}

/** The daemon's own ways to the user's systemd, which a capped seat's `systemd-run` is given. */
export interface UserBus {
  readonly xdgRuntimeDir: string | undefined;
  readonly dbusSessionBusAddress: string | undefined;
}

/** Where `userRuntimeOf` looks for the user's runtime folder, and what the service manager set for the daemon alone. */
export interface UserRuntimeOptions {
  findUserRuntimeDir(): string | undefined;
  readonly managerVariables: readonly string[];
}

/**
 * How the daemon reaches the user's systemd. systemd's user commands find it through
 * `DBUS_SESSION_BUS_ADDRESS`, else through `XDG_RUNTIME_DIR`, and with neither they refuse to run, so
 * no seat could start in a scope. A daemon started outside a login session, by a test harness or a
 * cron job, often has neither, so it uses the folder systemd-logind made for its user, as the user's
 * own systemd does, and gives it to systemd's commands and to capped seats. With neither and no
 * such folder, nothing is added, and a capped spawn is refused naming both variables. systemd's commands
 * never inherit `managerVariables`, set for the daemon alone: a `systemctl` that inherits `NOTIFY_SOCKET`
 * reports its exit status to the daemon's own unit, which systemd refuses and logs once per command.
 */
export function userRuntimeOf(env: Env, options: UserRuntimeOptions): UserRuntime {
  const { findUserRuntimeDir, managerVariables } = options;
  const xdgRuntimeDir = envValue(env, "XDG_RUNTIME_DIR");
  const dbusSessionBusAddress = envValue(env, "DBUS_SESSION_BUS_ADDRESS");
  let found: string | undefined;
  if (xdgRuntimeDir === undefined && dbusSessionBusAddress === undefined) {
    found = findUserRuntimeDir();
  }
  let userBus: UserBus = { xdgRuntimeDir, dbusSessionBusAddress };
  if (found !== undefined) {
    userBus = { xdgRuntimeDir: found, dbusSessionBusAddress: undefined };
  }
  if (found === undefined && managerVariables.length === 0) {
    return { userBus, systemdCommandEnv: undefined };
  }
  const withheld = new Set(managerVariables);
  const inherited: (readonly [string, string])[] = [];
  for (const [key, present] of Object.entries(env)) {
    if (present !== undefined && !withheld.has(key)) {
      inherited.push([key, present]);
    }
  }
  if (found !== undefined) {
    inherited.push(["XDG_RUNTIME_DIR", found]);
  }
  return { userBus, systemdCommandEnv: Object.fromEntries(inherited) };
}
