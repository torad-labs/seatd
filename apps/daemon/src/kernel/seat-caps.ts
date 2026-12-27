import { isJsonRecord } from "./json-shape.ts";
import { err, ok, type Result } from "./result.ts";

/*
 * The caps a caller may set on one seat's scope or on a group (28-seat-groups.md), each in its own unit: memory in
 * bytes, CPU quota in percent of one CPU, tasks as a count, and CPU and IO weights from 1 to 10000. A caller writes
 * memory as a size with a base-1024 suffix, `512M` or `8G`, or as bytes; a quota as `400%`; and `none` removes a
 * group's cap. The daemon holds each cap under its own ceiling, which its operator sets.
 */

/** The caps, in the order a refusal and a reply name them. */
const CAP_NAME_LIST = ["memoryHigh", "memoryMax", "cpuQuota", "tasksMax", "cpuWeight", "ioWeight"] as const;

type CapName = (typeof CAP_NAME_LIST)[number];

/** One cap as asked: its amount in the cap's unit, or `none`, which removes a group's cap. */
type CapAmount = number | "none";

/** The caps one request asks for. A cap it leaves out is not changed. */
type SeatCaps = { readonly [Name in CapName]?: CapAmount };

/** A seat's own caps: amounts only, since a seat's scope always runs under its caps and has none to remove. */
type CapAmounts = { readonly [Name in CapName]?: number };

/** The most a caller may ask of one cap, undefined for no ceiling, and the daemon variable that sets it. */
interface CapCeiling {
  readonly amount: number | undefined;
  readonly setting: string;
}

type CapCeilings = { readonly [Name in CapName]: CapCeiling };

/** The weight a scope or a group has when none is set, and so what `none` amounts to for a weight. */
const UNSET_WEIGHT = 100;
/** The largest a CPU or IO weight may be. */
const LARGEST_WEIGHT = 10_000;
/** The largest quota a caller may write: a thousand CPUs. */
const MAX_CPU_QUOTA_PERCENT = 100_000;

const NONE = "none";
const KIBI = 1024;
/** The base-1024 size suffixes this grammar takes, smallest first, each one power of 1024 above the last. */
const SUFFIXES: readonly string[] = ["K", "M", "G", "T"];
const MEMORY_SUFFIX_FACTORS: ReadonlyMap<string, number> = new Map([
  ["", 1],
  ...SUFFIXES.map((suffix, index): [string, number] => [suffix, KIBI ** (index + 1)]),
]);
/** Largest first, so a refusal writes `16G` rather than `16384M`. */
const SUFFIXES_LARGEST_FIRST: readonly string[] = [...SUFFIXES].reverse();
const MEMORY_SPELLING = /^(?<units>[0-9]+)(?<suffix>[KMGT]?)$/u;
const PERCENT_SPELLING = /^(?<percent>[0-9]+)%$/u;
const COUNT_SPELLING = /^[0-9]+$/u;

function isCapName(key: string): key is CapName {
  const names: readonly string[] = CAP_NAME_LIST;
  return names.includes(key);
}

function isWeight(name: CapName): boolean {
  return name === "cpuWeight" || name === "ioWeight";
}

function isMemory(name: CapName): boolean {
  return name === "memoryHigh" || name === "memoryMax";
}

/** What each cap's amount is written as, for the reason that refuses one. */
function spellingOf(name: CapName): string {
  if (isMemory(name)) {
    return "a size such as 512M or 8G, or bytes";
  }
  if (name === "cpuQuota") {
    return `a whole percent of one CPU such as 400%, from 1% to ${MAX_CPU_QUOTA_PERCENT}%`;
  }
  if (name === "tasksMax") {
    return "a whole number of tasks, at least 1";
  }
  return `a whole weight from 1 to ${LARGEST_WEIGHT}`;
}

/** An integer amount within the cap's range, or undefined. */
function inRange(name: CapName, amount: number): number | undefined {
  if (!Number.isSafeInteger(amount) || amount < 1) {
    return undefined;
  }
  if (isWeight(name) && amount > LARGEST_WEIGHT) {
    return undefined;
  }
  if (name === "cpuQuota" && amount > MAX_CPU_QUOTA_PERCENT) {
    return undefined;
  }
  return amount;
}

/** A written amount in the cap's own unit, before its range is checked; undefined when it is not spelled as one. */
function writtenAmount(name: CapName, written: string): number | undefined {
  if (isMemory(name)) {
    const groups = MEMORY_SPELLING.exec(written)?.groups;
    const factor = MEMORY_SUFFIX_FACTORS.get(groups?.suffix ?? "?");
    if (groups?.units === undefined || factor === undefined) {
      return undefined;
    }
    return Number(groups.units) * factor;
  }
  if (name === "cpuQuota") {
    const percent = PERCENT_SPELLING.exec(written)?.groups?.percent;
    if (percent === undefined) {
      return undefined;
    }
    return Number(percent);
  }
  if (!COUNT_SPELLING.test(written)) {
    return undefined;
  }
  return Number(written);
}

function parseAmount(
  name: CapName,
  value: unknown,
  options: { readonly subject: string; readonly isNoneAllowed: boolean },
): Result<CapAmount, string> {
  const field = `${options.subject}.${name}`;
  if (value === NONE) {
    if (options.isNoneAllowed) {
      return ok(NONE);
    }
    return err(`${field} is none, which only removes a group's cap; a seat's cap is ${spellingOf(name)}`);
  }
  let amount: number | undefined;
  if (typeof value === "number") {
    amount = inRange(name, value);
  } else if (typeof value === "string") {
    const written = writtenAmount(name, value);
    if (written !== undefined) {
      amount = inRange(name, written);
    }
  }
  if (amount === undefined) {
    let removal = "";
    if (options.isNoneAllowed) {
      removal = ", or none to remove it";
    }
    return err(`${field} must be ${spellingOf(name)}${removal} (got ${JSON.stringify(value)})`);
  }
  return ok(amount);
}

/**
 * The caps an object asks for, each in its own unit, or the reason the first one that is not a cap is refused.
 * `subject` names the object in the reason, such as `limits`; `isNoneAllowed` is whether `none` may remove a cap.
 */
function parseCaps(
  raw: unknown,
  options: { readonly subject: string; readonly isNoneAllowed: boolean },
): Result<SeatCaps, string> {
  if (!isJsonRecord(raw)) {
    return err(`${options.subject} must be an object of caps: ${CAP_NAME_LIST.join(", ")}`);
  }
  const caps: Partial<Record<CapName, CapAmount>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isCapName(key)) {
      return err(`${options.subject}.${key} is not a cap; the caps are ${CAP_NAME_LIST.join(", ")}`);
    }
    const amount = parseAmount(key, value, options);
    if (!amount.ok) {
      return amount;
    }
    caps[key] = amount.value;
  }
  return ok(caps);
}

/** The caps a spawn asks of its seat's scope, or why the first that is not one is refused, `none` among them. */
function parseSeatLimits(raw: unknown, subject: string): Result<CapAmounts, string> {
  const parsed = parseCaps(raw, { subject, isNoneAllowed: false });
  if (!parsed.ok) {
    return parsed;
  }
  const amounts: Partial<Record<CapName, number>> = {};
  for (const name of CAP_NAME_LIST) {
    const amount = parsed.value[name];
    if (typeof amount === "number") {
      amounts[name] = amount;
    }
  }
  return ok(amounts);
}

/** An amount as a caller would write it: a size for memory, a percent for a quota, a number for the rest. */
function formatCapAmount(name: CapName, amount: number): string {
  if (name === "cpuQuota") {
    return `${amount}%`;
  }
  if (!isMemory(name)) {
    return String(amount);
  }
  for (const suffix of SUFFIXES_LARGEST_FIRST) {
    const factor = MEMORY_SUFFIX_FACTORS.get(suffix) ?? 1;
    if (amount % factor === 0) {
      return `${amount / factor}${suffix}`;
    }
  }
  return String(amount);
}

/** Why one cap asked for is above its ceiling, or undefined when it is not, or when either is absent. */
function aboveCeiling(
  name: CapName,
  options: { readonly asked: CapAmount; readonly ceiling: CapCeiling },
): string | undefined {
  const { asked, ceiling } = options;
  if (ceiling.amount === undefined) {
    return undefined;
  }
  let amount = Number.POSITIVE_INFINITY;
  let shown = NONE;
  if (asked !== NONE) {
    amount = asked;
    shown = formatCapAmount(name, asked);
  } else if (isWeight(name)) {
    amount = UNSET_WEIGHT;
  }
  if (amount <= ceiling.amount) {
    return undefined;
  }
  return `${name} ${shown} is above this daemon's ceiling of ${formatCapAmount(name, ceiling.amount)} (${ceiling.setting})`;
}

/**
 * Why a cap asked for is above the daemon's ceiling for it, or undefined when every cap is within its ceiling. `none`
 * amounts to no cap at all for a limit, and to the unset weight of 100 for a weight.
 */
function capAboveCeiling(caps: SeatCaps, ceilings: CapCeilings): string | undefined {
  const reasons = CAP_NAME_LIST.flatMap((name) => {
    const asked = caps[name];
    if (asked === undefined) {
      return [];
    }
    return [aboveCeiling(name, { asked, ceiling: ceilings[name] })];
  });
  return reasons.find((reason) => reason !== undefined);
}

/** The caps, in the order a refusal and a reply name them. */
const CAP_NAMES: typeof CAP_NAME_LIST = CAP_NAME_LIST;
/** The weight a scope or a group has when none is set, and so what `none` amounts to for a weight. */
const DEFAULT_WEIGHT: number = UNSET_WEIGHT;
/** The largest a CPU or IO weight may be. */
const MAX_WEIGHT: number = LARGEST_WEIGHT;

export type { CapAmount, CapAmounts, CapCeiling, CapCeilings, CapName, SeatCaps };
export {
  CAP_NAMES,
  capAboveCeiling,
  DEFAULT_WEIGHT,
  formatCapAmount,
  MAX_WEIGHT,
  parseCaps,
  parseSeatLimits,
};
