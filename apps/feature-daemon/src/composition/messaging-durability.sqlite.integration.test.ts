import { afterAll } from "bun:test";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import {
  type OutboxStorage,
  runMessagingDurabilityContract,
} from "#composition/server-world/messaging-durability.contract.ts";

// The same service scenarios as the memory outbox, each on a fresh seatd.db. A restart opens a new
// repository over the same database, so nothing the first one cached carries over. Each database is
// closed once the file's tests have run.
const databases = new DisposableStack();
afterAll(() => {
  databases.dispose();
});

function outboxOver(seatd: SeatdDatabase): OutboxStorage {
  return { open: () => createDeliveryRepositorySqlite({ database: seatd.database }) };
}

runMessagingDurabilityContract("the SQLite outbox", () =>
  outboxOver(databases.use(openSeatdDatabase({ path: ":memory:" }))),
);
