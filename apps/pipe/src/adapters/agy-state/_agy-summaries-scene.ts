import { Database } from "bun:sqlite";

/*
 * An index of conversations as `agy` keeps one, for tests of removing one conversation's rows from it
 * (`agy-conversation-rows.sqlite.ts`): its summaries table and its full-text search table, keyed by conversation id,
 * in WAL mode, with one summary row and two search rows for each id.
 */

const SEARCH_ROWS_EACH = 2;

/** Makes the index at `path` with rows for each of `ids`. */
function writeSummariesIndex(path: string, ids: readonly string[]): void {
  using db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL DEFAULT '')");
  db.exec("CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, body)");
  for (const id of ids) {
    db.run("INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)", [id, `title ${id}`]);
    for (let chunk = 0; chunk < SEARCH_ROWS_EACH; chunk += 1) {
      db.run("INSERT INTO conversations_fts (conversation_id, body) VALUES (?, ?)", [
        id,
        `chunk ${String(chunk)}`,
      ]);
    }
  }
}

/** How many rows each table of the index at `path` holds for `id`. */
function rowsOf(path: string, id: string): { readonly summaries: number; readonly search: number } {
  using db = new Database(path, { readonly: true });
  const count = (table: string): number =>
    db.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM ${table} WHERE conversation_id = ?`).get(id)
      ?.n ?? 0;
  return { summaries: count("conversation_summaries"), search: count("conversations_fts") };
}

export { rowsOf, writeSummariesIndex };
