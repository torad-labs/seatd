import type { Database } from "bun:sqlite";
import type {
  SessionBinding,
  SessionBindingRepository,
} from "#features/sessions/session-binding.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";

const SESSION_BINDING_MIGRATION_SQL = `CREATE TABLE session_bindings (
  seat TEXT PRIMARY KEY, owner TEXT NOT NULL, session_id TEXT NOT NULL, path TEXT NOT NULL,
  device TEXT NOT NULL, inode TEXT NOT NULL, template TEXT NOT NULL, previous_session_id TEXT
);`;

interface BindingRow {
  readonly owner: string;
  readonly sessionId: string;
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly template: string;
  readonly previousSessionId: string | null;
}

export function createSessionBindingRepositorySqlite(database: Database): SessionBindingRepository {
  const read = database.query<
    BindingRow,
    [string]
  >(`SELECT owner, session_id AS sessionId, path, device, inode,
    template, previous_session_id AS previousSessionId FROM session_bindings WHERE seat = ?`);
  const write = database.query(`INSERT OR REPLACE INTO session_bindings
    (seat, owner, session_id, path, device, inode, template, previous_session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const remove = database.query("DELETE FROM session_bindings WHERE seat = ?");
  return {
    get: (seat: SeatName): SessionBinding | undefined => {
      const binding = read.get(seat);
      if (binding === null) {
        return undefined;
      }
      return { ...binding, seat, previousSessionId: binding.previousSessionId ?? undefined };
    },
    put: (binding: SessionBinding): void => {
      write.run(
        binding.seat,
        binding.owner,
        binding.sessionId,
        binding.path,
        binding.device,
        binding.inode,
        binding.template,
        binding.previousSessionId ?? null,
      );
    },
    remove: (seat: SeatName): void => {
      remove.run(seat);
    },
    transaction: (change: () => void): void => {
      database.transaction(change)();
    },
  };
}
export { SESSION_BINDING_MIGRATION_SQL };
