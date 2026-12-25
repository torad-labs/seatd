import { afterAll, describe, expect, test } from "bun:test";
import { runJournalPruneContract } from "#kernel/journal.repository.contract.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createJournalRepositorySqlite } from "./journal.sqlite.ts";
import { mintJournalSeq } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/** Two readings of the wall clock, in ms, the earlier one first. */
const EARLIER_NOW = 1000;
const LATER_NOW = 2000;
const BEFORE_THE_FIRST_RECORD = mintJournalSeq(0);

const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

runJournalPruneContract("the SQLite journal", {
  create: (now: () => number) =>
    createJournalRepositorySqlite({
      database: openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database,
      now,
    }),
  start: BEFORE_THE_FIRST_RECORD,
});

describe("the SQLite journal repository", () => {
  test("pages by sequence, preserving timestamps and order even for tied appends", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    let at = EARLIER_NOW;
    const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => at });
    const parsed = parseSeatName("eli-1");
    if (!parsed.ok) {
      throw new Error("seat name in test setup is not canonical");
    }
    const start = { kind: "seatd_daemon_started", seat: undefined, episode: undefined } as const;
    const first = journal.append({ ...start, body: { pid: 4242 } });
    const tied = journal.append({ ...start, body: {} });
    at = LATER_NOW;
    const last = journal.append({
      kind: "attach_write",
      seat: parsed.value,
      episode: undefined,
      body: { byteCount: 4 },
    });
    expect(tied).toBeGreaterThan(first);
    expect(last).toBeGreaterThan(tied);
    expect(journal.since(BEFORE_THE_FIRST_RECORD, 2)).toEqual([
      { ...start, seq: first, at: EARLIER_NOW, body: { pid: 4242 } },
      { ...start, seq: tied, at: EARLIER_NOW, body: {} },
    ]);
    expect(journal.since(first, 10)).toEqual([
      { ...start, seq: tied, at: EARLIER_NOW, body: {} },
      {
        seq: last,
        at: LATER_NOW,
        kind: "attach_write",
        seat: parsed.value,
        episode: undefined,
        body: { byteCount: 4 },
      },
    ]);
    expect(journal.since(last, 10)).toEqual([]);
  });
});
