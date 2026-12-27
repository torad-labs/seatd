import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { GROUP_SETTINGS } from "#features/groups/groups-settings.policy.ts";
import type { ScopeLimits } from "#features/seats/seat-scopes.port.ts";
import { SEAT_SETTINGS } from "#features/seats/seat-settings.policy.ts";
import { type CapCeiling, type CapCeilings, DEFAULT_WEIGHT, MAX_WEIGHT } from "#kernel/seat-caps.ts";
import type { Setting } from "#kernel/setting.ts";
import { memoryValueBytes } from "./cap-size.policy.ts";
import { type Env, setting } from "./daemon-environment.ts";

/*
 * The most a caller may ask of each cap (28-seat-groups.md). A seat's ceilings are the caps every seat runs under, so a
 * spawn may ask its seat less than the operator set and never more. A group's are their own settings. Each ceiling
 * keeps the name its variable was set under, so the refusal of a cap above it names what to change, and a value that
 * is not one stops the daemon at start, naming it.
 */

/** A whole percent, or one with up to two decimals, as systemd takes a quota. */
const PERCENT_SPELLING = /^(?<percent>\d+(?:\.\d{1,2})?)%$/u;
const WHOLE_NUMBER = /^\d+$/u;

/** The name a setting was set under, or its seatd name when it was not set. */
function nameOf(env: Env, of: Setting<unknown>): string {
  return setting(env, of)?.name ?? of.current;
}

function memoryCeiling(
  raw: string | undefined,
  options: { readonly name: string; readonly hostMemoryBytes: number | undefined },
): CapCeiling {
  if (raw === undefined) {
    return { amount: undefined, setting: options.name };
  }
  const bytes = memoryValueBytes(raw, options.hostMemoryBytes);
  if (!bytes.ok) {
    throw new Error(`${options.name} ${bytes.error} (got '${raw}')`);
  }
  return { amount: bytes.value, setting: options.name };
}

function quotaCeiling(raw: string | undefined, name: string): CapCeiling {
  if (raw === undefined) {
    return { amount: undefined, setting: name };
  }
  const percent = PERCENT_SPELLING.exec(raw)?.groups?.percent;
  if (percent === undefined || Number(percent) <= 0) {
    throw new Error(`${name} must be a percent of one CPU such as 800% (got '${raw}')`);
  }
  return { amount: Number(percent), setting: name };
}

/** A count or weight a variable holds: a whole number from 1 to `most`, or undefined when it is unset. */
function wholeSettingOf(
  env: Env,
  options: { readonly of: Setting<unknown>; readonly most: number },
): number | undefined {
  const read = setting(env, options.of);
  if (read === undefined) {
    return undefined;
  }
  const value = Number(read.value);
  if (!WHOLE_NUMBER.test(read.value) || value < 1 || value > options.most) {
    throw new Error(`${read.name} must be a whole number from 1 to ${options.most} (got '${read.value}')`);
  }
  return value;
}

/** `SEATD_SEAT_CPU_WEIGHT` and `SEATD_SEAT_IO_WEIGHT`: the weights every seat's scope runs at, absent for systemd's. */
export function seatWeightsOf(env: Env): Pick<ScopeLimits, "cpuWeight" | "ioWeight"> {
  const weights: { cpuWeight?: number; ioWeight?: number } = {};
  const cpuWeight = wholeSettingOf(env, { of: SEAT_SETTINGS.cpuWeight, most: MAX_WEIGHT });
  if (cpuWeight !== undefined) {
    weights.cpuWeight = cpuWeight;
  }
  const ioWeight = wholeSettingOf(env, { of: SEAT_SETTINGS.ioWeight, most: MAX_WEIGHT });
  if (ioWeight !== undefined) {
    weights.ioWeight = ioWeight;
  }
  return weights;
}

/** The most a spawn may ask of its seat's caps: the caps every seat runs under, read from `scopeLimits`. */
export function seatCapCeilingsOf(
  env: Env,
  options: { readonly scopeLimits: ScopeLimits; readonly hostMemoryBytes: number | undefined },
): CapCeilings {
  const { scopeLimits, hostMemoryBytes } = options;
  return {
    memoryHigh: memoryCeiling(scopeLimits.memoryHigh, {
      name: nameOf(env, SEAT_SETTINGS.memoryHigh),
      hostMemoryBytes,
    }),
    memoryMax: memoryCeiling(scopeLimits.memoryMax, {
      name: nameOf(env, SEAT_SETTINGS.memoryMax),
      hostMemoryBytes,
    }),
    cpuQuota: quotaCeiling(scopeLimits.cpuQuota, SEATD_VARIABLE.seatCpuQuota.current),
    tasksMax: { amount: scopeLimits.tasksMax, setting: SEATD_VARIABLE.seatTasksMax.current },
    cpuWeight: { amount: scopeLimits.cpuWeight ?? DEFAULT_WEIGHT, setting: SEAT_SETTINGS.cpuWeight.current },
    ioWeight: { amount: scopeLimits.ioWeight ?? DEFAULT_WEIGHT, setting: SEAT_SETTINGS.ioWeight.current },
  };
}

/** The most a caller may set each of a group's caps to, from the `SEATD_GROUP_*_CEILING` variables. */
export function groupCapCeilingsOf(
  env: Env,
  options: { readonly hostMemoryBytes: number | undefined },
): CapCeilings {
  const { hostMemoryBytes } = options;
  const memory = (of: Setting<string | undefined>): CapCeiling =>
    memoryCeiling(setting(env, of)?.value ?? of.defaultValue, { name: of.current, hostMemoryBytes });
  const quota = setting(env, GROUP_SETTINGS.cpuQuotaCeiling);
  return {
    memoryHigh: memory(GROUP_SETTINGS.memoryHighCeiling),
    memoryMax: memory(GROUP_SETTINGS.memoryMaxCeiling),
    cpuQuota: quotaCeiling(quota?.value, GROUP_SETTINGS.cpuQuotaCeiling.current),
    tasksMax: {
      amount: wholeSettingOf(env, { of: GROUP_SETTINGS.tasksMaxCeiling, most: Number.MAX_SAFE_INTEGER }),
      setting: GROUP_SETTINGS.tasksMaxCeiling.current,
    },
    cpuWeight: {
      amount:
        wholeSettingOf(env, { of: GROUP_SETTINGS.cpuWeightCeiling, most: MAX_WEIGHT }) ??
        GROUP_SETTINGS.cpuWeightCeiling.defaultValue,
      setting: GROUP_SETTINGS.cpuWeightCeiling.current,
    },
    ioWeight: {
      amount:
        wholeSettingOf(env, { of: GROUP_SETTINGS.ioWeightCeiling, most: MAX_WEIGHT }) ??
        GROUP_SETTINGS.ioWeightCeiling.defaultValue,
      setting: GROUP_SETTINGS.ioWeightCeiling.current,
    },
  };
}
