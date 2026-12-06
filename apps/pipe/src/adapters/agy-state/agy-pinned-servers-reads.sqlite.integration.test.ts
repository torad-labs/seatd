import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  BRIDGE_SPEC,
  CONVERSATION,
  EMPTIED,
  keptBy,
  metadataWith,
  rowsOf,
  withStore,
} from "./_agy-pinned-store-scene.ts";
import { unpinAgyConversation } from "./agy-pinned-servers.sqlite.ts";

/*
 * How a conversation's row is read beside a running or stopped `agy`: a clean conversation is called clean without
 * waiting for another writer and without anything written to its store (no checkpoint, no WAL created where there
 * was none), its newest row is read through the WAL, and only one with servers to remove takes the write lock.
 */

/** Runs `run` while another connection holds `agy`'s store for writing, as a running `agy` does mid-write. */
async function whileWriteLocked(path: string, run: () => Promise<void>): Promise<void> {
  using writer = new Database(path);
  writer.exec("BEGIN IMMEDIATE");
  try {
    await run();
  } finally {
    writer.exec("ROLLBACK");
  }
}

/** The file's bytes, or none when it does not exist. */
async function bytesAt(path: string): Promise<Uint8Array | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return undefined;
  }
  return await file.bytes();
}

async function storeFilesOf(path: string): Promise<readonly (Uint8Array | undefined)[]> {
  return await Promise.all(["", "-wal", "-shm"].map((suffix) => bytesAt(`${path}${suffix}`)));
}

/**
 * Leaves `path` as an `agy` that stopped mid-session leaves its store: the row's newest version `latest` only in the
 * WAL, beside a database file still holding the one before it, with no connection open.
 */
async function leftByStoppedAgy(path: string, latest: Uint8Array): Promise<void> {
  const live = `${path}.live`;
  await Bun.write(live, Bun.file(path));
  using writer = new Database(live);
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  writer.query("UPDATE trajectory_metadata_blob SET data = ?").run(latest);
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.write(`${path}${suffix}`, Bun.file(`${live}${suffix}`));
  }
}

test("a clean conversation resumes while the checkpoint has copied page one but not the new final page", async () => {
  await withStore([EMPTIED], async (home, path) => {
    const sizeBeforeGrowth = Bun.file(path).size;
    let wal: Uint8Array;
    {
      using writer = new Database(path);
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      writer.exec("CREATE TABLE growth (value TEXT)");
      wal = await Bun.file(`${path}-wal`).bytes();
    }
    // Freeze a checkpoint in progress: the header has the new page count, but the last page is still only in the WAL.
    expect(Bun.file(path).size).toBeGreaterThan(sizeBeforeGrowth);
    const copiedPages = await Bun.file(path).slice(0, sizeBeforeGrowth).bytes();
    await Bun.write(path, copiedPages);
    await Bun.write(`${path}-wal`, wal);
    {
      using reader = new Database(path, { readonly: true });
      expect(reader.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
    }
    expect(await unpinAgyConversation(home, CONVERSATION, keptBy([]))).toEqual({ kind: "clean", removed: 0 });
  });
});

test("a conversation whose newest row, clean, sits in the WAL is read as clean and its store left byte for byte", async () => {
  await withStore([metadataWith(BRIDGE_SPEC)], async (home, path) => {
    await leftByStoppedAgy(path, EMPTIED);
    const [database, wal] = await storeFilesOf(path);
    expect(await unpinAgyConversation(home, CONVERSATION, keptBy([]))).toEqual({ kind: "clean", removed: 0 });
    const [databaseAfter, walAfter] = await storeFilesOf(path);
    expect(databaseAfter).toEqual(database);
    expect(walAfter).toEqual(wal);
  });
});

test("a conversation whose newest row, in the WAL, holds the servers is rewritten from that row", async () => {
  await withStore([EMPTIED], async (home, path) => {
    const latest = metadataWith(BRIDGE_SPEC);
    await leftByStoppedAgy(path, latest);
    const originals: Uint8Array[] = [];
    expect(await unpinAgyConversation(home, CONVERSATION, keptBy(originals))).toEqual({
      kind: "clean",
      removed: 1,
    });
    expect(originals).toEqual([latest]);
    expect(rowsOf(path)).toEqual([EMPTIED]);
  });
});

/**
 * Leaves the closed store at `path` with no WAL and no WAL index beside it. SQLite that deletes them when the last
 * connection closes leaves it so already; Apple's keeps an empty WAL and its index, which hold no row.
 */
async function withoutWalFiles(path: string): Promise<void> {
  for (const suffix of ["-wal", "-shm"]) {
    const file = Bun.file(`${path}${suffix}`);
    if (await file.exists()) {
      await file.delete();
    }
  }
}

/** Leaves the closed store at `path` with an empty WAL beside it, its index there or not, as Apple's SQLite does. */
async function withEmptyWal(path: string, hasIndex: boolean): Promise<void> {
  if (!(await Bun.file(`${path}-wal`).exists())) {
    await Bun.write(`${path}-wal`, "");
  }
  const index = Bun.file(`${path}-shm`);
  if (!hasIndex && (await index.exists())) {
    await index.delete();
  }
}

test("a clean conversation whose store has no WAL is read without creating one", async () => {
  await withStore([EMPTIED], async (home, path) => {
    await withoutWalFiles(path);
    const files = await storeFilesOf(path);
    expect(files.slice(1)).toEqual([undefined, undefined]);
    expect(await unpinAgyConversation(home, CONVERSATION, keptBy([]))).toEqual({ kind: "clean", removed: 0 });
    expect(await storeFilesOf(path)).toEqual(files);
  });
});

test("beside an empty WAL, a clean row leaves the database and the WAL as they were, and a pinned one is rewritten", async () => {
  const pinned = metadataWith(BRIDGE_SPEC);
  for (const hasIndex of [true, false]) {
    await withStore([EMPTIED], async (home, path) => {
      await withEmptyWal(path, hasIndex);
      const [database, wal] = await storeFilesOf(path);
      expect(await unpinAgyConversation(home, CONVERSATION, keptBy([]))).toEqual({
        kind: "clean",
        removed: 0,
      });
      const [databaseAfter, walAfter] = await storeFilesOf(path);
      expect(databaseAfter).toEqual(database);
      expect(walAfter).toEqual(wal);
    });
    await withStore([pinned], async (home, path) => {
      await withEmptyWal(path, hasIndex);
      const originals: Uint8Array[] = [];
      expect(await unpinAgyConversation(home, CONVERSATION, keptBy(originals))).toEqual({
        kind: "clean",
        removed: 1,
      });
      expect(originals).toEqual([pinned]);
      expect(rowsOf(path)).toEqual([EMPTIED]);
    });
  }
});

test("a store reached through a link to its file is read through the WAL beside the file it links to", async () => {
  await withStore([EMPTIED], async (home, path) => {
    // The person keeps the conversation's file elsewhere, and agy's folder holds a link to it.
    const target = `${home}/disk/${CONVERSATION}.db`;
    await Bun.$`mkdir -p ${home}/disk && mv ${path} ${target} && ln -s ${target} ${path}`.quiet();
    await withoutWalFiles(path);
    const latest = metadataWith(BRIDGE_SPEC);
    await leftByStoppedAgy(target, latest);
    const originals: Uint8Array[] = [];
    expect(await unpinAgyConversation(home, CONVERSATION, keptBy(originals))).toEqual({
      kind: "clean",
      removed: 1,
    });
    expect(originals).toEqual([latest]);
    expect(rowsOf(target)).toEqual([EMPTIED]);
  });
});

test("a store reached through a linked folder is read through the WAL beside it", async () => {
  await withStore([EMPTIED], async (home, path) => {
    // The person moved agy's folder to another disk and linked it back.
    await Bun.$`mkdir -p ${home}/disk && mv ${home}/.gemini ${home}/disk/gemini && ln -s ${home}/disk/gemini ${home}/.gemini`.quiet();
    const latest = metadataWith(BRIDGE_SPEC);
    await leftByStoppedAgy(path, latest);
    const originals: Uint8Array[] = [];
    expect(await unpinAgyConversation(home, CONVERSATION, keptBy(originals))).toEqual({
      kind: "clean",
      removed: 1,
    });
    expect(originals).toEqual([latest]);
    expect(rowsOf(path)).toEqual([EMPTIED]);
  });
});

test("a clean conversation is called clean while another writer holds its store", async () => {
  await withStore([EMPTIED], async (home, path) => {
    await whileWriteLocked(path, async () => {
      expect(await unpinAgyConversation(home, CONVERSATION, keptBy([]))).toEqual({
        kind: "clean",
        removed: 0,
      });
    });
  });
});

test("a conversation with servers to take out waits for the write lock, and is left as it was without it", async () => {
  const original = metadataWith(BRIDGE_SPEC);
  await withStore([original], async (home, path) => {
    const originals: Uint8Array[] = [];
    await whileWriteLocked(path, async () => {
      expect(await unpinAgyConversation(home, CONVERSATION, keptBy(originals))).toMatchObject({
        kind: "kept",
      });
    });
    expect(rowsOf(path)).toEqual([original]);
    expect(originals).toEqual([]);
  });
});
