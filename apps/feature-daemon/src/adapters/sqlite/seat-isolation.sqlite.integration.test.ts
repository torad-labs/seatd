import { afterEach } from "bun:test";
import { resourceContract } from "#features/seats/seat-isolation.repository.contract.ts";
import { sqliteResources } from "./seat-isolation.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "./seatd-database.ts";

let store: SeatdDatabase | undefined;
afterEach(() => store?.[Symbol.dispose]());
resourceContract(() => {
  store = openSeatdDatabase({ path: ":memory:" });
  return sqliteResources(store.database);
});
