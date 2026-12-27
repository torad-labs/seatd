import type {
  ContainmentKey,
  ContainmentMembership,
  MemberBudget,
  Members,
  Membership,
} from "@seatd/host/containment-membership.port";
import type { Read } from "@seatd/host/process-facts.port";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { CAP_NAMES } from "#kernel/seat-caps.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ContainmentCapabilities,
  ScopeLaunch,
  ScopeLimits,
  ScopeStopOutcome,
  SeatScopes,
  SurvivorScan,
} from "./seat-scopes.port.ts";
import { type Failures, listSurvivors } from "./seat-scopes-scan.memory.ts";

const HEX_RADIX = 16;
const COUNTER_DIGITS = 8;

/** What Linux's containment can do, which memory scopes state unless a test gives them other capabilities. */
const EVERY_CAP_HELD: ContainmentCapabilities = {
  enforcedCaps: [...CAP_NAMES, "memorySwapMax"],
  hasGroupCaps: true,
  canLeave: false,
  usage: "accounted",
};

/** A host that holds no cap, whose processes can leave their seat's containment, as milestone 10's will be. */
const NO_CAP_HELD: ContainmentCapabilities = {
  enforcedCaps: [],
  hasGroupCaps: false,
  canLeave: true,
  usage: "summed",
};

function slugOf(seat: SeatName): string {
  return (
    seat
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, "") || "seat"
  );
}

function scopeNameFor(seat: SeatName, counter: number): ScopeName {
  const hex = counter.toString(HEX_RADIX).padStart(COUNTER_DIGITS, "0");
  const named = parseScopeName(`seatd-spawn-${slugOf(seat)}-${hex}.scope`);
  if (!named.ok) {
    throw new Error(`not a seat scope name: seat ${seat}`);
  }
  return named.value;
}

interface SeatScopesMemory extends SeatScopes {
  /** Scopes prepared or seeded and not yet stopped. */
  readonly running: readonly ScopeName[];
  /** Every stop asked for, in order. */
  readonly stops: readonly ScopeName[];
  /** The leader each stop named, in the same order; undefined where it named none. */
  readonly stopLeaders: readonly (number | undefined)[];
  /** The limits each scope was prepared under, in order. */
  readonly limitsPrepared: readonly ScopeLimits[];
  /**
   * Who is in these scopes. A running scope holds whatever leader it is asked about, until `loseLeader`, and the
   * processes `enter` placed in it; a stopped one holds nothing.
   */
  readonly membership: ContainmentMembership;
  /** The next `prepare` throws with `message`. */
  failNextPrepare(message: string): void;
  /** The next `count` stops report `failed` and leave the scope running. */
  failNextStops(count: number): void;
  /** The next `count` survivor scans answer `unknown`, as a scan of a sick user bus does. */
  failNextScans(count: number): void;
  /** A scope this daemon did not start, such as a previous run's seat. */
  seedSurvivor(scope: ScopeName): void;
  /** Places processes in a running scope beside its leader, as a program started in it places its children. */
  enter(scope: ScopeName, pids: readonly number[]): void;
  /** The scope's leader moved out of it, so it is outside until `takeLeader`. */
  loseLeader(scope: ScopeName): void;
  /** The scope's leader is still where it was started, not moved into the scope yet: entering until `takeLeader`. */
  holdLeaderEntering(scope: ScopeName): void;
  /**
   * The scope's entering leader moves in as the next stop of it answers: that stop finds no unit yet and answers
   * `gone`, and the scope holds its leader from then on, as a stop that lands just before systemd makes the scope.
   */
  enterAtNextStop(scope: ScopeName): void;
  /** The scope holds its leader again. */
  takeLeader(scope: ScopeName): void;
  /**
   * The next survivor scan lists the scopes running as it is asked, and answers only once `answer` is called, as a
   * slow user bus does: a scope that ends meanwhile is still in its answer.
   */
  holdNextScan(): { answer(): void };
  /** How often the host was asked: survivor scans, and reads of who is in a scope. */
  readonly asked: { readonly scans: number; readonly memberships: number };
}

/** One running scope: its id, the mark that tells it from an earlier one of that id, and who is beside its leader. */
interface Held {
  readonly scope: ScopeName;
  readonly mark: string;
  readonly pids: Set<number>;
}

/** What the scopes hold: every running scope by its id, and those whose leader is not in them, with its answer. */
interface Table {
  readonly running: Map<string, Held>;
  readonly leaderless: Map<string, "outside" | "entering">;
  /** Scopes whose entering leader moves in as their next stop answers. */
  readonly entersAtStop: Set<string>;
  made: number;
  readonly asked: { scans: number; memberships: number };
}

function start(table: Table, scope: ScopeName): void {
  table.made += 1;
  table.running.set(scope, { scope, mark: `memory-scope-${table.made}`, pids: new Set() });
}

function holdsLeader(table: Table, scope: string): boolean {
  return table.running.has(scope) && !table.leaderless.has(scope);
}

/** A non-leader's membership: placed beside a held leader is inside, not placed is outside, no leader is unknown. */
function besideLeader(
  table: Table,
  containment: ContainmentKey,
  pid: number,
): Exclude<Membership, "entering"> {
  if (!holdsLeader(table, containment.id)) {
    return "unknown";
  }
  if (table.running.get(containment.id)?.pids.has(pid) === true) {
    return "inside";
  }
  return "outside";
}

function membershipOf(table: Table, canLeave: boolean): ContainmentMembership {
  return {
    canLeave,
    members: ({ id, leader }: ContainmentKey, budget: MemberBudget): Read<Members> => {
      const held = table.running.get(id);
      if (held === undefined || !holdsLeader(table, id)) {
        return { kind: "unreadable", reason: `the leader ${leader} is not in ${id}` };
      }
      const pids = [...new Set([leader, ...held.pids])].sort((left, right) => left - right);
      if (pids.length > budget.processes) {
        return { kind: "unreadable", reason: `${id} holds more than its budget can read` };
      }
      return { kind: "known", value: { mark: held.mark, pids } };
    },
    membership: (containment: ContainmentKey, pid: number): Membership => {
      table.asked.memberships += 1;
      if (pid !== containment.leader) {
        return besideLeader(table, containment, pid);
      }
      if (holdsLeader(table, containment.id)) {
        return "inside";
      }
      return table.leaderless.get(containment.id) ?? "outside";
    },
  };
}

/** What a stop of a running scope finds: no unit while its leader is still entering it, as the scope is not made yet. */
function stopOutcome(table: Table, scope: ScopeName): Exclude<ScopeStopOutcome, "failed"> {
  if (table.leaderless.get(scope) === "entering") {
    if (table.entersAtStop.delete(scope)) {
      table.leaderless.delete(scope);
    }
    return "gone";
  }
  if (table.running.delete(scope)) {
    return "stopped";
  }
  return "gone";
}

/** The test-only controls, over the table. */
function controlsOf(
  table: Table,
  failures: Failures,
): Omit<
  SeatScopesMemory,
  keyof SeatScopes | "running" | "stops" | "stopLeaders" | "limitsPrepared" | "membership" | "asked"
> {
  return {
    failNextPrepare: (message: string): void => {
      failures.prepare = message;
    },
    failNextStops: (count: number): void => {
      failures.stops = count;
    },
    failNextScans: (count: number): void => {
      failures.scans = count;
    },
    seedSurvivor: (scope: ScopeName): void => {
      start(table, scope);
    },
    enter: (scope: ScopeName, pids: readonly number[]): void => {
      for (const pid of pids) {
        table.running.get(scope)?.pids.add(pid);
      }
    },
    loseLeader: (scope: ScopeName): void => {
      table.leaderless.set(scope, "outside");
    },
    holdLeaderEntering: (scope: ScopeName): void => {
      table.leaderless.set(scope, "entering");
    },
    enterAtNextStop: (scope: ScopeName): void => {
      table.entersAtStop.add(scope);
    },
    takeLeader: (scope: ScopeName): void => {
      table.leaderless.delete(scope);
    },
    holdNextScan: (): { answer(): void } => {
      const held = Promise.withResolvers<void>();
      failures.heldScan = held.promise;
      return { answer: (): void => held.resolve() };
    },
  };
}

/**
 * Scopes in memory. With `isCapping` false it is the no-op scope an uncapped seat runs under: `prepare` answers
 * undefined and nothing is ever started. With it true, each prepare starts a scope named after the seat and a
 * counter, wrapped by a stand-in argv and started with `env`, and a stop of a running scope reports `stopped`. Its
 * capabilities are Linux's unless a test gives others, so the features can be run against a host that holds nothing.
 */
function createSeatScopesMemory(options: {
  readonly isCapping: boolean;
  readonly capabilities?: ContainmentCapabilities;
  /** The variables each launch sets, given its scope; none unless given. */
  envOf?(scope: ScopeName): Readonly<Record<string, string>>;
  /** The variables the scopes may set; none unless given. */
  readonly variables?: readonly string[];
  /** Ends the leader a stop named, where the scope it stopped held that leader; absent, a stop ends no process. */
  endLeader?(pid: number): void;
}): SeatScopesMemory {
  const capabilities = options.capabilities ?? EVERY_CAP_HELD;
  const table: Table = {
    running: new Map(),
    leaderless: new Map(),
    entersAtStop: new Set(),
    made: 0,
    asked: { scans: 0, memberships: 0 },
  };
  const stops: ScopeName[] = [];
  const stopLeaders: (number | undefined)[] = [];
  const limitsPrepared: ScopeLimits[] = [];
  const failures: Failures = { stops: 0, scans: 0, prepare: undefined, heldScan: undefined };
  let prepared = 0;
  const envOf = options.envOf ?? ((): Readonly<Record<string, string>> => ({}));
  return {
    capabilities,
    variables: options.variables ?? [],
    get running(): ScopeName[] {
      return [...table.running.values()].map((held) => held.scope);
    },
    stops,
    stopLeaders,
    limitsPrepared,
    asked: table.asked,
    membership: membershipOf(table, capabilities.canLeave),
    ...controlsOf(table, failures),
    prepare: (seat: SeatName, limits: ScopeLimits): ScopeLaunch | undefined => {
      if (failures.prepare !== undefined) {
        const message = failures.prepare;
        failures.prepare = undefined;
        throw new Error(message);
      }
      if (!options.isCapping) {
        return;
      }
      prepared += 1;
      limitsPrepared.push(limits);
      const scope = scopeNameFor(seat, prepared);
      start(table, scope);
      return { scope, argvPrefix: ["seatd-memory-scope", `--scope=${scope}`, "--"], env: envOf(scope) };
    },
    stop: (scope: ScopeName, leader?: number): Promise<ScopeStopOutcome> => {
      stops.push(scope);
      stopLeaders.push(leader);
      if (failures.stops > 0) {
        failures.stops -= 1;
        return Promise.resolve<ScopeStopOutcome>("failed");
      }
      if (leader !== undefined && holdsLeader(table, scope)) {
        options.endLeader?.(leader);
      }
      return Promise.resolve(stopOutcome(table, scope));
    },
    reclaimCommandOf: (scopes: readonly ScopeName[]): string => `seatd-memory-scope stop ${scopes.join(" ")}`,
    listSurvivors: (): Promise<SurvivorScan> => listSurvivors(table, failures),
  };
}

export type { SeatScopesMemory };
export { createSeatScopesMemory, EVERY_CAP_HELD, NO_CAP_HELD };
