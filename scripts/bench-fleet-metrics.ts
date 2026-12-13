import { isJsonObjectValue } from "../packages/protocol/src/field-readers.ts";
import type { JsonObject, JsonValue } from "../packages/protocol/src/json-value.types.ts";

const DEFAULT_SEATS = 3;
const DEFAULT_SECONDS = 10;
const MAX_SEATS = 50;
const DAY_SECONDS = 86_400;
const LIMITS = new Map([
  ["--seats", MAX_SEATS],
  ["--seconds", DAY_SECONDS],
]);
const MS_PER_SECOND = 1000;
const DECIMAL = /^[1-9]\d*$/u;
const USAGE = "bun run scripts/bench-fleet.ts [--seats 1..50] [--seconds 1..86400]";

interface Profile {
  readonly seats: number;
  readonly seconds: number;
}

function profileOf(args: readonly string[]): Profile {
  const options = new Map<string, number>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index] ?? "";
    const value = args[index + 1] ?? "";
    const limit = LIMITS.get(flag);
    if (limit === undefined || options.has(flag) || !DECIMAL.test(value) || Number(value) > limit) {
      throw new Error(USAGE);
    }
    options.set(flag, Number(value));
  }
  return {
    seats: options.get("--seats") ?? DEFAULT_SEATS,
    seconds: options.get("--seconds") ?? DEFAULT_SECONDS,
  };
}

interface Summary {
  readonly successes: number;
  readonly errors: number;
  readonly perSecond: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
}

const DIGITS = 3;
const MIN_MS = 0.001;
const MEDIAN = 0.5;
const P95 = 0.95;
const P99 = 0.99;

/** At most 900 bins per decade from one microsecond, independent of the number of calls. */
class Meter {
  readonly #counts = new Map<number, number>();
  #successes = 0;
  #errors = 0;

  recordSince(start: number, isSuccess: boolean): void {
    if (isSuccess) {
      this.record(performance.now() - start);
      return;
    }
    this.record(null);
  }

  record(ms: number | null): void {
    if (ms === null) {
      this.#errors += 1;
      return;
    }
    const bin = Number(Math.max(ms, MIN_MS).toPrecision(DIGITS));
    this.#counts.set(bin, (this.#counts.get(bin) ?? 0) + 1);
    this.#successes += 1;
  }

  summary(elapsedMs: number): Summary {
    const bins = [...this.#counts].sort(([a], [b]) => a - b);
    const percentile = (fraction: number): number | null => {
      let rank = Math.ceil(this.#successes * fraction);
      for (const [ms, count] of bins) {
        rank -= count;
        if (rank <= 0) {
          return ms;
        }
      }
      return null;
    };
    return {
      successes: this.#successes,
      errors: this.#errors,
      perSecond: (this.#successes * MS_PER_SECOND) / elapsedMs,
      p50Ms: percentile(MEDIAN),
      p95Ms: percentile(P95),
      p99Ms: percentile(P99),
    };
  }
}

function hasRow(rows: JsonValue | undefined, matches: (row: JsonObject) => boolean): boolean {
  if (!Array.isArray(rows)) {
    return false;
  }
  return rows.some((row) => isJsonObjectValue(row) && matches(row));
}

function alertReceived(reply: JsonObject, id: string, state: string): boolean {
  return (
    reply.isReset === false &&
    hasRow(reply.events, (event) => event.id === id) &&
    hasRow(reply.tasks, (task) => task.id === id && task.state === state)
  );
}

export type { Profile, Summary };
export { alertReceived, Meter, MS_PER_SECOND, profileOf, USAGE };
