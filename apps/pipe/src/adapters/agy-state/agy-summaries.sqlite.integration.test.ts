import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readAgyConversationSummaries, readAgyConversationSummariesOrThrow } from "./agy-summaries.sqlite.ts";

const LOCK_HOLD_MS = 100;

test("a busy WAL database is read in the same mirror pass after the writer releases it", async () => {
  const directory = `/tmp/seatd-agy-summaries-${crypto.randomUUID()}`;
  await Bun.$`mkdir ${directory}`.quiet();
  const path = `${directory}/conversation_summaries.db`;
  try {
    const writer = new Database(path);
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA locking_mode = EXCLUSIVE;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT, title TEXT, step_count INTEGER, workspace_uris TEXT,
          parent_conversation_id TEXT, last_modified_time INTEGER
        );
        INSERT INTO conversation_summaries VALUES ('root', 'Project', 1, '[]', '', 0);
      `);
      // An exclusive WAL writer keeps its lock after commit, until its connection closes.
      const reading = readAgyConversationSummaries(path);
      const released = Bun.sleep(LOCK_HOLD_MS).then(() => writer.close());
      const [rows] = await Promise.all([reading, released]);
      expect(rows).toEqual([{ conversationId: "root", title: "Project", stepCount: 1, workspaceUris: "[]" }]);
    } finally {
      writer.close();
    }
  } finally {
    await Bun.$`rm -rf ${directory}`.quiet();
  }
});

test("a database that is there but cannot be read is told apart from one with no conversations", async () => {
  const directory = `/tmp/seatd-agy-summaries-${crypto.randomUUID()}`;
  await Bun.$`mkdir ${directory}`.quiet();
  const path = `${directory}/conversation_summaries.db`;
  try {
    expect(await readAgyConversationSummariesOrThrow(path)).toEqual([]);
    await Bun.write(path, "not a database, written whole by something else");
    await expect(readAgyConversationSummariesOrThrow(path)).rejects.toThrow();
    // The one-shot mirror still reads a broken database as no conversations, as before.
    expect(await readAgyConversationSummaries(path)).toEqual([]);
  } finally {
    await Bun.$`rm -rf ${directory}`.quiet();
  }
});
