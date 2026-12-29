import { afterAll, describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { absolute } from "#kernel/_seat-names.ts";
import { openStorage, type Storage } from "./daemon-storage.ts";

/** `seatd.db` holds every declared seat's launch environment, so its owner alone reads it. */
const OWNER_ONLY_FILE_MODE = 0o600;
/** What a umask of 022, the usual one, makes of a file created 0666. */
const WORLD_READABLE_FILE_MODE = 0o644;
/** The permission bits of a mode, without its file-type bits. */
const PERMISSION_BITS = 0o777;
/** A umask that takes no bit away, so a file comes out as open as whatever made it asked. */
const PERMISSIVE_UMASK = 0;
/** The database and the two files SQLite keeps beside it in WAL mode. */
const DATABASE_FILES: readonly string[] = ["seatd.db", "seatd.db-wal", "seatd.db-shm"];
const NOW_MS = 1000;

const folders: string[] = [];

// The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go when all of them
// are done.
afterAll(() => {
  for (const folder of folders.splice(0)) {
    Bun.spawnSync(["rm", "-rf", folder]);
  }
});

function newFolder(): string {
  const folder = `/tmp/seatd-storage-${crypto.randomUUID()}`;
  Bun.spawnSync(["mkdir", "-p", folder]);
  folders.push(folder);
  return folder;
}

/**
 * Runs `open` under a umask that removes nothing, and puts the process's own back before anything else runs: `open`
 * is synchronous, so no other test creates a file in between.
 */
function underPermissiveUmask<T>(open: () => T): T {
  const before = process.umask(PERMISSIVE_UMASK);
  try {
    return open();
  } finally {
    process.umask(before);
  }
}

/** The permission bits of each of the database's files in `folder`. */
async function modesIn(folder: string): Promise<readonly number[]> {
  // Distinct bits make the low three octal digits the remainder; the rules refuse bitwise operators.
  return await Promise.all(
    DATABASE_FILES.map(
      async (name) => (await Bun.file(`${folder}/${name}`).stat()).mode % (PERMISSION_BITS + 1),
    ),
  );
}

function openDaemonStorage(folder: string, stack: AsyncDisposableStack): Storage {
  return openStorage(
    {
      kind: "sqlite",
      databasePath: absolute(`${folder}/seatd.db`),
      logger: createMemoryLogger(),
      now: () => NOW_MS,
    },
    stack,
  );
}

describe("the daemon's database files", () => {
  test("a fresh database, its -wal and its -shm are readable by their owner alone, whatever the umask", async () => {
    const folder = newFolder();
    await using stack = new AsyncDisposableStack();
    underPermissiveUmask(() => openDaemonStorage(folder, stack));

    expect(await modesIn(folder)).toEqual(DATABASE_FILES.map(() => OWNER_ONLY_FILE_MODE));
  });

  test("an earlier daemon's files, wider than owner-only and with the -wal and -shm a crash leaves, are narrowed when the daemon opens them", async () => {
    const folder = newFolder();
    // A connection still open keeps its -wal and -shm, as a daemon that never closed its database leaves them. A
    // daemon from before the files were made owner-only left them as its umask made them.
    using earlier = openSeatdDatabase({ path: `${folder}/seatd.db` });
    Bun.spawnSync(["chmod", "644", ...DATABASE_FILES.map((name) => `${folder}/${name}`)]);
    expect(await modesIn(folder)).toEqual(DATABASE_FILES.map(() => WORLD_READABLE_FILE_MODE));

    await using stack = new AsyncDisposableStack();
    openDaemonStorage(folder, stack);

    expect(await modesIn(folder)).toEqual(DATABASE_FILES.map(() => OWNER_ONLY_FILE_MODE));
    expect(earlier.database.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
  });
});
