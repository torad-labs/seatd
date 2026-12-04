import { Database } from "bun:sqlite";
import { type AgyReadMode, agyRootOf, isSessionId, pathUnderRoot } from "./agy-paths.policy.ts";
import { unpinnedBridgeServersOf } from "./agy-pinned-servers.policy.ts";

/*
 * Takes a launcher's dead loopback bridge servers out of one `agy` conversation's own metadata
 * (`agy-pinned-servers.policy.ts`), so the same conversation resumes with the session's MCP folder in their place.
 * It is run before `agy` is asked to resume the conversation: `agy` reads the metadata when a resume opens it, and
 * writes its later rows from what it read. The one row is rewritten in a transaction; anything the policy does not
 * recognise is left as it was and the conversation is not called clean.
 *
 * The person's conversation is what cannot be restored, so the row's original bytes are handed to `keepOriginal`
 * inside the transaction, before the row changes; when they cannot be kept, it throws, the transaction rolls back and
 * the row stays as it was. With the original put back, the conversation is as `agy` last wrote it. A launcher told
 * not to read `agy`'s files (`--agy-reads=off`) does not open its store either, so it never writes it.
 */

const CONVERSATIONS_DIR = "antigravity-cli/conversations";
const BUSY_TIMEOUT_MS = 2000;

type AgyUnpinOutcome =
  /** The conversation holds no bridge server, now or from the start. */
  | { readonly kind: "clean"; readonly removed: number }
  /** It could not be made clean, and was left as it was. */
  | { readonly kind: "kept"; readonly reason: string };

interface UnpinOptions {
  /** Whether `agy`'s own files may be opened at all; with `off` the store is never opened. */
  readonly reads: AgyReadMode;
  /** Keeps the row's original bytes where they can be put back, before it changes; throws when it cannot. */
  keepOriginal(original: Uint8Array): void;
}

interface MetadataRow {
  /** SQLite's own row id: unlike `id`, never NULL, so the UPDATE reaches the row that was read. */
  readonly rowNumber: number;
  readonly metadata: Uint8Array;
}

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

function unpinIn(path: string, options: UnpinOptions): AgyUnpinOutcome {
  using db = new Database(path, { readwrite: true, create: false });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db
    .transaction((): AgyUnpinOutcome => {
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
      options.keepOriginal(row.metadata);
      db.query("UPDATE trajectory_metadata_blob SET data = ? WHERE rowid = ?").run(
        unpinned.metadata,
        row.rowNumber,
      );
      return { kind: "clean", removed: unpinned.removed };
    })
    .immediate();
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
    return unpinIn(path, options);
  } catch (error: unknown) {
    return { kind: "kept", reason: `its store could not be rewritten (${String(error)})` };
  }
}

export type { AgyUnpinOutcome, UnpinOptions };
export { unpinAgyConversation };
