import { Database, SQLiteError } from "bun:sqlite";

/*
 * Read-only SQLite adapter over `agy`'s `~/.gemini/antigravity-cli/conversation_summaries.db`.
 */

interface AgySummaryRow {
  readonly conversationId: string;
  readonly title: string;
  readonly stepCount: number;
  readonly workspaceUris: string;
}

const SQLITE_PRIMARY_CODE_RANGE = 256;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const BUSY_TIMEOUT_MS = 500;
const FIRST_LOCK_BACKOFF_MS = 50;
const LAST_LOCK_BACKOFF_MS = 800;

function isLockContention(error: unknown): boolean {
  if (!(error instanceof SQLiteError)) {
    return false;
  }
  const code = error.errno % SQLITE_PRIMARY_CODE_RANGE;
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

function readSummaries(dbPath: string): readonly AgySummaryRow[] {
  using db = new Database(dbPath, { readonly: true });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db
    .query<AgySummaryRow, []>(
      "SELECT conversation_id AS conversationId, title, step_count AS stepCount, workspace_uris AS workspaceUris " +
        "FROM conversation_summaries WHERE parent_conversation_id = '' AND step_count > 0 " +
        "ORDER BY last_modified_time DESC",
    )
    .all();
}

// Reopen after contention: the busy handler is not installed at open and cannot delay every kind of WAL lock.
async function readUnlockedSummaries(
  dbPath: string,
  delayMs = FIRST_LOCK_BACKOFF_MS,
): Promise<readonly AgySummaryRow[]> {
  try {
    return readSummaries(dbPath);
  } catch (error) {
    if (delayMs > LAST_LOCK_BACKOFF_MS || !isLockContention(error)) {
      throw error;
    }
    await Bun.sleep(delayMs);
    return readUnlockedSummaries(dbPath, delayMs * 2);
  }
}

/**
 * Lists all non-empty root `agy` conversations ordered by most recently modified, or throws when the database is
 * there but cannot be read, so a caller can tell a failed read from no conversations.
 */
async function readAgyConversationSummariesOrThrow(
  dbPath: string | undefined,
): Promise<readonly AgySummaryRow[]> {
  if (dbPath === undefined || !(await Bun.file(dbPath).exists())) {
    return [];
  }
  return await readUnlockedSummaries(dbPath);
}

/** Lists all non-empty root `agy` conversations ordered by most recently modified; a failed read lists none. */
async function readAgyConversationSummaries(dbPath: string | undefined): Promise<readonly AgySummaryRow[]> {
  try {
    return await readAgyConversationSummariesOrThrow(dbPath);
  } catch (error) {
    process.stderr.write(`[seatd-pipe --sync-agy] failed to read ${dbPath}: ${String(error)}\n`);
    return [];
  }
}

export type { AgySummaryRow };
export { readAgyConversationSummaries, readAgyConversationSummariesOrThrow };
