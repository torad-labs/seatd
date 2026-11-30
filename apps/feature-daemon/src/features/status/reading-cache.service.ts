import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

/*
 * The readings list and status answer from (10-hot-path-and-performance.md, Reading the seats). For list a seat is
 * read at most once at a time, and a reading is answered again while it is fresh, so a client that asks list again
 * and again reads each seat about once a second, however often it asks; status reads the seat now. List never waits
 * on a seat it has a reading of: an older one is answered at once while a new one is taken, until it expires, so a
 * seat whose reads are slow, or never finish, holds back nothing but its own answer. A call with no reading of the
 * seat, and status, wait for the new one only so long, then answer the last one under expiry, or none.
 */

/** How long each reading is used, by its age from when it was taken. */
interface ReadingTimes {
  /** Answered as it is. */
  readonly freshMs: number;
  /** How long a call waits for a reading being taken, from when it was started. */
  readonly waitMs: number;
  /** Past this, a reading is never answered. */
  readonly expireMs: number;
  /** How many keys are kept. */
  readonly maxEntries: number;
}

const DEFAULT_READING_TIMES: ReadingTimes = {
  freshMs: 1000,
  waitMs: 1500,
  expireMs: 10_000,
  maxEntries: 1024,
};

interface Entry<Value> {
  readonly version: string;
  readonly value: Value;
  /** When the read that made it was started, by the monotonic clock. */
  readonly takenAt: number;
}

interface Flight<Value> {
  readonly version: string;
  readonly startedAt: number;
  readonly done: Promise<{ readonly value: Value } | undefined>;
}

/** What one call asks: the version the reading must be of, and how to take a new one. */
interface ReadingAsk<Value> {
  /** A reading of another version, such as one of a process that has since been replaced, is never answered. */
  readonly version: string;
  /**
   * A new reading, taken now even while another is being taken, for a caller that must see what the seat is doing
   * now, as status must. It waits for it as a call with no reading does, and answers the last one when it is late.
   */
  readonly isNow?: boolean | undefined;
  read(): Promise<Value>;
}

interface ReadingCache<Value> {
  /** The key's reading, or undefined when there is none in time. */
  read(key: string, ask: ReadingAsk<Value>): Promise<Value | undefined>;
  /** The newest reading kept for the key and version, not yet expired, without taking one or waiting for one. */
  newest(key: string, version: string): { readonly value: Value } | undefined;
}

interface CacheState<Value> {
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  readonly times: ReadingTimes;
  readonly entries: Map<string, Entry<Value>>;
  readonly flights: Map<string, Flight<Value>>;
}

function keep<Value>(state: CacheState<Value>, key: string, entry: Entry<Value>): void {
  const known = state.entries.get(key);
  if (known !== undefined && known.version === entry.version && known.takenAt > entry.takenAt) {
    return;
  }
  state.entries.delete(key);
  state.entries.set(key, entry);
  if (state.entries.size > state.times.maxEntries) {
    const [oldest] = state.entries.keys();
    if (oldest !== undefined) {
      state.entries.delete(oldest);
    }
  }
}

/** Takes one reading and keeps it. A read that throws keeps nothing. */
async function take<Value>(
  state: CacheState<Value>,
  reading: { readonly key: string; readonly ask: ReadingAsk<Value>; readonly startedAt: number },
): Promise<{ readonly value: Value } | undefined> {
  try {
    const value = await reading.ask.read();
    keep(state, reading.key, { version: reading.ask.version, value, takenAt: reading.startedAt });
    return { value };
  } catch (error) {
    state.logger?.warn("reading cache probe failed", {
      key: reading.key,
      version: reading.ask.version,
      error,
    });
    return undefined;
  }
}

/** The read under way for the key and version, or a new one. */
function flightOf<Value>(state: CacheState<Value>, key: string, ask: ReadingAsk<Value>): Flight<Value> {
  const running = state.flights.get(key);
  if (running?.version === ask.version && ask.isNow !== true) {
    return running;
  }
  const startedAt = state.clock.monotonicMs();
  const flight: Flight<Value> = {
    version: ask.version,
    startedAt,
    done: take(state, { key, ask, startedAt }),
  };
  state.flights.set(key, flight);
  void flight.done
    .then(() => {
      if (state.flights.get(key) === flight) {
        state.flights.delete(key);
      }
    })
    .catch((error: unknown) => {
      if (state.flights.get(key) === flight) {
        state.flights.delete(key);
      }
      state.logger?.warn("reading cache flight cleanup failed", { key, version: ask.version, error });
    });
  return flight;
}

/** The flight's reading if it is taken within `ms`. */
function within<Value>(
  state: CacheState<Value>,
  flight: Flight<Value>,
  ms: number,
): Promise<{ readonly value: Value } | undefined> {
  if (ms <= 0) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const timer = state.clock.setTimer(ms, () => resolve(undefined));
    void flight.done.then(
      (taken) => {
        state.clock.clearTimer(timer);
        resolve(taken);
      },
      (error: unknown) => {
        state.clock.clearTimer(timer);
        state.logger?.warn("reading cache flight rejected unexpectedly", {
          version: flight.version,
          error,
        });
        resolve(undefined);
      },
    );
  });
}

/** The key's kept reading of the version, if any. */
function keptOf<Value>(state: CacheState<Value>, key: string, version: string): Entry<Value> | undefined {
  const entry = state.entries.get(key);
  if (entry?.version !== version) {
    return undefined;
  }
  return entry;
}

function newestOf<Value>(
  state: CacheState<Value>,
  key: string,
  version: string,
): { readonly value: Value } | undefined {
  const entry = keptOf(state, key, version);
  if (entry === undefined || state.clock.monotonicMs() - entry.takenAt >= state.times.expireMs) {
    return undefined;
  }
  return { value: entry.value };
}

async function readOf<Value>(
  state: CacheState<Value>,
  key: string,
  ask: ReadingAsk<Value>,
): Promise<Value | undefined> {
  const { times } = state;
  const entry = keptOf(state, key, ask.version);
  const isKept = entry !== undefined && ask.isNow !== true;
  if (isKept && state.clock.monotonicMs() - entry.takenAt < times.freshMs) {
    return entry.value;
  }
  const flight = flightOf(state, key, ask);
  if (isKept) {
    return newestOf(state, key, ask.version)?.value;
  }
  const taken = await within(state, flight, times.waitMs - (state.clock.monotonicMs() - flight.startedAt));
  if (taken !== undefined) {
    return taken.value;
  }
  return newestOf(state, key, ask.version)?.value;
}

function createReadingCache<Value>(deps: {
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  readonly times?: Partial<ReadingTimes> | undefined;
}): ReadingCache<Value> {
  const state: CacheState<Value> = {
    clock: deps.clock,
    logger: deps.logger,
    times: { ...DEFAULT_READING_TIMES, ...deps.times },
    entries: new Map(),
    flights: new Map(),
  };
  return {
    read: (key: string, ask: ReadingAsk<Value>): Promise<Value | undefined> => readOf(state, key, ask),
    newest: (key: string, version: string): { readonly value: Value } | undefined =>
      newestOf(state, key, version),
  };
}

export { createReadingCache, type ReadingCache };
