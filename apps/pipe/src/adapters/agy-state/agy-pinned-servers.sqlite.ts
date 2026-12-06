import { constants, Database } from "bun:sqlite";
import { isOriginalOf } from "./agy-kept-original.policy.ts";
import { type AgyReadMode, agyRootOf, isSessionId, pathUnderRoot } from "./agy-paths.policy.ts";
import { unpinnedBridgeServersOf } from "./agy-pinned-servers.policy.ts";

/*
 * Takes a launcher's dead loopback bridge servers out of one `agy` conversation's own metadata
 * (`agy-pinned-servers.policy.ts`), so the same conversation resumes with the session's MCP folder in their place.
 * It is run before `agy` is asked to resume the conversation: `agy` reads the metadata when a resume opens it, and
 * writes its later rows from what it read. Anything the policy does not recognise is left as it was and the
 * conversation is not called clean.
 *
 * The row is first read without a lock and without write access (`agy` keeps its store in WAL mode, where a reader
 * waits for no writer), so a conversation already clean is called clean even while another `agy` writes to it, and
 * its database and WAL are not written: a read-write connection that is the last to close checkpoints the WAL into
 * the database.
 * A store with no WAL beside the file SQLite opens for it is read immutable, since a read-only open would create the
 * WAL and its index and leave them; with no WAL there is no newer row to miss. One with a WAL is opened read-only and
 * read through it, which writes to neither the database nor the WAL: it marks its read in the WAL's shared-memory
 * index (the `-shm`), creating that index when it is missing, as `agy`'s own readers do. Apple's SQLite keeps an
 * empty WAL and its index beside a closed store, so on macOS a store at rest takes that path; measured there, it
 * leaves the database and the WAL as they were. Only a conversation with
 * servers to remove is opened for writing, takes the write lock, reads the row again under it, and rewrites it.
 *
 * The person's conversation is what cannot be restored, so the row's original bytes are handed to `keepOriginal`
 * under the lock, before the row changes. When they cannot be kept, it throws and the row stays as it was; when
 * something is already where they would be kept, the row changes only if that is an original of this conversation
 * (`isOriginalOf`), so the way back is never an empty, cut off or foreign file. With the original put back, the
 * conversation is as `agy` last wrote it. A launcher told not to read `agy`'s files (`--agy-reads=off`) does not
 * open its store either, so it never writes it.
 */

const CONVERSATIONS_DIR = "antigravity-cli/conversations";
const BUSY_TIMEOUT_MS = 2000;

type AgyUnpinOutcome =
  /** The conversation holds no bridge server, now or from the start. */
  | { readonly kind: "clean"; readonly removed: number }
  /** It could not be made clean, and was left as it was. */
  | { readonly kind: "kept"; readonly reason: string };

type KeptOriginal =
  /** The original is kept whole where it can be put back. */
  | { readonly kind: "saved" }
  /** Something was already where it would be kept: its bytes when it is a regular file, else none. */
  | { readonly kind: "found"; readonly existing: Uint8Array | undefined };

interface UnpinOptions {
  /** Whether `agy`'s own files may be opened at all; with `off` the store is never opened. */
  readonly reads: AgyReadMode;
  /** Keeps the row's original bytes where they can be put back, before it changes; throws when it cannot. */
  keepOriginal(original: Uint8Array): KeptOriginal;
}

interface MetadataRow {
  /** SQLite's own row id: unlike `id`, never NULL, so the UPDATE reaches the row that was read. */
  readonly rowNumber: number;
  readonly metadata: Uint8Array;
}

type RowPlan =
  | AgyUnpinOutcome
  | {
      readonly kind: "unpin";
      readonly row: MetadataRow;
      readonly removed: number;
      readonly metadata: Uint8Array;
    };

function conversationPathOf(home: string | undefined, agySessionId: string): string | undefined {
  if (home === undefined || home.length === 0) {
    return undefined;
  }
  const root = agyRootOf(home);
  if (root === undefined || !isSessionId(agySessionId)) {
    return undefined;
  }
  return pathUnderRoot(root, `${CONVERSATIONS_DIR}/${agySessionId}.db`);
}

/** What the store's metadata rows, as they now stand, call for. */
function rowPlanOf(db: Database): RowPlan {
  const rows = db
    .query<MetadataRow, []>("SELECT rowid AS rowNumber, data AS metadata FROM trajectory_metadata_blob")
    .all();
  const [row, extra] = rows;
  if (row === undefined || extra !== undefined || !(row.metadata instanceof Uint8Array)) {
    return { kind: "kept", reason: `it has ${rows.length} metadata rows, not the one agy writes` };
  }
  const unpinned = unpinnedBridgeServersOf(row.metadata);
  if (unpinned.kind === "refused") {
    return { kind: "kept", reason: unpinned.reason };
  }
  if (unpinned.kind === "clean") {
    return { kind: "clean", removed: 0 };
  }
  return { kind: "unpin", row, removed: unpinned.removed, metadata: unpinned.metadata };
}

function rewrittenUnderLock(db: Database, options: UnpinOptions): AgyUnpinOutcome {
  return db
    .transaction((): AgyUnpinOutcome => {
      const plan = rowPlanOf(db);
      if (plan.kind !== "unpin") {
        return plan;
      }
      const kept = options.keepOriginal(plan.row.metadata);
      if (
        kept.kind === "found" &&
        (kept.existing === undefined || !isOriginalOf(kept.existing, plan.metadata))
      ) {
        return {
          kind: "kept",
          reason:
            "what is already where its original is kept is not an original of it, so nothing could put it back",
        };
      }
      db.query("UPDATE trajectory_metadata_blob SET data = ? WHERE rowid = ?").run(
        plan.metadata,
        plan.row.rowNumber,
      );
      return { kind: "clean", removed: plan.removed };
    })
    .immediate();
}

function immutableOpenOf(path: string): Database {
  const uriPath = path.split("/").map(encodeURIComponent).join("/");
  const db = new Database(
    `file:${uriPath}?immutable=1`,
    constants.SQLITE_OPEN_READONLY + constants.SQLITE_OPEN_URI,
  );
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db;
}

/**
 * What the row calls for, read without writing to the database or its WAL at `path`. SQLite names the WAL after the
 * file it resolves `path` to, a link to the file followed, so the WAL is looked for beside the file SQLite names.
 */
async function seenPlanOf(path: string): Promise<RowPlan> {
  {
    using db = immutableOpenOf(path);
    // The statement names open files without reading page one; the table-valued form reads it without the WAL.
    const named = db
      .query<{ name: string; file: string }, []>("PRAGMA database_list")
      .all()
      .find((entry) => entry.name === "main");
    if (named === undefined) {
      throw new Error("SQLite names no file for it");
    }
    if (!(await Bun.file(`${named.file}-wal`).exists())) {
      return rowPlanOf(db);
    }
  }
  using db = new Database(path, { readonly: true });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return rowPlanOf(db);
}

async function unpinIn(path: string, options: UnpinOptions): Promise<AgyUnpinOutcome> {
  const seen = await seenPlanOf(path);
  if (seen.kind !== "unpin") {
    return seen;
  }
  using db = new Database(path, { readwrite: true, create: false });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return rewrittenUnderLock(db, options);
}

/** Makes `agy`'s conversation `agySessionId` under `home` hold none of a launcher's bridge servers, if it can. */
async function unpinAgyConversation(
  home: string | undefined,
  agySessionId: string,
  options: UnpinOptions,
): Promise<AgyUnpinOutcome> {
  if (options.reads === "off") {
    return { kind: "kept", reason: "agy's own files are not opened here (--agy-reads=off)" };
  }
  const path = conversationPathOf(home, agySessionId);
  if (path === undefined) {
    return { kind: "kept", reason: "no agy home, or the id cannot name a conversation of agy's" };
  }
  if (!(await Bun.file(path).exists())) {
    return { kind: "kept", reason: "agy has no store file for it here" };
  }
  try {
    return await unpinIn(path, options);
  } catch (error: unknown) {
    return { kind: "kept", reason: `its store could not be rewritten (${String(error)})` };
  }
}

export type { AgyUnpinOutcome, UnpinOptions };
export { unpinAgyConversation };
