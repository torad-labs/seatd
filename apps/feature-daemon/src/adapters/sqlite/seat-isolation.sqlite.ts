import type { Database } from "bun:sqlite";
import type { ResourceRepository } from "#features/seats/seat-isolation.repository.ts";
import type { Resource } from "#features/seats/seat-isolation.types.ts";

// The immutable identity is indexed separately. The complete snapshot is replaced in one
// statement so backend evidence and the state it authorizes never commit separately.
const RESOURCE = /^res_[a-f0-9]{32}$/u;
const RESOURCES_MIGRATION_SQL = `CREATE TABLE seat_resources (
  resource_id TEXT PRIMARY KEY, launch_seat TEXT NOT NULL, mode TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
);`;

interface ResourceRow {
  readonly snapshot: string;
  readonly resourceId: string;
}
function decode(row: ResourceRow): Resource {
  const record: Resource = JSON.parse(row.snapshot);
  if (
    record.resourceId !== row.resourceId ||
    !RESOURCE.test(record.resourceId) ||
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
    "UPDATE seat_resources SET snapshot=? WHERE resource_id=? AND launch_seat=? AND mode=?",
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
    list: (): readonly Resource[] => all.all().map(decode),
  };
}

export { RESOURCES_MIGRATION_SQL, sqliteResources };
