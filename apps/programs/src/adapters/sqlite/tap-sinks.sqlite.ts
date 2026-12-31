import type { WorkflowStore } from "./workflows.sqlite.ts";

const TAP_SINKS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS tap_sinks(
    root TEXT PRIMARY KEY,
    destination TEXT NOT NULL);`;

function validRunId(id: unknown): string {
  if (typeof id !== "string" || id.length === 0 || id.includes("\0")) {
    throw new Error("Expected observation run");
  }
  return id;
}

function hasTable(db: WorkflowStore["db"], tableName: string): boolean {
  return db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName) !== null;
}

interface ParentRunHop {
  readonly parent: string;
  readonly trigger?: string | undefined;
  readonly revision?: number | undefined;
}

function parentRunHopOf(db: WorkflowStore["db"], id: string): ParentRunHop | undefined {
  if (hasTable(db, "batch_items")) {
    const batchRow = db
      .query<{ client: string }, [string]>("SELECT client FROM batch_items WHERE run=? LIMIT 1")
      .get(id);
    if (batchRow !== null) {
      return { parent: batchRow.client };
    }
  }
  if (hasTable(db, "extension_links")) {
    const linkRow = db
      .query<{ id: string; trigger: string | null; revision: number | null }, [string]>(
        "SELECT id, json_extract(pin,'$.trigger') AS trigger, json_extract(pin,'$.revision') AS revision FROM extension_links WHERE child=? LIMIT 1",
      )
      .get(id);
    if (linkRow !== null) {
      return {
        parent: linkRow.id,
        ...(typeof linkRow.trigger === "string" &&
          linkRow.trigger.length > 0 && { trigger: linkRow.trigger }),
        ...(typeof linkRow.revision === "number" &&
          Number.isSafeInteger(linkRow.revision) && { revision: linkRow.revision }),
      };
    }
  }
  if (hasTable(db, "spawned_loops")) {
    const loopRow = db
      .query<{ parent: string; operation: string }, [string]>(
        "SELECT parent, operation FROM spawned_loops WHERE child=? LIMIT 1",
      )
      .get(id);
    if (loopRow !== null) {
      return {
        parent: loopRow.parent,
        ...(loopRow.operation.length > 0 && { trigger: loopRow.operation }),
      };
    }
  }
  return undefined;
}

function parentRunOf(db: WorkflowStore["db"], id: string): string | undefined {
  return parentRunHopOf(db, id)?.parent;
}

function bindTapSink(
  db: WorkflowStore["db"],
  options: { readonly root: string; readonly destination: string },
): void {
  const rootId = validRunId(options.root);
  const { destination } = options;
  if (typeof destination !== "string" || !destination.startsWith("/") || destination.includes("\0")) {
    throw new Error("Expected an absolute destination path");
  }
  db.transaction(() => {
    const prior = db
      .query<{ destination: string }, [string]>("SELECT destination FROM tap_sinks WHERE root=?")
      .get(rootId);
    if (prior !== null) {
      if (prior.destination !== destination) {
        throw new Error("Conflicting observation sink destination");
      }
      return;
    }
    db.run("INSERT INTO tap_sinks(root,destination) VALUES(?,?)", [rootId, destination]);
  }).immediate();
}

function resolveTapSink(db: WorkflowStore["db"], id: string): string | undefined {
  const visited = new Set<string>();
  let current: string | undefined = id;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const sink = db
      .query<{ destination: string }, [string]>("SELECT destination FROM tap_sinks WHERE root=?")
      .get(current);
    if (sink !== null) {
      return sink.destination;
    }
    current = parentRunOf(db, current);
  }
  return undefined;
}

function listTapSinkRuns(db: WorkflowStore["db"]): { readonly run: string; readonly destination: string }[] {
  if (db.query("SELECT 1 FROM tap_sinks LIMIT 1").get() === null) {
    return [];
  }
  const runs = db
    .query<{ run: string }, []>("SELECT run FROM reaction_runs WHERE principal='host' ORDER BY started,run")
    .all();
  const matched: { readonly run: string; readonly destination: string }[] = [];
  for (const { run } of runs) {
    const destination = resolveTapSink(db, run);
    if (destination !== undefined) {
      matched.push({ run, destination });
    }
  }
  return matched;
}

export type { ParentRunHop };
export { bindTapSink, listTapSinkRuns, parentRunHopOf, parentRunOf, resolveTapSink, TAP_SINKS_SCHEMA };
