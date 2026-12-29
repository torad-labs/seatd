import type { Database } from "bun:sqlite";
import type { ResourceRepository } from "#features/seats/seat-isolation.repository.ts";
import type { Resource } from "#features/seats/seat-isolation.types.ts";
import { ISOLATION_RESOURCE_ID } from "#kernel/isolation.ts";

// The immutable identity is indexed separately. The complete snapshot is replaced in one
// statement so backend evidence and the state it authorizes never commit separately.
const RESOURCES_MIGRATION_SQL = `CREATE TABLE seat_resources (
  resource_id TEXT PRIMARY KEY, launch_seat TEXT NOT NULL, mode TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
);`;

// Terminal numbers restart with each holder. Old snapshots deliberately have no matching instance.
const RESOURCE_HOLDER_MIGRATION_SQL = `
ALTER TABLE seat_resources ADD COLUMN holder_instance TEXT AS (json_extract(snapshot,'$.holderInstance'));
ALTER TABLE seat_resources ADD COLUMN holder_terminal_id INTEGER AS (json_extract(snapshot,'$.holderTerminalId'));
CREATE INDEX seat_resource_holder ON seat_resources(holder_instance,holder_terminal_id);`;

interface ResourceRow {
  readonly snapshot: string;
  readonly resourceId: string;
}
function decode(row: ResourceRow): Resource {
  const record: Resource = JSON.parse(row.snapshot);
  if (
    record.resourceId !== row.resourceId ||
    !ISOLATION_RESOURCE_ID.test(record.resourceId) ||
    record.mode !== record.pinnedBackendSpec.mode
  ) {
    throw new Error("invalid resource identity");
  }
  return record;
}

function sqliteResources(database: Database): ResourceRepository {
  const select = "SELECT resource_id AS resourceId,snapshot FROM seat_resources";
  const read = database.query<ResourceRow, [string]>(`${select} WHERE resource_id=?`);
  const all = database.query<ResourceRow, []>(`${select} ORDER BY rowid DESC`);
  const add = database.query(
    "INSERT INTO seat_resources(resource_id,launch_seat,mode,snapshot) VALUES(?,?,?,?)",
  );
  const change = database.query(
    `UPDATE seat_resources SET snapshot=?1 WHERE resource_id=?2 AND launch_seat=?3 AND mode=?4
      AND (holder_instance IS NULL OR holder_instance=json_extract(?1,'$.holderInstance'))
      AND (holder_terminal_id IS NULL OR holder_terminal_id=json_extract(?1,'$.holderTerminalId'))`,
  );
  const held = database.query<{ resourceId: string }, [string, number]>(
    `SELECT resource_id AS resourceId FROM seat_resources WHERE holder_instance=? AND holder_terminal_id=?
      AND (json_extract(snapshot,'$.lifecycleState')='active' OR json_extract(snapshot,'$.reason')='holder_mismatch')
      LIMIT 1`,
  );
  return {
    reserve(record: Resource): void {
      add.run(record.resourceId, record.launchSeat, record.mode, JSON.stringify(record));
    },
    update(record: Resource): void {
      const result = change.run(JSON.stringify(record), record.resourceId, record.launchSeat, record.mode);
      if (result.changes !== 1) {
        throw new Error("resource mismatch");
      }
    },
    get(id: string): Resource | undefined {
      const row = read.get(id);
      if (row === null) {
        return;
      }
      return decode(row);
    },
    holds: (instance: string, terminal: number): boolean => held.get(instance, terminal) !== null,
    list: (): readonly Resource[] => all.all().map(decode),
  };
}

export { RESOURCE_HOLDER_MIGRATION_SQL, RESOURCES_MIGRATION_SQL, sqliteResources };
