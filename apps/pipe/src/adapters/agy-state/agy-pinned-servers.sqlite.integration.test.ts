import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type UnpinOptions, unpinAgyConversation } from "./agy-pinned-servers.sqlite.ts";

type KeptOriginal = ReturnType<UnpinOptions["keepOriginal"]>;

/*
 * The store edge of taking a dead launcher's bridge servers out of an `agy` conversation: the one metadata row is
 * rewritten in `agy`'s own database file only once its original is kept where it can be put back, and a file it does
 * not recognise, or whose original cannot be kept, is left byte for byte as it was. Keeping the original on disk,
 * once and owner-only, is `first-original-file.adapter.ts`'s; here each original handed over is held as it came.
 */

const CONVERSATION = "8fbb9b4a-c811-4044-83fc-829ee10c94a1";
const encoder = new TextEncoder();

const SEVEN_BITS = 0x80;
const LENGTH_DELIMITED = 2;
const TAG_SHIFT = 8;

function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= SEVEN_BITS) {
    out.push((rest % SEVEN_BITS) + SEVEN_BITS);
    rest = Math.floor(rest / SEVEN_BITS);
  }
  out.push(rest);
  return out;
}

/** A length-delimited protobuf field, as `agy` writes each message and string in its metadata. */
function field(number: number, value: Uint8Array | string): number[] {
  let encoded = value;
  if (typeof encoded === "string") {
    encoded = encoder.encode(encoded);
  }
  return [...varint(number * TAG_SHIFT + LENGTH_DELIMITED), ...varint(encoded.length), ...encoded];
}

function bytes(...parts: number[][]): Uint8Array {
  return Uint8Array.from(parts.flat());
}

/** The way from a conversation's metadata to the server list as it now stands, `10.11.1.57.3`, outermost first. */
const TRAJECTORY_CURRENT = 10;
const RUN_CONFIG = 11;
const CONFIG_BODY = 1;
const SERVERS_BLOCK = 57;
const BLOCK_LIST = 3;
const CURRENT_LIST_PATH: readonly number[] = [
  TRAJECTORY_CURRENT,
  RUN_CONFIG,
  CONFIG_BODY,
  SERVERS_BLOCK,
  BLOCK_LIST,
];
const LIST_SPEC = 2;
const SPEC_NAME = 1;
const SPEC_URL = 6;

/** Metadata whose current server list holds `list`. */
function metadataHolding(list: Uint8Array): Uint8Array {
  return CURRENT_LIST_PATH.toReversed().reduce((inner, number) => bytes(field(number, inner)), list);
}

function metadataWith(spec: Uint8Array): Uint8Array {
  return metadataHolding(bytes(field(LIST_SPEC, spec)));
}

const BRIDGE_SPEC = bytes(
  field(SPEC_NAME, "ccd_turn"),
  field(SPEC_URL, "http://127.0.0.1:46861/mcp/ccd_turn"),
);
const EMPTIED = metadataHolding(new Uint8Array());

async function withStore(
  rows: readonly Uint8Array[],
  run: (home: string, path: string) => Promise<void>,
  rowId: (index: number) => string | null = (index: number): string => `row-${index}`,
): Promise<void> {
  const home = `/tmp/seatd-agy-unpin-${crypto.randomUUID()}`;
  const path = `${home}/.gemini/antigravity-cli/conversations/${CONVERSATION}.db`;
  await Bun.$`mkdir -p ${home}/.gemini/antigravity-cli/conversations`.quiet();
  try {
    {
      using db = new Database(path, { create: true });
      // As agy keeps its conversations: in WAL mode, where a reader waits for no writer.
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))");
      rows.forEach((metadata, index) => {
        db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)").run(rowId(index), metadata);
      });
    }
    await run(home, path);
  } finally {
    await Bun.$`rm -rf ${home}`.quiet();
  }
}

function rowsOf(path: string): readonly Uint8Array[] {
  using db = new Database(path, { readonly: true });
  return db
    .query<{ metadata: Uint8Array }, []>("SELECT data AS metadata FROM trajectory_metadata_blob ORDER BY id")
    .all()
    .map((row) => new Uint8Array(row.metadata));
}

/** The originals a run hands over to be kept, in order, as they came. */
function keptBy(originals: Uint8Array[]): UnpinOptions {
  return {
    reads: "session",
    keepOriginal: (original: Uint8Array): KeptOriginal => {
      originals.push(Uint8Array.from(original));
      return { kind: "saved" };
    },
  };
}

test("a conversation's bridge servers are taken out of agy's own store, and a second run finds it clean", async () => {
  await withStore([metadataWith(BRIDGE_SPEC)], async (home, path) => {
    const kept = keptBy([]);
    expect(await unpinAgyConversation(home, CONVERSATION, kept)).toEqual({ kind: "clean", removed: 1 });
    expect(rowsOf(path)).toEqual([EMPTIED]);
    expect(await unpinAgyConversation(home, CONVERSATION, kept)).toEqual({ kind: "clean", removed: 0 });
  });
});

test("the one row is rewritten even when its id is NULL, which SQLite allows in a text primary key", async () => {
  await withStore(
    [metadataWith(BRIDGE_SPEC)],
    async (home, path) => {
      expect(await unpinAgyConversation(home, CONVERSATION, keptBy([]))).toEqual({
        kind: "clean",
        removed: 1,
      });
      expect(rowsOf(path)).toEqual([EMPTIED]);
    },
    () => null,
  );
});

test("the row's original is handed over byte for byte while the store still holds it, before the row changes", async () => {
  const original = metadataWith(BRIDGE_SPEC);
  await withStore([original], async (home, path) => {
    const storeWhenKept: Uint8Array[][] = [];
    const originals: Uint8Array[] = [];
    await unpinAgyConversation(home, CONVERSATION, {
      reads: "session",
      keepOriginal: (bytesKept: Uint8Array): KeptOriginal => {
        storeWhenKept.push([...rowsOf(path)]);
        originals.push(Uint8Array.from(bytesKept));
        return { kind: "saved" };
      },
    });
    expect(storeWhenKept).toEqual([[original]]);
    expect(originals).toEqual([original]);
    expect(rowsOf(path)).toEqual([EMPTIED]);
  });
});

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

test("what is already where the original is kept, when it is no original of the conversation, leaves the row as it was", async () => {
  const original = metadataWith(BRIDGE_SPEC);
  const notOriginals: readonly (Uint8Array | undefined)[] = [
    new Uint8Array(),
    original.slice(0, original.length - 1),
    EMPTIED,
    metadataHolding(bytes(field(LIST_SPEC, BRIDGE_SPEC), field(LIST_SPEC, bytes(field(SPEC_NAME, "kept"))))),
    undefined,
  ];
  for (const existing of notOriginals) {
    await withStore([original], async (home, path) => {
      const outcome = await unpinAgyConversation(home, CONVERSATION, {
        reads: "session",
        keepOriginal: (): KeptOriginal => ({ kind: "found", existing }),
      });
      expect(outcome).toMatchObject({ kind: "kept" });
      expect(rowsOf(path)).toEqual([original]);
    });
  }
});

test("a first original already kept lets the row be rewritten, though a later launcher gave it another port", async () => {
  const first = metadataWith(BRIDGE_SPEC);
  const later = metadataWith(
    bytes(field(SPEC_NAME, "ccd_turn"), field(SPEC_URL, "http://127.0.0.1:39273/mcp/ccd_turn")),
  );
  await withStore([later], async (home, path) => {
    const outcome = await unpinAgyConversation(home, CONVERSATION, {
      reads: "session",
      keepOriginal: (): KeptOriginal => ({ kind: "found", existing: first }),
    });
    expect(outcome).toEqual({ kind: "clean", removed: 1 });
    expect(rowsOf(path)).toEqual([EMPTIED]);
  });
});

test("when the original cannot be kept, the row is not touched", async () => {
  const original = metadataWith(BRIDGE_SPEC);
  await withStore([original], async (home, path) => {
    const outcome = await unpinAgyConversation(home, CONVERSATION, {
      reads: "session",
      keepOriginal: (): KeptOriginal => {
        throw new Error("no space left on device");
      },
    });
    expect(outcome).toMatchObject({ kind: "kept" });
    expect(rowsOf(path)).toEqual([original]);
  });
});

test("a launcher told not to read agy's files leaves its store as it was", async () => {
  const original = metadataWith(BRIDGE_SPEC);
  await withStore([original], async (home, path) => {
    const originals: Uint8Array[] = [];
    const outcome = await unpinAgyConversation(home, CONVERSATION, { ...keptBy(originals), reads: "off" });
    expect(outcome).toMatchObject({ kind: "kept" });
    expect(rowsOf(path)).toEqual([original]);
    expect(originals).toEqual([]);
  });
});

test("a store with metadata in a shape agy is not known to write is left untouched, and nothing is kept", async () => {
  const rows = [metadataWith(BRIDGE_SPEC), metadataWith(BRIDGE_SPEC)];
  await withStore(rows, async (home, path) => {
    const originals: Uint8Array[] = [];
    expect(await unpinAgyConversation(home, CONVERSATION, keptBy(originals))).toMatchObject({ kind: "kept" });
    expect(rowsOf(path)).toEqual(rows);
    expect(originals).toEqual([]);
  });
});

test("a conversation agy does not keep is reported, not created", async () => {
  await withStore([], async (home) => {
    expect(await unpinAgyConversation(home, "not-here", keptBy([]))).toMatchObject({ kind: "kept" });
    expect(await Bun.file(`${home}/.gemini/antigravity-cli/conversations/not-here.db`).exists()).toBe(false);
  });
});
