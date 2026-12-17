import { Database, SQLiteError } from "bun:sqlite";

/*
 * Removes the rows one conversation has in the agent's own SQLite index of its conversations, as `seatd-pipe --check`
 * does for the conversation its run created when the run is not kept (`check-conversation.policy.ts`). The tables
 * and their id columns come from the check data, checked there to be plain names; the id is always bound, never
 * written into the statement. Every table loses its rows in one transaction, so the agent, which writes the same file
 * while other sessions run, sees all of them gone or none. The agent's other rows are never touched.
 */

/** How long to wait for the agent's own writers to let go of the file. */
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_PRIMARY_CODE_RANGE = 256;
const SQLITE_CANTOPEN = 14;

function quoted(name: string): string {
  return `"${name}"`;
}

/**
 * Removes the rows whose id column holds `id` from each of `keys`' tables in the database at `path`; how many went.
 * Nothing when the file is not there. Throws what SQLite says when it cannot.
 */
function removeConversationRowsSync(
  path: string,
  input: { readonly id: string; readonly keys: Readonly<Record<string, string>> },
): number {
  let opened: Database;
  try {
    opened = new Database(path, { readwrite: true, create: false });
  } catch (error: unknown) {
    if (error instanceof SQLiteError && error.errno % SQLITE_PRIMARY_CODE_RANGE === SQLITE_CANTOPEN) {
      return 0;
    }
    throw error;
  }
  using db = opened;
  db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`);
  const removeAll = db.transaction((): number => {
    let removed = 0;
    for (const [table, column] of Object.entries(input.keys)) {
      removed += db.run(`DELETE FROM ${quoted(table)} WHERE ${quoted(column)} = ?`, [input.id]).changes;
    }
    return removed;
  });
  return removeAll.immediate();
}

export { removeConversationRowsSync };
