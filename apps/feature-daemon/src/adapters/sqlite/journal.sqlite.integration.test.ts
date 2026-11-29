import { describe, expect, test } from "bun:test";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createJournalRepositorySqlite } from "./journal.sqlite.ts";
import { mintJournalSeq } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/** Two readings of the wall clock, in ms, the earlier one first. */
const EARLIER_NOW = 1000;
const LATER_NOW = 2000;
const APPEND_NOW = 5000;
const BEFORE_THE_FIRST_RECORD = mintJournalSeq(0);

/** The journal port ships no contract suite, so this file states the behaviors directly. */
describe("the SQLite journal repository", () => {
  test("an append assigns the next sequence and stamps the time", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => APPEND_NOW });
    const first = journal.append({
      kind: "seatd_daemon_started",
      seat: undefined,
      episode: undefined,
      body: { pid: 4242 },
    });
    const second = journal.append({
      kind: "seatd_daemon_started",
      seat: undefined,
      episode: undefined,
      body: {},
    });
    expect(second).toBeGreaterThan(first);
    expect(journal.since(BEFORE_THE_FIRST_RECORD, 10)).toEqual([
      {
        seq: first,
        at: APPEND_NOW,
        kind: "seatd_daemon_started",
        seat: undefined,
        episode: undefined,
        body: { pid: 4242 },
      },
      {
        seq: second,
        at: APPEND_NOW,
        kind: "seatd_daemon_started",
        seat: undefined,
        episode: undefined,
        body: {},
      },
    ]);
  });

  test("since returns records above the sequence, oldest first, honoring the limit", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    let at = EARLIER_NOW;
    const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => at });
    const parsed = parseSeatName("eli-1");
    if (!parsed.ok) {
      throw new Error("seat name in test setup is not canonical");
    }
    const first = journal.append({
      kind: "attach_write",
      seat: parsed.value,
      episode: undefined,
      body: { byteCount: 3 },
    });
    at = LATER_NOW;
    const second = journal.append({
      kind: "attach_write",
      seat: parsed.value,
      episode: undefined,
      body: { byteCount: 4 },
    });
    expect(journal.since(first, 10).map((entry) => entry.seq)).toEqual([second]);
    expect(journal.since(BEFORE_THE_FIRST_RECORD, 1).map((entry) => entry.seq)).toEqual([first]);
    expect(journal.since(second, 10)).toEqual([]);
  });
});
