import { describe, expect, test } from "bun:test";
import { createSessionTable, type SessionTable } from "@seatd/host/_session-table";
import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidIdentity } from "#features/seats/seat-pipe.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import type { StopDeps } from "./scope-stop.ts";
import { createSessionScopes } from "./seat-scopes.adapter.ts";
import { createTreeStop } from "./tree-stop.adapter.ts";

/*
 * Stops on a host that refuses this user most reads of a setuid program and of another user's process, giving only its
 * identity, as macOS does: over a scripted process table, the stop of such a program follows it to its end, and the stop
 * of a scope is not held up by one on the seat's terminal that it could not end.
 */

const ROOT_TAG = "r0a1b2c3d";
const TERMINAL = 34_816;
const PROGRAM = 4000;
const ROOTS = 5000;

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

/** What a stop is made from over the table, whose processes end by `endedBy` alone, and what each was sent. */
function stopOver(
  table: SessionTable,
  endedBy: SeatSignal,
): { readonly deps: Omit<StopDeps, "hold">; readonly sent: readonly (readonly [number, SeatSignal])[] } {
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
    const scopes = createSessionScopes({
      ...deps,
      ids: { uuid: () => "unused", token: () => "00aa11bb" },
      root: { tag: ROOT_TAG, isDefault: false },
    });
    expect(await scopes.stop(scope, PROGRAM)).toBe("stopped");
    expect(sent).toEqual([[PROGRAM, "SIGHUP"]]);
  });
});
