import { Database } from "bun:sqlite";

/*
 * Read-only SQLite adapter over `agy`'s `~/.gemini/antigravity-cli/conversation_summaries.db`.
 */

interface AgySummaryRow {
  readonly conversationId: string;
  readonly title: string;
  readonly stepCount: number;
  readonly workspaceUris: string;
}

/** Lists all non-empty root `agy` conversations ordered by most recently modified. */
async function readAgyConversationSummaries(dbPath: string | undefined): Promise<readonly AgySummaryRow[]> {
  if (dbPath === undefined || !(await Bun.file(dbPath).exists())) {
    return [];
  }
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    return db
      .query<AgySummaryRow, []>(
        "SELECT conversation_id AS conversationId, title, step_count AS stepCount, workspace_uris AS workspaceUris " +
          "FROM conversation_summaries WHERE parent_conversation_id = '' AND step_count > 0 " +
          "ORDER BY last_modified_time DESC",
      )
      .all();
  } catch (error) {
    process.stderr.write(`[seatd-pipe --sync-agy] failed to read ${dbPath}: ${String(error)}\n`);
    return [];
  } finally {
    db?.close();
  }
}

export type { AgySummaryRow };
export { readAgyConversationSummaries };
