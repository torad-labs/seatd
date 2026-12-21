import { Database } from "bun:sqlite";
import { agyFixturePathOf } from "./_agy-state-fixture.ts";

/*
 * `agy`'s conversation summaries as it keeps them, for tests that run the mirror over a home of their own: the
 * database in WAL mode, which the test adds a conversation to as `agy` does when one starts.
 */

interface SummariesScene {
  /** Adds a root conversation in `workspace`, as `agy` does when it starts one. */
  add(conversationId: string, details: { readonly title: string; readonly workspace: string }): void;
  /** Gives a conversation a new title, as `agy` does when it names one. */
  rename(conversationId: string, title: string): void;
  close(): void;
}

function openSummariesScene(home: string): SummariesScene {
  const store = new Database(agyFixturePathOf(home, "antigravity-cli/conversation_summaries.db"));
  store.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, workspace_uris TEXT,
      parent_conversation_id TEXT, last_modified_time INTEGER
    );
  `);
  return {
    add: (conversationId: string, details: { readonly title: string; readonly workspace: string }): void => {
      store
        .query("INSERT INTO conversation_summaries VALUES (?, ?, 1, ?, '', ?)")
        .run(conversationId, details.title, JSON.stringify([`file://${details.workspace}`]), Date.now());
    },
    rename: (conversationId: string, title: string): void => {
      store
        .query(
          "UPDATE conversation_summaries SET title = ?, last_modified_time = ? WHERE conversation_id = ?",
        )
        .run(title, Date.now(), conversationId);
    },
    close: (): void => {
      store.close();
    },
  };
}

export type { SummariesScene };
export { openSummariesScene };
