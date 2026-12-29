import { expect, test } from "bun:test";
import { createSessionTable, type SessionTable } from "@seatd/host/_session-table";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createSessionMembership } from "@seatd/host/session-membership";
import type { HolderProcess } from "#features/seats/holder-process.types.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { DAEMON_PID, load } from "./_daemon-config-rig.ts";
import { type Containment, containmentOf } from "./containment.ts";

/*
 * The session containment a daemon composes knows the daemon's own process and the holder that answered it last, so a
 * seat whose scope only they carry, as when both were started by hand inside it, is a seat with nothing left in it.
 */

const HOLDER = 6000;
const SCAN_MS = 1000;

/** The containment of a daemon whose holder is what `holder` answers at the time. */
function containmentOver(table: SessionTable, holder: () => HolderProcess | undefined): Containment {
  const { facts } = table;
  return containmentOf(load(["HOME", "/h"]), {
    host: { platform: "darwin", facts, membership: createSessionMembership({ facts }) },
    ids: { uuid: () => "unused", token: () => "00aa11bb" },
    logger: createMemoryLogger(),
    holding: {
      get holderProcess(): HolderProcess | undefined {
        return holder();
      },
    },
    parts: {},
    plan: { kind: "session" },
  });
}

/** The scope a launch of a seat is given, whose name holds the daemon's root. */
function scopeOfSeat(scopes: Containment["scopes"]): ScopeName {
  const seat = parseSeatName("worker");
  if (!seat.ok) {
    throw new Error("not a seat's name");
  }
  const launch = scopes.prepare(seat.value, {});
  if (launch === undefined) {
    throw new Error("no scope was made for the seat");
  }
  return launch.scope;
}

test("a seat's scope that only the daemon and its present holder carry is no survivor", async () => {
  const table = createSessionTable();
  let holder: HolderProcess | undefined;
  const { scopes } = containmentOver(table, () => holder);
  const scope = scopeOfSeat(scopes);
  table.put({ pid: DAEMON_PID, scope });
  expect(await scopes.listSurvivors(SCAN_MS)).toEqual({ kind: "known", scopes: [] });

  table.put({ pid: HOLDER, scope });
  expect(await scopes.listSurvivors(SCAN_MS)).toEqual({ kind: "known", scopes: [scope] });
  const read = table.facts.fact(HOLDER);
  if (read.kind !== "known") {
    throw new Error("the table lost its holder");
  }
  holder = { kind: "life", life: { pid: HOLDER, start: read.value.start } };
  expect(await scopes.listSurvivors(SCAN_MS)).toEqual({ kind: "known", scopes: [] });
  holder = { kind: "pidOnly", pid: HOLDER };
  expect(await scopes.listSurvivors(SCAN_MS)).toEqual({ kind: "known", scopes: [] });
  holder = { kind: "brokenWelcome", pid: HOLDER };
  expect(await scopes.listSurvivors(SCAN_MS)).toEqual({ kind: "known", scopes: [scope] });
});
