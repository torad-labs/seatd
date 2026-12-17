import { afterAll, describe, expect, test } from "bun:test";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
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

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`${raw} is not an absolute path`);
  }
  return parsed.value;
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

/** A token is 32 random bytes as hex. */
const TOKEN_HEX_LENGTH = 64;
const CALLER_TOKEN = "c".repeat(TOKEN_HEX_LENGTH);
/** A row's environment as a daemon from before the fix stored it: a caller's tokens beside its own variable. */
const DIRTY_ENV = JSON.stringify(
  Object.fromEntries([
    ["SEATD_SEAT_TOKEN", CALLER_TOKEN],
    ["TORAD_ATTACH_TOKEN", CALLER_TOKEN],
    ["TORAD_SEATD_MAX_SEATS", "1"],
    ["TORAD_ATTACH_TOKEN=x", CALLER_TOKEN],
    ["FOO", "bar"],
  ]),
);
/** The row's own variable, which it keeps. */
const OWN_ENV: Readonly<Record<string, string>> = Object.fromEntries([["FOO", "bar"]]);
/** A cell no environment reads from, which the daemon leaves as the operator will find it. */
const DAMAGED_ENV = "{not json";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat: ${raw}`);
  }
  return parsed.value;
}

/** A row in `seat_declarations` as an earlier daemon wrote it, its env cell as given. */
function storeRow(folder: string, seat: string, env: string): void {
  using earlier = openSeatdDatabase({ path: `${folder}/seatd.db` });
  earlier.database
    .query(
      "INSERT INTO seat_declarations (seat, provider, work_dir, effort, extra_args, declared_at, updated_at, env) VALUES (?, 'claude', '/work', 'high', '[]', 1, 1, ?)",
    )
    .run(seat, env);
}

function envCellOf(folder: string, seat: string): string | null | undefined {
  using later = openSeatdDatabase({ path: `${folder}/seatd.db` });
  return later.database
    .query<{ env: string | null }, [string]>("SELECT env FROM seat_declarations WHERE seat = ?")
    .get(seat)?.env;
}

describe("the declarations an earlier daemon stored", () => {
  test("a row that kept a caller's tokens holds none at rest once the daemon has opened the database, and keeps its own variables", async () => {
    const folder = newFolder();
    storeRow(folder, "builder-a", DIRTY_ENV);

    await using stack = new AsyncDisposableStack();
    const storage = openDaemonStorage(folder, stack);
    const read = storage.declarations.get(seatNamed("builder-a"));
    await stack.disposeAsync();

    expect(read?.ok === true && read.value.env).toEqual(OWN_ENV);
    expect(JSON.parse(envCellOf(folder, "builder-a") ?? "null")).toEqual(OWN_ENV);
  });

  test("a row holding only what is no authority, the role token's former name among it, stays byte for byte", async () => {
    const folder = newFolder();
    // Spaced as no rewrite would write it, so any rewrite of the cell shows.
    const kept = '{ "TORAD_ROLE_TOKEN": "role", "TORAD_ATTACH_PREFIX": "b", "FOO": "bar" }';
    storeRow(folder, "builder-a", kept);

    await using stack = new AsyncDisposableStack();
    const storage = openDaemonStorage(folder, stack);
    const read = storage.declarations.get(seatNamed("builder-a"));
    await stack.disposeAsync();

    expect(read?.ok === true && read.value.env).toEqual(JSON.parse(kept));
    expect(envCellOf(folder, "builder-a")).toBe(kept);
  });

  test("a row whose env cell is damaged stays as it was stored", async () => {
    const folder = newFolder();
    storeRow(folder, "builder-a", DAMAGED_ENV);

    await using stack = new AsyncDisposableStack();
    const storage = openDaemonStorage(folder, stack);
    const read = storage.declarations.get(seatNamed("builder-a"));
    await stack.disposeAsync();

    expect(read?.ok).toBe(false);
    expect(envCellOf(folder, "builder-a")).toBe(DAMAGED_ENV);
  });
});
