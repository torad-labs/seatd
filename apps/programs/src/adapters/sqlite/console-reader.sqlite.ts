import { historical } from "./drain.sqlite.ts";

/** Each request sees a single snapshot, without holding a WAL reader between requests. */
function consoleReader(root: string): ReturnType<typeof historical> {
  const db = historical(`${root}/workflows.sqlite`);
  db.run("PRAGMA query_only=ON");
  return db;
}

export { consoleReader };
