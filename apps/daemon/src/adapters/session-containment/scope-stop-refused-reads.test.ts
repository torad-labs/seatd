import { describe, expect, test } from "bun:test";
import { createSessionTable, type SessionTable } from "@seatd/host/_session-table";
import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidIdentity } from "#features/seats/seat-pipe.port.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import type { StopDeps } from "./scope-stop.ts";
import { createSessionScopes } from "./seat-scopes.adapter.ts";
import { createTreeStop } from "./tree-stop.adapter.ts";

/*
 * Stops on a host that refuses this user most reads of a setuid program and of another user's process, giving only its
 * identity, as macOS does: over a scripted process table, the stop of such a program follows it to its end, and the stop
 * of a scope is not held up by one on the seat's terminal that it could not end, nor cut short or held up by one of the
 * seat's own that becomes root's meanwhile.
 */

const ROOT_TAG = "r0a1b2c3d";
const TERMINAL = 34_816;
const PROGRAM = 4000;
const HELPER = 4001;
const ROOTS = 5000;
/** How long a killed process takes to be gone: longer than every round of a stop that waits for none. */
const ENDING_MS = 200;

/** The scope the seat's processes carry. */
function seatScope(): ScopeName {
  const scope = parseScopeName(`seatd-spawn-worker-00aa11bb_${ROOT_TAG}.scope`);
  if (!scope.ok) {
    throw new Error("not a scope's name");
  }
  return scope.value;
}

/** The start the table shows of `pid`; undefined once it has no such process. */
function startOf(table: SessionTable, pid: number): string | undefined {
  const shown = table.facts.identity(pid);
  if (shown.kind !== "known") {
    return undefined;
  }
  return shown.value.start;
}

/** The process `pid` becomes root's: the same life, of which the table gives this user only its identity from here on. */
function giveToRoot({ facts }: SessionTable, pid: number): void {
  const shown = facts.fact(pid);
  if (shown.kind === "known") {
    facts.put(shown.value, {
      environment: {},
      unreadable: ["fact", "children", "environment"],
      isOtherUser: true,
    });
  }
}

/** What a stop is made from over the table, whose processes end by `endedBy` alone, and what each was sent. */
function stopOver(
  table: SessionTable,
  endedBy: SeatSignal,
): {
  readonly deps: Omit<StopDeps, "hold"> & { readonly logger: MemoryLogger };
  readonly sent: readonly (readonly [number, SeatSignal])[];
} {
  const sent: [number, SeatSignal][] = [];
  const signal = ({ pid, start }: PidIdentity, sending: SeatSignal): Promise<void> => {
    if (startOf(table, pid) === start) {
      sent.push([pid, sending]);
      if (sending === endedBy) {
        table.facts.remove(pid);
      }
    }
    return Promise.resolve();
  };
  const deps = {
    facts: table.facts,
    pids: { signal },
    logger: createMemoryLogger(),
    stopTimeoutMs: 0,
    ownProcesses: (): readonly [] => [],
  };
  return { deps, sent };
}

/** The seat's scopes on a host a stop is made from `deps` over. */
function scopesOver(deps: Omit<StopDeps, "hold">): SeatScopes {
  return createSessionScopes({
    ...deps,
    ids: { uuid: () => "unused", token: () => "00aa11bb" },
    root: { tag: ROOT_TAG, isDefault: false },
  });
}

describe("on a host that gives only the identity of a setuid program or another user's process", () => {
  test("the stop of such a program follows it to its end, by its hangup or by its kill", async () => {
    for (const [endedBy, signals] of [
      ["SIGHUP", ["SIGHUP"]],
      ["SIGKILL", ["SIGHUP", "SIGCONT", "SIGSTOP", "SIGKILL"]],
    ] as const) {
      const table = createSessionTable();
      table.put({ pid: PROGRAM, isForeign: true });
      const { deps, sent } = stopOver(table, endedBy);
      const root = { pid: PROGRAM, start: startOf(table, PROGRAM) ?? "" };
      expect(await createTreeStop(deps).stopTree(root, () => []), endedBy).toBe("stopped");
      expect(startOf(table, PROGRAM), endedBy).toBeUndefined();
      expect(sent, endedBy).toEqual(signals.map((signal) => [PROGRAM, signal]));
    }
  });

  test("a read of its identity the host does not answer is not taken for the program's end", async () => {
    const table = createSessionTable();
    table.put({ pid: PROGRAM, isForeign: true });
    const { deps, sent } = stopOver(table, "SIGHUP");
    const root = { pid: PROGRAM, start: startOf(table, PROGRAM) ?? "" };
    let isAnswering = false;
    const identity = (pid: number): Read<ProcessIdentity> => {
      if (isAnswering) {
        return table.facts.identity(pid);
      }
      isAnswering = true;
      return { kind: "unreadable", reason: "the test refused" };
    };
    const trees = createTreeStop({ ...deps, facts: { ...table.facts, identity } });
    expect(await trees.stopTree(root, () => [])).toBe("stopped");
    expect(sent).toEqual([[PROGRAM, "SIGHUP"]]);
  });

  test("the stop of a scope ends the seat's program and leaves out root's process on the seat's terminal", async () => {
    const scope = seatScope();
    const table = createSessionTable();
    table.put({ pid: PROGRAM, terminal: TERMINAL, isSessionLeader: true, scope });
    table.put({ pid: ROOTS, terminal: TERMINAL, isForeign: true });
    const { deps, sent } = stopOver(table, "SIGHUP");
    expect(await scopesOver(deps).stop(scope, PROGRAM)).toBe("stopped");
    expect(sent).toEqual([[PROGRAM, "SIGHUP"]]);
  });
});

test("the stop of a scope hangs up on the leader and its hidden helper though it runs a program as root", async () => {
  const scope = seatScope();
  const table = createSessionTable();
  table.put({ pid: PROGRAM, terminal: TERMINAL, isSessionLeader: true, scope });
  table.put({ pid: HELPER, parent: PROGRAM, isHidden: true });
  table.put({ pid: ROOTS, parent: PROGRAM, isForeign: true });
  const { deps, sent } = stopOver(table, "SIGHUP");
  expect(await scopesOver(deps).stop(scope, PROGRAM)).toBe("stopped");
  expect(sent).toEqual([
    [PROGRAM, "SIGHUP"],
    [HELPER, "SIGHUP"],
  ]);
});

/**
 * Signals that end the seat's program by its hangup and its helper by SIGKILL alone. Its other process becomes root's as
 * `turnsAt` is sent to it, is signalled no more, and ends once the helper it waits for has.
 */
function signalsUntilRoots(table: SessionTable, turnsAt: SeatSignal): StopDeps["pids"] {
  let isRoots = false;
  return {
    signal: ({ pid }: PidIdentity, sending: SeatSignal): Promise<void> => {
      if (pid === ROOTS && (isRoots || sending === turnsAt)) {
        isRoots = true;
        giveToRoot(table, ROOTS);
        return Promise.reject(new Error("the system refused it"));
      }
      if (pid === PROGRAM) {
        table.facts.remove(PROGRAM);
      }
      if (pid === HELPER && sending === "SIGKILL") {
        table.facts.remove(HELPER);
        table.facts.remove(ROOTS);
      }
      return Promise.resolve();
    },
  };
}

test("the stop of a scope goes on when one of its processes becomes root's, and ends a helper only it can find", async () => {
  for (const turnsAt of ["SIGHUP", "SIGSTOP", "SIGKILL"] as const) {
    const scope = seatScope();
    const table = createSessionTable();
    table.put({ pid: PROGRAM, terminal: TERMINAL, isSessionLeader: true, scope });
    // With its environment hidden, it is found only through the program that started it, which ends first.
    table.put({ pid: HELPER, parent: PROGRAM, isHidden: true });
    table.put({ pid: ROOTS, parent: PROGRAM, scope });
    const { deps } = stopOver(table, "SIGHUP");
    const scopes = scopesOver({ ...deps, pids: signalsUntilRoots(table, turnsAt) });
    expect(await scopes.stop(scope, PROGRAM), turnsAt).toBe("stopped");
    expect(startOf(table, HELPER), turnsAt).toBeUndefined();
    const told = deps.logger.lines().map(({ message, fields }) => [message, fields?.pid]);
    expect(told, turnsAt).toEqual([["a stop could not signal a process", ROOTS]]);
  }
});

test("the stop of a scope says it failed as soon as only root's process is left, which it cannot end", async () => {
  const scope = seatScope();
  const table = createSessionTable();
  table.put({ pid: PROGRAM, terminal: TERMINAL, isSessionLeader: true, scope });
  table.put({ pid: ROOTS, parent: PROGRAM, scope });
  const { deps } = stopOver(table, "SIGHUP");
  // Waiting for root's process would outlast the test.
  const waiting = { stopTimeoutMs: 60_000, pids: signalsUntilRoots(table, "SIGHUP") };
  expect(await scopesOver({ ...deps, ...waiting }).stop(scope, PROGRAM)).toBe("failed");
  expect(startOf(table, PROGRAM)).toBeUndefined();
});

test("the stop of a scope waits for a process that takes its kill, though it refused the hangup", async () => {
  const scope = seatScope();
  const table = createSessionTable();
  table.put({ pid: PROGRAM, terminal: TERMINAL, isSessionLeader: true, scope });
  const { deps } = stopOver(table, "SIGHUP");
  const signal = (_: PidIdentity, sending: SeatSignal): Promise<void> => {
    if (sending === "SIGHUP") {
      return Promise.reject(new Error("the system refused it"));
    }
    if (sending === "SIGKILL") {
      setTimeout(() => table.facts.remove(PROGRAM), ENDING_MS);
    }
    return Promise.resolve();
  };
  expect(await scopesOver({ ...deps, pids: { signal } }).stop(scope, PROGRAM)).toBe("stopped");
});
