import { describe, expect, test } from "bun:test";
import { createSessionTable, type SessionTable } from "@seatd/host/_session-table";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl, PidIdentity, PidPresence } from "#features/seats/seat-pipe.port.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import { createSessionGroups } from "./group-containment.adapter.ts";
import type { OwnProcess } from "./own-processes.ts";
import { createSessionScopes } from "./seat-scopes.adapter.ts";

/*
 * A daemon started by hand inside a seat carries that seat's scope id, as everything started in the seat does, and so
 * does a terminal holder an earlier build of it started. Neither is the seat's: over a scripted process table, a stop
 * of the seat ends the seat's processes and signals neither of them nor what they run, and no scan counts them.
 */

const ROOT_TAG = "r0a1b2c3d";
const TERMINAL = 34_816;
const LEADER = 4000;
const LEFT_TERMINAL = 4001;
const IGNORES_HANGUP = 4002;
const DAEMON = 5000;
const SEAT_READER = 5001;
const DAEMON_COMMAND = 5002;
const HOLDER = 6000;
const HIDDEN_SEAT = 6001;
const PLACED_SEAT = 6002;
/** A start the table gives no process, as of a holder whose pid another process has now. */
const ANOTHER_START = "1";
const SCAN_MS = 1000;

function scopeOf(slug: string): ScopeName {
  const scope = parseScopeName(`seatd-spawn-${slug}-00aa11bb_${ROOT_TAG}.scope`);
  if (!scope.ok) {
    throw new Error(`not a scope's name: ${slug}`);
  }
  return scope.value;
}

const SCOPE = scopeOf("worker");
const OTHER_SCOPE = scopeOf("other");

/** The start the table gave `pid`, which names its life. */
function startOf(table: SessionTable, pid: number): string {
  const fact = table.facts.fact(pid);
  if (fact.kind !== "known") {
    throw new Error(`the table has no process ${pid}`);
  }
  return fact.value.start;
}

/** The host's signals over the table: a hangup or a kill ends a process, unless it ignores the hangup. */
function signalsOver(table: SessionTable): { readonly pids: PidControl; readonly signalled: Set<number> } {
  const signalled = new Set<number>();
  const isThere = (target: PidIdentity): boolean => {
    const fact = table.facts.fact(target.pid);
    return fact.kind === "known" && fact.value.start === target.start;
  };
  return {
    signalled,
    pids: {
      startOf: (pid: number): Promise<string | undefined> => Promise.resolve(startOf(table, pid)),
      presenceOf: (): Promise<PidPresence> => Promise.resolve("unknown"),
      signal: (target: PidIdentity, signal: SeatSignal): Promise<void> => {
        if (isThere(target)) {
          signalled.add(target.pid);
          if (signal === "SIGKILL" || (signal === "SIGHUP" && target.pid !== IGNORES_HANGUP)) {
            table.facts.remove(target.pid);
          }
        }
        return Promise.resolve();
      },
    },
  };
}

/** Session scopes over the table, for a daemon whose own processes are `own`. */
function scopesOver(
  table: SessionTable,
  own: () => readonly OwnProcess[],
): { readonly scopes: SeatScopes; readonly signalled: ReadonlySet<number> } {
  const { pids, signalled } = signalsOver(table);
  const scopes = createSessionScopes({
    facts: table.facts,
    pids,
    ids: { uuid: () => "unused", token: () => "00aa11bb" },
    logger: createMemoryLogger(),
    root: { tag: ROOT_TAG, isDefault: false },
    stopTimeoutMs: 0,
    ownProcesses: own,
  });
  return { scopes, signalled };
}

/** The seat's own processes: its leader, one that left its terminal, and one that ignores its hangup. */
function putSeat(table: SessionTable, parent?: number): void {
  table.put({
    pid: LEADER,
    ...(parent !== undefined && { parent }),
    terminal: TERMINAL,
    isSessionLeader: true,
    scope: SCOPE,
  });
  table.put({ pid: LEFT_TERMINAL, scope: SCOPE });
  table.put({ pid: IGNORES_HANGUP, parent: LEADER, terminal: TERMINAL, scope: SCOPE });
}

/** A daemon run by hand in the seat's shell, and what it started: its seat reader, and a command that inherits all. */
function putDaemon(table: SessionTable): void {
  table.put({ pid: DAEMON, parent: LEADER, terminal: TERMINAL, scope: SCOPE });
  table.put({ pid: SEAT_READER, parent: DAEMON, terminal: TERMINAL });
  table.put({ pid: DAEMON_COMMAND, parent: DAEMON, terminal: TERMINAL, scope: SCOPE });
}

/** The holder that daemon started, carrying the seat's id, with a seat whose environment is hidden and one whose is not. */
function putHolder(table: SessionTable, parent?: number): void {
  table.put({ pid: HOLDER, ...(parent !== undefined && { parent }), scope: SCOPE });
  table.put({ pid: HIDDEN_SEAT, parent: HOLDER, isHidden: true });
  table.put({ pid: PLACED_SEAT, parent: HOLDER, scope: OTHER_SCOPE });
}

function isRunning(table: SessionTable, pid: number): boolean {
  return table.facts.fact(pid).kind === "known";
}

const SEATS: number[] = [LEADER, LEFT_TERMINAL, IGNORES_HANGUP];

describe("a stop of the seat a daemon was started in", () => {
  test("ends every process of the seat and signals neither the daemon, nor the holder, nor what they run", async () => {
    const table = createSessionTable();
    putSeat(table);
    putDaemon(table);
    putHolder(table, DAEMON);
    const holder = { pid: HOLDER, start: startOf(table, HOLDER) };
    const { scopes, signalled } = scopesOver(table, () => [{ pid: DAEMON }, holder]);
    expect(await scopes.stop(SCOPE, LEADER)).toBe("stopped");
    expect([...signalled].sort()).toEqual(SEATS);
    expect(SEATS.filter((pid) => isRunning(table, pid))).toEqual([]);
  });

  test("finds nothing left once only the daemon and the holder carry the seat's id", async () => {
    const table = createSessionTable();
    table.put({ pid: DAEMON, scope: SCOPE });
    putHolder(table);
    const holder = { pid: HOLDER, start: startOf(table, HOLDER) };
    const { scopes, signalled } = scopesOver(table, () => [{ pid: DAEMON }, holder]);
    expect(await scopes.stop(SCOPE)).toBe("gone");
    expect([...signalled]).toEqual([]);
  });

  test("ends a seat the holder runs, where the daemon was started in it and the holder in an earlier one", async () => {
    const table = createSessionTable();
    table.put({ pid: HOLDER, scope: OTHER_SCOPE });
    putSeat(table, HOLDER);
    putDaemon(table);
    const holder = { pid: HOLDER, start: startOf(table, HOLDER) };
    const { scopes, signalled } = scopesOver(table, () => [{ pid: DAEMON }, holder]);
    expect(await scopes.stop(SCOPE)).toBe("stopped");
    expect([...signalled].sort()).toEqual(SEATS);
  });

  test("ends a process of the seat the host gave the pid of a holder that is gone", async () => {
    const table = createSessionTable();
    putSeat(table);
    const gone = { pid: LEFT_TERMINAL, start: ANOTHER_START };
    const { scopes, signalled } = scopesOver(table, () => [{ pid: DAEMON }, gone]);
    expect(await scopes.stop(SCOPE)).toBe("stopped");
    expect([...signalled].sort()).toEqual(SEATS);
  });
});

describe("a scan while the daemon and the holder carry a seat's id", () => {
  test("counts that seat only while a process of the seat's own runs", async () => {
    const table = createSessionTable();
    table.put({ pid: DAEMON, scope: SCOPE });
    putHolder(table);
    const holder = { pid: HOLDER, start: startOf(table, HOLDER) };
    const { scopes } = scopesOver(table, () => [{ pid: DAEMON }, holder]);
    expect(await scopes.listSurvivors(SCAN_MS)).toEqual({ kind: "known", scopes: [OTHER_SCOPE] });
    table.put({ pid: LEFT_TERMINAL, scope: SCOPE });
    expect(await scopes.listSurvivors(SCAN_MS)).toEqual({
      kind: "known",
      scopes: [OTHER_SCOPE, SCOPE].sort(),
    });
  });

  test("names a command that ends the seat's processes by hand and leaves out both of them", () => {
    const { scopes } = scopesOver(createSessionTable(), () => [{ pid: DAEMON }, { pid: HOLDER }]);
    expect(scopes.reclaimCommandOf([SCOPE])).toContain(`awk '$1 != ${DAEMON} && $1 != ${HOLDER} {print $1}'`);
  });

  test("reads the seat's group as inactive once nothing of the seat's own runs in it", async () => {
    const table = createSessionTable();
    const group = parseSeatGroup("team");
    if (!group.ok) {
      throw new Error("not a group's name");
    }
    table.put({ pid: DAEMON, scope: SCOPE, group: "team" });
    const groups = createSessionGroups({ facts: table.facts, ownProcesses: () => [{ pid: DAEMON }] });
    expect(await groups.read(group.value)).toMatchObject({ ok: true, value: { isActive: false, tasks: 0 } });
    table.put({ pid: LEFT_TERMINAL, scope: SCOPE, group: "team" });
    expect(await groups.read(group.value)).toMatchObject({ ok: true, value: { isActive: true, tasks: 1 } });
  });
});
