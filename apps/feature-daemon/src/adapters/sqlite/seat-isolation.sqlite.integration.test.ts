import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { resourceContract } from "#features/seats/seat-isolation.repository.contract.ts";
import type { Resource } from "#features/seats/seat-isolation.types.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { sqliteResources } from "./seat-isolation.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "./seatd-database.ts";

let store: SeatdDatabase | undefined;
afterEach(() => store?.[Symbol.dispose]());
resourceContract(() => {
  store = openSeatdDatabase({ path: ":memory:" });
  return sqliteResources(store.database);
});

const SCHEMA_BEFORE_HOLDER = 23;
const ID_LENGTH = 32;
function writePreviousStore(path: string, rows: readonly Resource[]): void {
  using database = new Database(path, { create: true, strict: true });
  for (const migration of SEATD_MIGRATIONS.slice(0, SCHEMA_BEFORE_HOLDER)) {
    database.run(migration);
  }
  database.run(`PRAGMA user_version = ${SCHEMA_BEFORE_HOLDER}`);
  const insert = database.query("INSERT INTO seat_resources VALUES (?,?,'ephemeral',?)");
  for (const row of rows) {
    insert.run(row.resourceId, row.launchSeat, JSON.stringify(row));
  }
}

test("upgrade preserves legacy rows without assigning a terminal number to a new holder", async () => {
  const path = `/tmp/seatd-isolation-${crypto.randomUUID()}.db`;
  const resourceId = `res_${"a".repeat(ID_LENGTH)}`;
  const snapshot: Resource = {
    resourceId,
    configRevision: "1",
    cleanupStatus: "quarantined",
    createdAtMs: 0,
    updatedAtMs: 1,
    hasConfirmedProviderReadiness: false,
    hasStartedLaunch: true,
    isHeldLaunch: true,
    launchSeat: "former",
    mode: "ephemeral",
    pinnedBackendSpec: { mode: "ephemeral", root: "/former" },
    lifecycleState: "quarantined",
    reason: "holder_mismatch",
    holderTerminalId: 1,
  };
  const other = { ...snapshot, resourceId: `res_${"b".repeat(ID_LENGTH)}`, holderTerminalId: 2 };
  try {
    writePreviousStore(path, [snapshot, other]);
    using migrated = openSeatdDatabase({ path });
    const ledger = sqliteResources(migrated.database);
    expect(ledger.list()).toEqual([other, snapshot]);
    expect(ledger.holds("new", 1)).toBe(false);
    expect(ledger.holds("new", 2)).toBe(false);
  } finally {
    await Bun.file(path).delete();
  }
});
