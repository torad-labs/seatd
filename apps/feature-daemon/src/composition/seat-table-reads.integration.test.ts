import { afterAll, describe, expect, test } from "bun:test";
import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { CODEX_IN_SHARED, FIRST_START_MS, type Rig, rig } from "./_seat-process-log-rig.ts";
import { createTableReads, type TableReads } from "./seat-table-reads.ts";

/*
 * The seat table's reads (seat-table-reads.ts) over the daemon's own episode store, counted where the store reaches
 * its database: a table of every seat is built from one read of the store, and outside a build each ask reads the
 * store as it stands.
 */

/** The database the store reaches, as the daemon opens it. */
type Database = SeatdDatabase["database"];

/** As many seats as a busy host runs. */
const SEATS = 60;
const RUN_STARTED_AT = 1000;
const DAEMON_PID = 4242;
/** The statement calls that reach the database's rows. */
const EXECUTING: ReadonlySet<string | symbol> = new Set(["all", "get", "run", "values", "iterate"]);

const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

interface Executions {
  count: number;
}

function isKeyOf<Target extends object>(target: Target, key: PropertyKey): key is keyof Target {
  return key in target;
}

/** The target's member of that name, its prototype's included. */
function memberOf(target: object, key: string | symbol): unknown {
  if (!isKeyOf(target, key)) {
    return undefined;
  }
  return target[key];
}

/** The statement, each run of it against the rows counted. */
function countedStatement<Statement extends object>(statement: Statement, onRun: () => void): Statement {
  return new Proxy(statement, {
    get: (inner: Statement, key: string | symbol): unknown => {
      const value = memberOf(inner, key);
      if (typeof value !== "function") {
        return value;
      }
      if (!EXECUTING.has(key)) {
        return value.bind(inner);
      }
      return (...args: unknown[]): unknown => {
        onRun();
        return value.apply(inner, args);
      };
    },
  });
}

/** The database as the store reaches it, with each statement it runs against the rows counted. */
function countedDatabase(database: Database, executions: Executions): Database {
  const onRun = (): void => {
    executions.count += 1;
  };
  return new Proxy(database, {
    get: (inner: Database, key: string | symbol): unknown => {
      if (key === "query") {
        return (sql: string): object => countedStatement(inner.query(sql), onRun);
      }
      const value = memberOf(inner, key);
      if (typeof value === "function") {
        return value.bind(inner);
      }
      return value;
    },
  });
}

function openMemoryDatabase(): Database {
  return openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database;
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name refused: ${raw}`);
  }
  return parsed.value;
}

interface World {
  readonly executions: Executions;
  readonly log: Rig;
  readonly reads: TableReads;
  readonly seats: readonly SeatName[];
}

/** SEATS seats, each with its process launched through the log and its episode open in the store. */
async function worldOf(): Promise<World> {
  const database = openMemoryDatabase();
  const run = createDaemonRunRepositorySqlite({ database }).start(RUN_STARTED_AT, DAEMON_PID);
  const executions: Executions = { count: 0 };
  const stored = createEpisodeRepositorySqlite({
    database: countedDatabase(database, executions),
    daemonRun: () => run,
  });
  const log = rig(stored);
  const seats = Array.from({ length: SEATS }, (_, index) => seatNamed(`seat-${index}`));
  for (const [index, seat] of seats.entries()) {
    await log.start(seat, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS + index });
  }
  return { executions, log, reads: createTableReads(log.log), seats };
}

/** Every seat's open episodes, as one table's rows ask for them. */
function rowsOf(world: World): readonly (readonly unknown[])[] {
  return world.seats.map((seat) => world.reads.episodes.openOf(seat));
}

describe("the seat table's reads", () => {
  test("a table of every seat reads the episode store once, and finds what the store holds", async () => {
    const world = await worldOf();
    const before = world.executions.count;
    const rows = world.reads.once(() => rowsOf(world));
    const reads = world.executions.count - before;
    expect(reads).toBe(1);
    expect(rows).toEqual(world.seats.map((seat) => world.log.stored.openOf(seat)));
    expect(rows.every((row) => row.length === 1)).toBe(true);
  });

  test("outside a build, a seat's open episodes are the store's as it stands", async () => {
    const world = await worldOf();
    const [seat = seatNamed("missing")] = world.seats;
    world.reads.once(() => rowsOf(world));
    const later = await world.log.start(seat, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS + SEATS });
    const ids = world.reads.episodes.openOf(seat).map((episode) => episode.id);
    expect(ids.at(-1)).toBe(later.id);
    expect(world.reads.knownProcesses()).toEqual(world.log.log.list());
  });

  test("each build reads the store again, so a table never carries an earlier one's episodes", async () => {
    const world = await worldOf();
    const [seat = seatNamed("missing")] = world.seats;
    world.reads.once(() => rowsOf(world));
    const later = await world.log.start(seat, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS + SEATS });
    const ids = world.reads.once(() => world.reads.episodes.openOf(seat).map((episode) => episode.id));
    expect(ids.at(-1)).toBe(later.id);
  });
});
