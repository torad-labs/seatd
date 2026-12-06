import { expect, test } from "bun:test";
import {
  BRIDGE_SPEC,
  bytes,
  CONVERSATION,
  EMPTIED,
  field,
  type KeptOriginal,
  keptBy,
  LIST_SPEC,
  metadataHolding,
  metadataWith,
  rowsOf,
  SPEC_NAME,
  SPEC_URL,
  withStore,
} from "./_agy-pinned-store-scene.ts";
import { unpinAgyConversation } from "./agy-pinned-servers.sqlite.ts";

/*
 * The store edge of taking a dead launcher's bridge servers out of an `agy` conversation: the one metadata row is
 * rewritten in `agy`'s own database file only once its original is kept where it can be put back, and a file it does
 * not recognise, or whose original cannot be kept, is left byte for byte as it was. Keeping the original on disk,
 * once and owner-only, is `first-original-file.adapter.ts`'s; here each original handed over is held as it came.
 * How the store is read, beside `agy` and its WAL, is `agy-pinned-servers-reads.sqlite.integration.test.ts`'s.
 */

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
