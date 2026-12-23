import { Database } from "bun:sqlite";
import type { UnpinOptions } from "./agy-pinned-servers.sqlite.ts";

type KeptOriginal = ReturnType<UnpinOptions["keepOriginal"]>;

/*
 * A conversation store as `agy` keeps it, for the tests of taking a dead launcher's bridge servers out of it
 * (`agy-pinned-servers.sqlite.ts`): one metadata row, in WAL mode, under a home of the test's own.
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

/** Lays the store of `conversation` under `home`, with those metadata rows. */
async function layStore(
  home: string,
  conversation: string,
  rows: readonly Uint8Array[],
  rowId: (index: number) => string | null = (index: number): string => `row-${index}`,
): Promise<string> {
  const folder = `${home}/.gemini/antigravity-cli/conversations`;
  const path = `${folder}/${conversation}.db`;
  await Bun.$`mkdir -p ${folder}`.quiet();
  using db = new Database(path, { create: true });
  // As agy keeps its conversations: in WAL mode, where a reader waits for no writer.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))");
  rows.forEach((metadata, index) => {
    db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)").run(rowId(index), metadata);
  });
  return path;
}

async function withStore(
  rows: readonly Uint8Array[],
  run: (home: string, path: string) => Promise<void>,
  rowId?: (index: number) => string | null,
): Promise<void> {
  const home = `/tmp/seatd-agy-unpin-${crypto.randomUUID()}`;
  try {
    await run(home, await layStore(home, CONVERSATION, rows, rowId));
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

export type { KeptOriginal };
export {
  BRIDGE_SPEC,
  bytes,
  CONVERSATION,
  EMPTIED,
  field,
  keptBy,
  LIST_SPEC,
  layStore,
  metadataHolding,
  metadataWith,
  rowsOf,
  SPEC_NAME,
  SPEC_URL,
  withStore,
};
