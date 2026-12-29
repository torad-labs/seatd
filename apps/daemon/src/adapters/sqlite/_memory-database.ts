import type { Database } from "bun:sqlite";
import { afterAll } from "bun:test";
import { openSeatdDatabase } from "./seatd-database.ts";

/**
 * Opens a test file's in-memory databases, which all stay open until the file's tests are done. A test file calls it
 * once itself, so its databases close with that file and not with another.
 */
export function memoryDatabases(): () => Database {
  const databases = new DisposableStack();
  afterAll(() => databases.dispose());
  return (): Database => databases.use(openSeatdDatabase({ path: ":memory:" })).database;
}
