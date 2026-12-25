import {
  chooseRoot,
  describeRootRefusal,
  type ProofFinding,
  pathInRoot,
  settleRoot,
} from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  describeVariableConflict,
  readVariable,
  type VariableNames,
  type VariableValue,
} from "@seatd/protocol/variable-names";
import type { LogLevel } from "#adapters/json-logger/json-logger.adapter.ts";
import { ACCESS_SETTINGS } from "#features/access/access-settings.policy.ts";
import { DAEMON_SETTINGS } from "#features/daemon/daemon-settings.policy.ts";
import type { SeatLimits } from "#features/seats/seat.service.ts";
import { SEAT_SETTINGS } from "#features/seats/seat-settings.policy.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseRoleName, type RoleName } from "#kernel/principal.ts";
import type { Setting } from "#kernel/setting.ts";
import { isValidMemoryValue } from "./cap-size.policy.ts";
import { numberSettingOf } from "./setting-values.ts";

/*
 * The daemon's environment, read one setting at a time: each reader returns the value a setting
 * holds or throws naming the variable it was set under, so a malformed operator value stops the
 * daemon at start (`daemon-config.ts`). Each setting's names and default are declared by the block
 * that reads it, in its folder's `-settings.policy.ts`; how its value is checked is here.
 */

const MAX_SEATS_CEILING = 256;
const SCOPE_DEFAULTS = {
  tasksMax: 4096,
  oomScoreAdjust: 300,
  minimumOomScoreAdjust: -1000,
  stopTimeoutSeconds: 8,
};
/** An integer as the legacy's parser spells it: digits and an optional sign, and nothing else. */
const INTEGER_SPELLING = /^[+-]?\d+$/u;
/** Scope-stop retries and the survivor scan budget (`pty/Lifecycle.kt` scope-stop loop). */
const SCOPE_STOP_ATTEMPT_LIMIT = 5;
const SCOPE_STOP_RETRY_DELAY_MS = 2000;
/**
 * A scan that misses this budget leaves the survivors unknown, and every spawn is refused until one answers. A spawn
 * waits for the scan, so a slow user manager delays it and only one that does not answer refuses it. systemctl itself
 * gives up on a manager that has not answered in 25 s, so the budget is just past that. It stays inside the unit's
 * TimeoutStartSec of 45 s, since the daemon says it is ready only once the first scan has ended.
 */
const SURVIVOR_SCAN_TIMEOUT_MS = 30_000;
/** How often a seat whose screen changed sends the terminal holder a checkpoint (20-terminal-holder.md section 5). */
const CHECKPOINT_INTERVAL_MS = 30_000;

function maxSeatsOf(env: Env): number {
  const read = setting(env, SEAT_SETTINGS.maxSeats);
  if (read === undefined) {
    return SEAT_SETTINGS.maxSeats.defaultValue;
  }
  const { name, value: raw } = read;
  // The spelling is checked before conversion, as the legacy's integer parser does
  // (`Main.kt:718-725`): `Number` alone would accept "1e2", "0x40" and "64.0".
  if (!INTEGER_SPELLING.test(raw)) {
    throw new Error(`${name} must be an integer in 1..${MAX_SEATS_CEILING} (got '${raw}')`);
  }
  const parsed = Number(raw);
  if (parsed < 1 || parsed > MAX_SEATS_CEILING) {
    throw new Error(`${name} must be an integer in 1..${MAX_SEATS_CEILING} (got '${raw}')`);
  }
  return parsed;
}

function memoryValueOf(
  env: Env,
  memory: Setting<string>,
  options: { readonly isZeroAllowed: boolean },
): string {
  const read = setting(env, memory);
  const raw = read?.value ?? memory.defaultValue;
  if (!isValidMemoryValue(raw, options)) {
    throw new Error(
      `${read?.name ?? memory.current} must be a systemd memory value systemd itself accepts (4G, 512M, 1073741824, 4096B, 50%, infinity) — got '${raw}'`,
    );
  }
  return raw;
}

/** Why a role name was refused, as the operator reads it. */
function roleRefusalReason(
  kind: string,
):
  | "host, seat and attach already name principals"
  | "a role name is a lowercase letter, then up to 31 lowercase letters, digits and -" {
  if (kind === "reserved") {
    return "host, seat and attach already name principals";
  }
  return "a role name is a lowercase letter, then up to 31 lowercase letters, digits and -";
}

function absolute(raw: string, what: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`${what} must be an absolute path (got '${raw}')`);
  }
  return parsed.value;
}

export type Env = Readonly<Record<string, string | undefined>>;

/** A present, non-blank env value, trimmed; blank is absent (`Main.kt:741-744`). */
export function envValue(env: Env, key: string): string | undefined {
  const raw = env[key]?.trim();
  if (raw === "" || raw === undefined) {
    return undefined;
  }
  return raw;
}

/**
 * A setting read under all its names (18-names.md section 2): its value and the name it was set
 * under, or absent. Two names set to different values stop the daemon, naming both and neither value.
 */
export function setting(env: Env, names: VariableNames): VariableValue | undefined {
  const read = readVariable(env, names);
  if (!read.ok) {
    throw new Error(describeVariableConflict(read.error));
  }
  return read.value;
}

/** A file's path inside the root. */
export function rootFileIn(dir: AbsolutePath, name: string): AbsolutePath {
  return absolute(pathInRoot(dir, name), name);
}

/**
 * The root, by the rule every reader shares (18-names.md section 3): a named root, else `~/.torad`
 * when its host token is there, else the standard root. Whether the token is there is asked of the
 * caller, since the config does no I/O of its own.
 */
export function rootDirOf(env: Env, findLegacyProof: (path: string) => ProofFinding): AbsolutePath {
  const choice = chooseRoot(env);
  if (!choice.ok) {
    throw new Error(describeRootRefusal(choice.error));
  }
  if (choice.value.kind === "named") {
    return absolute(choice.value.root, "the daemon root");
  }
  const settled = settleRoot(choice.value, findLegacyProof(choice.value.legacyProof));
  if (!settled.ok) {
    throw new Error(describeRootRefusal(settled.error));
  }
  return absolute(settled.value, "the daemon root");
}

/**
 * Lexically canonical: absolute, no empty, `.` or `..` segments, and no colon — the trust
 * policy's own predicate (`server/Dispatch.kt:234-235`), applied here at startup so a malformed
 * override fails loudly instead of being silently discarded at spawn time. Existence is not
 * config's business: the directory is provisioned by the host installer and may not exist yet
 * at the instant systemd starts the daemon (`Main.kt:367-374`).
 */
export function isCanonicalAbsolute(raw: string): boolean {
  if (!raw.startsWith("/") || raw.includes(":")) {
    return false;
  }
  return raw
    .split("/")
    .slice(1)
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Built-in extensions are not selected by `SEATD_EXTENSIONS`. Name the first unsupported
 * entry and explain where claims moved for installations that still request them.
 */
export function refuseExtensions(env: Env): void {
  const read = setting(env, DAEMON_SETTINGS.extensions);
  if (read === undefined) {
    return;
  }
  const { name: variable, value: raw } = read;
  const name = raw.split(",")[0]?.trim() ?? "";
  if (name === "claims") {
    throw new Error(
      `${variable} names 'claims', which seatd no longer runs: claims moved to the gym, which asks seatd whose token a claim carries through identify; unset ${variable} (got '${raw}')`,
    );
  }
  throw new Error(
    `${variable} names '${name}', but extensions are built in, not configured by name (got '${raw}')`,
  );
}

/**
 * `SEATD_ROLES`: role names separated by commas, each a lowercase letter then up to 31
 * lowercase letters, digits and `-`, none of them `host`, `seat` or `attach`, and none twice.
 */
export function rolesOf(env: Env): readonly RoleName[] {
  const read = setting(env, ACCESS_SETTINGS.roles);
  if (read === undefined) {
    return ACCESS_SETTINGS.roles.defaultValue;
  }
  const { name: variable, value: raw } = read;
  const roles: RoleName[] = [];
  for (const entry of raw.split(",")) {
    const name = entry.trim();
    const role = parseRoleName(name);
    if (!role.ok) {
      const why = roleRefusalReason(role.error.kind);
      throw new Error(`${variable} names '${name}', which is not a role name: ${why} (got '${raw}')`);
    }
    if (roles.includes(role.value)) {
      throw new Error(`${variable} names '${name}' twice (got '${raw}')`);
    }
    roles.push(role.value);
  }
  return roles;
}

export function logLevelOf(env: Env): LogLevel {
  const read = setting(env, DAEMON_SETTINGS.logLevel);
  if (read === undefined) {
    return DAEMON_SETTINGS.logLevel.defaultValue;
  }
  const { name, value: raw } = read;
  if (raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  throw new Error(`${name} must be info, warn or error (got '${raw}')`);
}

/**
 * The seat limits: the seat count, how hard a scope is stopped, the memory each scope may use, and where a
 * spawn with no `workDir` runs. A memory value systemd would refuse stops the daemon here.
 */
export function seatLimitsOf(env: Env, options: { readonly cwd: string }): Omit<SeatLimits, "capCeilings"> {
  return {
    maxSeats: maxSeatsOf(env),
    scopeStops: {
      attemptLimit: numberSettingOf(env, {
        name: SEATD_VARIABLE.scopeStopAttempts.current,
        fallback: SCOPE_STOP_ATTEMPT_LIMIT,
      }),
      retryDelayMs: numberSettingOf(env, {
        name: SEATD_VARIABLE.scopeStopRetryMs.current,
        fallback: SCOPE_STOP_RETRY_DELAY_MS,
      }),
    },
    scopeLimits: {
      cpuQuota: envValue(env, SEATD_VARIABLE.seatCpuQuota.current) ?? "800%",
      tasksMax: numberSettingOf(env, {
        name: SEATD_VARIABLE.seatTasksMax.current,
        fallback: SCOPE_DEFAULTS.tasksMax,
      }),
      oomScoreAdjust: numberSettingOf(env, {
        name: SEATD_VARIABLE.seatOomScoreAdjust.current,
        fallback: SCOPE_DEFAULTS.oomScoreAdjust,
        minimum: SCOPE_DEFAULTS.minimumOomScoreAdjust,
      }),
      stopTimeoutSeconds: numberSettingOf(env, {
        name: SEATD_VARIABLE.scopeStopTimeoutSeconds.current,
        fallback: SCOPE_DEFAULTS.stopTimeoutSeconds,
      }),
      memoryHigh: memoryValueOf(env, SEAT_SETTINGS.memoryHigh, {
        isZeroAllowed: false,
      }),
      memoryMax: memoryValueOf(env, SEAT_SETTINGS.memoryMax, {
        isZeroAllowed: false,
      }),
      memorySwapMax: memoryValueOf(env, SEAT_SETTINGS.memorySwapMax, {
        isZeroAllowed: true,
      }),
    },
    survivorScanTimeoutMs: numberSettingOf(env, {
      name: SEATD_VARIABLE.survivorScanTimeoutMs.current,
      fallback: SURVIVOR_SCAN_TIMEOUT_MS,
    }),
    checkpointIntervalMs: numberSettingOf(env, {
      name: SEATD_VARIABLE.checkpointIntervalMs.current,
      fallback: CHECKPOINT_INTERVAL_MS,
    }),
    defaultWorkDir: absolute(options.cwd, "the daemon's working directory"),
  };
}

/** The ambient variables the daemon has, present and non-blank; an absent one stays absent. */
export function seatEnvOf(env: Env): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
