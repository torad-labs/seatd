import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { createJournalRepositorySqlite } from "#adapters/sqlite/journal.sqlite.ts";
import { mintJournalSeq } from "#adapters/sqlite/row-values.policy.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { HISTORY_KEPT_MS } from "#features/daemon/history-retention.service.ts";
import { deliveryFor } from "#features/messaging/_delivery-contract-fixtures.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { bootDaemon, makeHome, unwrap } from "./_harness.ts";

/*
 * A daemon started over a database that holds old history, as one from before it was pruned does, gives up the old
 * journal records and the old messages that nothing asks for again, and keeps the rest.
 */

const TEST_MS = 60_000;
const DAY_MS = 86_400_000;
const LONG_AGO = 1000;
const NOW: number = HISTORY_KEPT_MS + DAY_MS;
const BEFORE_THE_FIRST_RECORD = mintJournalSeq(0);

setDefaultTimeout(TEST_MS);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

test("a running daemon prunes history over thirty days old, but no message a retry could still name", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const path = `${home.rootDir}/seatd.db`;
  const old = { state: "failed", enqueuedAt: LONG_AGO } as const;
  {
    using seatd = openSeatdDatabase({ path });
    const outbox = createDeliveryRepositorySqlite({ database: seatd.database });
    outbox.insert(deliveryFor("old", "builder-a", old));
    outbox.insert(deliveryFor("old-keyed", "builder-a", { ...old, idempotencyKey: "task-1" }));
    outbox.insert(deliveryFor("recent", "builder-a", { ...old, enqueuedAt: NOW - DAY_MS }));
    const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => LONG_AGO });
    for (const name of ["first", "second", "newest"]) {
      journal.append({ kind: "attach_write", seat: undefined, episode: undefined, body: { name } });
    }
  }

  const daemon = await bootDaemon(home, { storage: "sqlite-file", clockStartMs: NOW });
  cleanups.add(async (): Promise<void> => {
    await daemon.stop();
  });
  await awaitValue(
    daemon,
    async (): Promise<true | undefined> => {
      const row = await daemon.host.deliveryStatus("old");
      if (row.ok) {
        return undefined;
      }
      return true;
    },
    { what: "the old message pruned" },
  );
  expect(unwrap(await daemon.host.deliveryStatus("old-keyed")).state).toBe("failed");
  expect(unwrap(await daemon.host.deliveryStatus("recent")).state).toBe("failed");
  expect(await daemon.stop()).toBe(0);

  using after = openSeatdDatabase({ path });
  const journal = createJournalRepositorySqlite({ database: after.database, now: () => NOW });
  // The newest record stays however old it is, so no sequence is given twice.
  expect(journal.since(BEFORE_THE_FIRST_RECORD, 10).map((entry) => entry.body)).toEqual([{ name: "newest" }]);
});
