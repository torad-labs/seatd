import type { Database } from "bun:sqlite";
import type { JsonObject } from "@seatd/protocol/json-value.types";

import type { Cut } from "../../run/reactions.types.ts";
import { active, available } from "./console-targets.sqlite.ts";

// Only inspect snapshots with outstanding callbacks. Classify before pagination,
// using the same epoch, receipt and endpoint checks as the reply form.
function answerable(db: Database): string[] {
  const now = Date.now();
  let endpoint = "NULL";
  if (exists(db, "endpoints")) {
    endpoint = "(SELECT record FROM endpoints WHERE run=r.run)";
  }
  const rows = db
    .query<{ run: string; launch: string; snapshot: string; record: string | null }, [number]>(
      `SELECT run,launch_key AS launch,snapshot,${endpoint} AS record FROM reaction_runs r
     WHERE phase!='closed' AND deadline>? AND json_valid(snapshot) AND run IN
       (SELECT run FROM reaction_awakeables WHERE status='pending')`,
    )
    .all(now);
  return rows
    .filter(({ run, launch, snapshot, record }) => {
      const cut: Cut = JSON.parse(snapshot);
      return (
        (!record || active(JSON.parse(record), run, launch)) &&
        Object.values(cut.awakeables ?? {}).some((callback) => available(cut, callback, now))
      );
    })
    .map(({ run }) => run);
}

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
  let batch = "NULL AS batch,NULL AS slot";
  let join = "";
  let slots = "";
  let exclude = "";
  if (exists(db, "batch_items")) {
    const slot = "coalesce((SELECT slot FROM batch_replacements WHERE supersedes=i.run),i.id)";
    batch = `i.client AS batch,${slot} AS slot`;
    join = "LEFT JOIN batch_items i ON i.run=r.run";
    slots = `UNION ALL SELECT i.run,i.state,0,0,i.client,${slot},i.rowid,b.plan->>'$.name',i.disposition,NULL,NULL,NULL
      FROM batch_items i JOIN batches b ON b.id=i.client
      WHERE NOT EXISTS (SELECT 1 FROM reaction_runs r WHERE r.run=i.run)`;
    exclude = "AND NOT EXISTS (SELECT 1 FROM batch_items i WHERE i.run=e.run)";
  }
  let endpoints = "";
  if (exists(db, "endpoints")) {
    endpoints = `UNION ALL SELECT e.run,${endpointPhase},0,record->>'$.started',NULL,NULL,e.rowid,
       record->>'$.plan.name',CASE WHEN record->>'$.cancelled' THEN 'cancelled'
         WHEN record->>'$.fault' IS NOT NULL THEN 'failure'
         WHEN record->>'$.settled' THEN 'expired' END,NULL,NULL,NULL
       FROM endpoints e WHERE NOT EXISTS (SELECT 1 FROM reaction_runs r WHERE r.run=e.run) ${exclude}`;
  }
  return `SELECT r.run AS id,r.phase,r.revision,r.started,${batch},r.rowid AS arrival,
     admission->>'$.plan.name' AS name,CASE WHEN json_valid(snapshot) THEN snapshot->>'$.disposition' END AS disposition,
     CASE WHEN phase='choosing' AND json_valid(snapshot) THEN snapshot->>'$.choice.role' END AS role,
     CASE WHEN phase='choosing' AND json_valid(snapshot) THEN snapshot->>'$.choice.decision' END AS decision,
     CASE WHEN phase='choosing' AND json_valid(snapshot) THEN coalesce(snapshot->>'$.choice.policyMode','human') END AS policyMode
     FROM reaction_runs r ${join} ${slots} ${endpoints}`;
}

interface Summary extends JsonObject {
  id: string;
  phase: string;
  revision: number;
  children: string;
  childNames: string;
}

function summaries(db: Database): string {
  let links = "NULL AS parent,NULL AS parentName,'[]' AS children,'[]' AS childNames";
  let join = "";
  if (exists(db, "extension_links")) {
    links = `l.id AS parent,p.name AS parentName,
      coalesce(c.children,'[]') AS children,coalesce(c.childNames,'[]') AS childNames`;
    join = `LEFT JOIN extension_links l ON l.child=s.id
      LEFT JOIN source p ON p.id=l.id
      LEFT JOIN (
        SELECT e.id,json_group_array(e.child ORDER BY port) AS children,
          json_group_array(coalesce(childRun.name,e.port) ORDER BY port) AS childNames
        FROM extension_links e LEFT JOIN source childRun ON childRun.id=e.child GROUP BY e.id
      ) c ON c.id=s.id`;
  }
  return `WITH source AS MATERIALIZED (${runs(db)}),
    summaries AS (SELECT s.*,CASE WHEN s.id IN (SELECT value FROM json_each(?)) THEN 1 END AS callback,${links} FROM source s ${join} WHERE (?='' OR s.phase=?)),
    matching AS (SELECT * FROM summaries
      WHERE instr(lower(id || ' ' || coalesce(name,'') || ' ' || coalesce(batch,'') || ' ' ||
        coalesce(slot,'') || ' ' || coalesce(parent,'') || ' ' || children || ' ' ||
        coalesce(parentName,'') || ' ' || childNames),lower(?))>0)`;
}

// Count each matching run once, before pagination. Automated choices do
// not need an operator, and an unknown outcome is not a confirmed failure.
const category = `CASE
  WHEN policyMode='human' OR callback=1 THEN 'needsYou'
  WHEN disposition IN ('failure','failed','loss') THEN 'failed'
  WHEN disposition IN ('uncertain','invalidated','expired','exhausted') THEN disposition
  WHEN phase='quarantined' THEN 'uncertain'
  WHEN disposition IN ('cancelled','early-stop') OR phase='cancelled' THEN 'cancelled'
  WHEN phase='queued' THEN 'queued'
  WHEN phase IN ('closed','settled') THEN 'finished'
  ELSE 'running' END`;

const counts = `SELECT json_object('total',count(*),
  'needsYou',count(*) FILTER (WHERE category='needsYou'),
  'failed',count(*) FILTER (WHERE category='failed'),
  'running',count(*) FILTER (WHERE category='running'),
  'finished',count(*) FILTER (WHERE category='finished'),
  'queued',count(*) FILTER (WHERE category='queued'),
  'cancelled',count(*) FILTER (WHERE category='cancelled'),
  'expired',count(*) FILTER (WHERE category='expired'),
  'exhausted',count(*) FILTER (WHERE category='exhausted'),
  'invalidated',count(*) FILTER (WHERE category='invalidated'),
  'uncertain',count(*) FILTER (WHERE category='uncertain')
  ) AS totals FROM classified`;

const order = `ORDER BY CASE WHEN policyMode='human' OR callback=1 THEN 0
  WHEN disposition IN ('failure','failed','loss','expired','exhausted','uncertain','invalidated') THEN 1
  ELSE 2 END,started DESC,arrival DESC,id DESC`;

function summaryRow(db: Database, { children, childNames, totals: _totals, ...row }: Summary): JsonObject {
  const ids: string[] = JSON.parse(children);
  const names: (string | null)[] = JSON.parse(childNames);
  return {
    ...present(row),
    ...ended(db, row),
    ...(ids.length > 0 && { children: ids }),
    ...(names.length > 0 && { childNames: names }),
  };
}

function statement(db: Database, hasOverview: boolean): string {
  const source = summaries(db);
  const columns =
    "id,name,phase,revision,started,batch,disposition,role,decision,policyMode,callback,parent,children";
  const boundary = `${order} LIMIT ${runPageSize + 1} OFFSET ?`;
  if (!hasOverview) {
    return `${source} SELECT ${columns},'[]' AS childNames FROM matching ${boundary}`;
  }
  // The left join retains the totals even when the offset falls beyond the last match.
  return `${source},
    classified AS MATERIALIZED (SELECT ${category} AS category FROM matching),
    page AS (SELECT *,count(*) OVER (PARTITION BY batch,name) AS groupTotal FROM matching ${boundary})
    SELECT totals,${columns},slot,parentName,childNames,groupTotal
    FROM (${counts}) LEFT JOIN page ON 1 ${order}`;
}

function list(db: Database, query: URLSearchParams): JsonObject {
  const phase = query.get("phase") ?? "";
  const offset = cursor(query, "offset");
  const rows = db
    .query<Summary, [string, string, string, string, number]>(statement(db, query.get("overview") === "1"))
    .all(JSON.stringify(answerable(db)), phase, phase, query.get("q") ?? "", offset);
  const page = rows
    .slice(0, runPageSize)
    .filter((row) => row.id !== null)
    .map((row) => summaryRow(db, row));
  const totals = rows[0]?.totals;
  return {
    runs: page,
    more: rows.length > runPageSize,
    ...(typeof totals === "string" && { overview: JSON.parse(totals), offset }),
  };
}

export { cursor, ended, endpointPhase, exists, list, present };
