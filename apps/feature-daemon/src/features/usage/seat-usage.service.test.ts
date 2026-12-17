import { describe, expect, test } from "bun:test";
import { ok } from "#kernel/result.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createScopeUsageMemory } from "./scope-usage.memory.ts";
import type { ScopeUse } from "./scope-usage.port.ts";
import { createSeatUsageService, type UsageSeat } from "./seat-usage.service.ts";
import { usageVerbs } from "./seat-usage-verbs.handler.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * `seatUsage` as a caller sees it (28-seat-groups.md): each seat's own scope read in one call, and a seat whose
 * figures cannot be read answered with why in their place. Which seats a call names, and the refusal of a name no
 * seat has, are the root's bridge's, read through the server's test world (dispatch-readings.service.test.ts).
 */

const HOST = { kind: "host" } as const;
const USE: ScopeUse = {
  memoryBytes: 1024,
  cpuUsec: 30,
  cpuUserUsec: 20,
  cpuSystemUsec: 10,
  tasks: 2,
  memoryHigh: 4096,
  memoryMax: undefined,
};

function seatNamed(raw: string): SeatName {
  const seat = parseSeatName(raw);
  if (!seat.ok) {
    throw new Error(`${raw} is not a seat name`);
  }
  return seat.value;
}

function scopeOf(seat: string): ScopeName {
  const scope = parseScopeName(`seatd-spawn-${seat}-0001.scope`);
  if (!scope.ok) {
    throw new Error(`no scope for ${seat}`);
  }
  return scope.value;
}

/** The daemon's seats: one read, one whose scope holds nothing, one that exited, and one with no scope. */
function world(accounting?: "summed"): ReturnType<typeof usageVerbs> {
  const memory = createScopeUsageMemory();
  const scopes = { ...memory, ...(accounting && { accounting }) };
  memory.lay(scopeOf("files"), USE);
  const seats: UsageSeat[] = [
    { seat: seatNamed("files"), pid: 10, scope: scopeOf("files"), hasExited: false },
    { seat: seatNamed("empty"), pid: 11, scope: scopeOf("empty"), hasExited: false },
    { seat: seatNamed("gone"), pid: 12, scope: undefined, hasExited: true },
    { seat: seatNamed("bare"), pid: 13, scope: undefined, hasExited: false },
  ];
  const service = createSeatUsageService({
    seats: { named: () => ok(seats) },
    scopes,
    ...(accounting && { accounting }),
  });
  return usageVerbs({ usage: service });
}

/** The reply to seatUsage for every seat. */
async function usage(): Promise<unknown> {
  return await world().seatUsage.run({ connectionLost: KEPT_CONNECTION, principal: HOST, args: {} });
}

describe("seatUsage", () => {
  test("answers every seat in one reply, figures where the scope reads and a reason where it does not", async () => {
    expect(await usage()).toEqual({
      kind: "reply",
      result: {
        seats: [
          {
            seat: "files",
            scope: scopeOf("files"),
            memoryBytes: 1024,
            cpuUsec: 30,
            cpuUserUsec: 20,
            cpuSystemUsec: 10,
            tasks: 2,
            memoryHigh: 4096,
            memoryMax: null,
          },
          {
            seat: "empty",
            reason: `the seat's scope cannot be read: ${scopeOf("empty")} has no use laid for it`,
          },
          { seat: "gone", reason: "the seat has exited, and its scope ended with it" },
          { seat: "bare", reason: "the seat runs in no scope of its own" },
        ],
      },
    });
  });
});

describe("seatUsage's accounting", () => {
  test("is said only where the host sums a seat's use, so a host that keeps the account answers as it always did", async () => {
    const summed = await world("summed").seatUsage.run({
      connectionLost: KEPT_CONNECTION,
      principal: HOST,
      args: {},
    });
    const accounted = await world().seatUsage.run({
      connectionLost: KEPT_CONNECTION,
      principal: HOST,
      args: {},
    });
    expect(summed).toMatchObject({ kind: "reply", result: { accounting: "summed" } });
    expect(JSON.stringify(accounted)).not.toContain("accounting");
  });
});
