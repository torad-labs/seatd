import { afterAll, describe, expect, test } from "bun:test";
import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import type { SeatTable } from "#adapters/transcripts/seat-reader.types.ts";
import { createDeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import type { SessionBindingRepository } from "#features/sessions/session-binding.repository.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  CODEX_IN_SHARED,
  FIRST_START_MS,
  harnessesOf,
  REACH_MS,
  RESUMED,
  type Rig,
  rig,
  SHELL_ELSEWHERE,
} from "./_seat-process-log-rig.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";
import { seatStoresOver } from "./_seatd-file.ts";
import { fleetTranscriptsOf } from "./fleet-transcripts.ts";
import { createSeatProcessLog, type SeatProcessLog } from "./seat-process-log.ts";
import { createTableReads, type TableReads } from "./seat-table-reads.ts";

/*
 * The seat table's reads (seat-table-reads.ts) over the daemon's own episode store, counted where the store reaches
 * its database: a table is built from one read of the store, and outside a build each ask reads the store as it
 * stands. And which seats a table has a row for: those asked about and those running, however many have exited.
 */

/** The database the store reaches, as the daemon opens it. */
type Database = SeatdDatabase["database"];

/** As many seats as a busy host runs. */
const SEATS = 60;
/** Exited jobs the log still keeps beside a running seat: enough that a row for each would be most of the table. */
const EXITED_JOBS = 200;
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

interface Fleet {
  tableOf(asked: readonly SeatName[]): SeatTable;
  readonly sessionBindings: SessionBindingRepository;
}

/** The fleet's transcripts over a world's seats and a log of seat processes. */
function fleetOver(world: SeatWorld, seatProcesses: SeatProcessLog, stack: AsyncDisposableStack): Fleet {
  const sessionBindings = createSessionBindingRepositoryMemory();
  const sources = {
    config: {
      harnesses: harnessesOf([]),
      seatEnv: {},
      managerVariables: [],
      trustSettings: { homeDir: "/nonexistent" },
    },
    base: {
      seatProcesses,
      leaderStart: (): undefined => undefined,
      processObserver: hostObserver(),
      clock: world.clock,
      logger: world.logger,
      storage: { declarations: createDeclarationRepositoryMemory(), sessionBindings },
      host: { membership: { canLeave: false } },
    },
    seatsGraph: { seats: world.seats },
    transcriptHomeDir: undefined,
    stack,
  };
  const { tableOf } = fleetTranscriptsOf(sources, {
    readDeclaration: () => undefined,
    record: (): void => undefined,
  });
  return { tableOf, sessionBindings };
}

/** The fleet's transcripts over SEATS running seats whose episodes the counted database holds. */
async function fleetOf(executions: Executions, stack: AsyncDisposableStack): Promise<Fleet> {
  const world = createSeatWorld({
    maxSeats: SEATS,
    stores: seatStoresOver({ database: countedDatabase(openMemoryDatabase(), executions) }),
  });
  for (let index = 0; index < SEATS; index += 1) {
    await world.spawned(spawnRequest(`seat-${index}`));
  }
  const seatProcesses = createSeatProcessLog({
    episodes: world.episodes,
    launcher: world.launcher,
    harnesses: harnessesOf([]),
    reachMs: REACH_MS,
    now: () => world.clock.now(),
  });
  return fleetOver(world, seatProcesses, stack);
}

/** One running codex seat, and EXITED_JOBS jobs that started beside it and have exited. */
async function busyHostOf(
  stack: AsyncDisposableStack,
): Promise<{ readonly fleet: Fleet; readonly runner: SeatName; readonly jobs: readonly SeatName[] }> {
  const log = rig();
  const runner = seatNamed("runner");
  await log.start(runner, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS });
  const jobs = Array.from({ length: EXITED_JOBS }, (_, index) => seatNamed(`job-${index}`));
  for (const [index, job] of jobs.entries()) {
    const { process } = await log.start(job, { launch: SHELL_ELSEWHERE, startedAt: FIRST_START_MS + index });
    await log.exit(process);
  }
  return { fleet: fleetOver(createSeatWorld(), log.log, stack), runner, jobs };
}

describe("the seat table the fleet hands its reader", () => {
  test("reads the episode store once for every seat it is asked about", async () => {
    await using stack = new AsyncDisposableStack();
    const executions: Executions = { count: 0 };
    const fleet = await fleetOf(executions, stack);
    const asked = Array.from({ length: SEATS }, (_, index) => seatNamed(`seat-${index}`));
    const before = executions.count;
    const table = fleet.tableOf(asked);
    expect(executions.count - before).toBe(1);
    const rows = Object.values(table.seats);
    expect(rows).toHaveLength(SEATS);
    expect(rows.every((row) => row.process !== undefined)).toBe(true);
  });

  test("has no row for an exited seat nobody asks about, and still lists its process", async () => {
    await using stack = new AsyncDisposableStack();
    const { fleet, runner, jobs } = await busyHostOf(stack);
    const table = fleet.tableOf([]);
    expect(Object.keys(table.seats)).toEqual([runner]);
    // Which seat a rollout belongs to is judged against every process that could have begun it, exited ones too.
    expect(table.seatProcesses.map((known) => known.seat)).toEqual([runner, ...jobs]);
  });

  test("has the row of an exited seat that is asked about", async () => {
    await using stack = new AsyncDisposableStack();
    const { fleet, runner, jobs } = await busyHostOf(stack);
    const [job = seatNamed("missing")] = jobs;
    expect(Object.keys(fleet.tableOf([job]).seats)).toEqual([job, runner]);
  });

  test("carries a running seat's session binding when another seat is asked about", async () => {
    await using stack = new AsyncDisposableStack();
    const { fleet, runner, jobs } = await busyHostOf(stack);
    const binding = {
      seat: runner,
      owner: "owner",
      sessionId: RESUMED,
      path: "/home/m/rollout.jsonl",
      device: "1",
      inode: "2",
      template: "template",
      previousSessionId: undefined,
    };
    fleet.sessionBindings.put(binding);
    expect(fleet.tableOf(jobs.slice(0, 1)).seats[runner]?.binding).toEqual(binding);
  });
});
