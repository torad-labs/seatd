import type { Database } from "bun:sqlite";
import type { JsonObject } from "@seatd/protocol/json-value.types";

const runPageSize = 50;

const initialCursor: { before: number; offset: number } = { before: Number.MAX_SAFE_INTEGER, offset: 0 };

function cursor(query: URLSearchParams, key: keyof typeof initialCursor): number {
  const value = query.get(key);
  if (value === null) {
    return initialCursor[key];
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`Invalid ${key}`);
  }
  return number;
}

function present(row: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
}

function exists(db: Database, table: string): boolean {
  return db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== null;
}

const endpointPhase = `CASE WHEN record->>'$.settled' THEN 'closed'
 WHEN record->>'$.cancelled' OR record->>'$.fault' IS NOT NULL THEN 'settling'
 ELSE 'starting' END`;

function ended(
  db: Database,
  { id, phase, revision }: Pick<Summary, "id" | "phase" | "revision">,
): JsonObject {
  if (phase !== "closed" || revision === 0) {
    return {};
  }
  return (
    db
      .query<JsonObject, [string, number]>(
        "SELECT entry->>'$.at' AS ended FROM reaction_entries WHERE run=? AND seq=?",
      )
      .get(id, revision) ?? {}
  );
}

// Batch admission has an ordering but no wall clock. Keep unstarted items at
// started=0 and use their insertion order rather than inventing a timestamp.
function runs(db: Database): string {
  let batch = "NULL AS batch";
  let join = "";
  let slots = "";
  let exclude = "";
  if (exists(db, "batch_items")) {
    batch = "i.client AS batch";
    join = "LEFT JOIN batch_items i ON i.run=r.run";
    slots = `UNION ALL SELECT i.run,i.state,0,0,i.client,i.rowid,b.plan->>'$.name',i.disposition,NULL,NULL,NULL
      FROM batch_items i JOIN batches b ON b.id=i.client
      WHERE NOT EXISTS (SELECT 1 FROM reaction_runs r WHERE r.run=i.run)`;
    exclude = "AND NOT EXISTS (SELECT 1 FROM batch_items i WHERE i.run=e.run)";
  }
  let endpoints = "";
  if (exists(db, "endpoints")) {
    endpoints = `UNION ALL SELECT e.run,${endpointPhase},0,record->>'$.started',NULL,e.rowid,
       record->>'$.plan.name',CASE WHEN record->>'$.fault' IS NOT NULL THEN 'failure' END,NULL,NULL,NULL
       FROM endpoints e WHERE NOT EXISTS (SELECT 1 FROM reaction_runs r WHERE r.run=e.run) ${exclude}`;
  }
  return `SELECT r.run AS id,r.phase,r.revision,r.started,${batch},r.rowid AS arrival,
     admission->>'$.plan.name' AS name,snapshot->>'$.disposition' AS disposition,
     CASE WHEN phase='choosing' THEN snapshot->>'$.choice.role' END AS role,
     CASE WHEN phase='choosing' THEN snapshot->>'$.choice.decision' END AS decision,
     CASE WHEN phase='choosing' THEN coalesce(snapshot->>'$.choice.policyMode','human') END AS policyMode
     FROM reaction_runs r ${join} ${slots} ${endpoints}`;
}

interface Summary extends JsonObject {
  id: string;
  phase: string;
  revision: number;
  children: string;
}

function list(db: Database, query: URLSearchParams): JsonObject {
  let links = "NULL AS parent,'[]' AS children";
  if (exists(db, "extension_links")) {
    links = `(SELECT l.id FROM extension_links l WHERE l.child=s.id) AS parent,
      (SELECT json_group_array(child ORDER BY port) FROM extension_links l WHERE l.id=s.id) AS children`;
  }
  const phase = query.get("phase") ?? "";
  const rows = db
    .query<Summary, [string, string, string, number]>(
      `WITH source AS (${runs(db)}),
       summaries AS (SELECT s.*,${links} FROM source s WHERE (?='' OR phase=?))
       SELECT id,name,phase,revision,started,batch,disposition,role,decision,policyMode,parent,children FROM summaries
       WHERE instr(lower(id || ' ' || name || ' ' || coalesce(batch,'') || ' ' || coalesce(parent,'') || ' ' || children),lower(?))>0
       ORDER BY CASE WHEN policyMode='human' THEN 0
         WHEN disposition IN ('failure','failed','expired','exhausted','uncertain','invalidated') THEN 1
         ELSE 2 END,started DESC,arrival DESC,id DESC LIMIT ${runPageSize + 1} OFFSET ?`,
    )
    .all(phase, phase, query.get("q") ?? "", cursor(query, "offset"));
  const page = rows.slice(0, runPageSize).map(({ children, ...row }) => {
    const ids: string[] = JSON.parse(children);
    return {
      ...present(row),
      ...ended(db, row),
      ...(ids.length > 0 && { children: ids }),
    };
  });
  return { runs: page, more: rows.length > runPageSize };
}

export { cursor, ended, endpointPhase, exists, list, present };
