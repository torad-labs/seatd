import { expect, test } from "bun:test";
import { rowsOf, writeSummariesIndex } from "./_agy-summaries-scene.ts";
import { removeConversationRowsSync } from "./agy-conversation-rows.sqlite.ts";

/*
 * Removing one conversation's rows from the agent's own index of conversations, over a real SQLite file. This
 * protects that every table loses that conversation's rows, full-text search included, that no other conversation
 * loses any, and that an index that is not there is left alone rather than made.
 */

// Table and column names are SQL's, so they are entries rather than object keys.
const KEYS: Readonly<Record<string, string>> = Object.fromEntries([
  ["conversation_summaries", "conversation_id"],
  ["conversations_fts", "conversation_id"],
]);
const OWN = "6d0b1c2e-0f4a-4f39-9c55-1e2b3c4d5e6f";
const OTHER = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
/** The rows the scene writes for each conversation. */
const ROWS_EACH = { summaries: 1, search: 2 };

test("one conversation's rows go from every table, and another conversation's stay", async () => {
  const folder = `/tmp/seatd-agy-rows-${crypto.randomUUID()}`;
  await Bun.$`mkdir ${folder}`.quiet();
  try {
    const path = `${folder}/conversation_summaries.db`;
    writeSummariesIndex(path, [OWN, OTHER]);

    const removed = removeConversationRowsSync(path, { id: OWN, keys: KEYS });

    expect({ removed, own: rowsOf(path, OWN), other: rowsOf(path, OTHER) }).toEqual({
      removed: ROWS_EACH.summaries + ROWS_EACH.search,
      own: { summaries: 0, search: 0 },
      other: ROWS_EACH,
    });
  } finally {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
});

test("an index that is not there is left alone, and none is made", async () => {
  const folder = `/tmp/seatd-agy-rows-${crypto.randomUUID()}`;
  await Bun.$`mkdir ${folder}`.quiet();
  try {
    const path = `${folder}/conversation_summaries.db`;

    expect(removeConversationRowsSync(path, { id: OWN, keys: KEYS })).toBe(0);
    expect(await Bun.file(path).exists()).toBe(false);
  } finally {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
});
