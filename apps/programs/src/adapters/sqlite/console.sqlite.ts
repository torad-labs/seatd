import type { Database } from "bun:sqlite";
import type { ProgramPlan } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Cut } from "../../run/reactions.types.ts";

const runPageSize = 50;
const eventPageSize = 25;
const detailLimit = 50;

function cursor(query: URLSearchParams, key: string, initial: number): number {
  const value = query.get(key);
  if (value === null) {
    return initial;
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

// Batch admission has an ordering but no wall clock. Keep unstarted items at
// started=0 and use their insertion order rather than inventing a timestamp.
const endpointPhase = `CASE WHEN record->>'$.settled' THEN 'closed'
 WHEN record->>'$.cancelled' OR record->>'$.fault' IS NOT NULL THEN 'settling'
 ELSE 'starting' END`;

function list(db: Database, query: URLSearchParams, hasBatches: boolean): JsonObject {
  let source = "SELECT run AS id,phase,revision,started,NULL AS batch,rowid AS arrival FROM reaction_runs";
  if (hasBatches) {
    source = `SELECT r.run AS id,r.phase,r.revision,r.started,i.client AS batch,r.rowid AS arrival
       FROM reaction_runs r LEFT JOIN batch_items i ON i.run=r.run
       UNION ALL
       SELECT i.run,i.state,0,0,i.client,i.rowid FROM batch_items i
       WHERE NOT EXISTS (SELECT 1 FROM reaction_runs r WHERE r.run=i.run)`;
  }
  if (exists(db, "endpoints")) {
    let exclude = "";
    if (hasBatches) {
      exclude = "AND NOT EXISTS (SELECT 1 FROM batch_items i WHERE i.run=e.run)";
    }
    source += ` UNION ALL SELECT e.run,${endpointPhase},0,record->>'$.started',NULL,e.rowid FROM endpoints e
      WHERE NOT EXISTS (SELECT 1 FROM reaction_runs r WHERE r.run=e.run) ${exclude}`;
  }
  const phase = query.get("phase") ?? "";
  const rows = db
    .query<JsonObject, [string, string, string, number]>(
      `SELECT id,phase,revision,started,batch FROM (${source})
       WHERE (?='' OR phase=?) AND instr(lower(id || ' ' || coalesce(batch,'')),lower(?))>0
       ORDER BY started DESC,arrival DESC,id DESC LIMIT ${runPageSize + 1} OFFSET ?`,
    )
    .all(phase, phase, query.get("q") ?? "", cursor(query, "offset", 0));
  return { runs: rows.slice(0, runPageSize).map(present), more: rows.length > runPageSize };
}

type Intent = ProgramPlan["bank"][string]["intent"];

function edges(intent: Intent): { kind: string; action: string; cap?: string }[] {
  if (typeof intent === "string") {
    return [{ kind: "subscription", action: intent }];
  }
  const { kind } = intent;
  switch (kind) {
    case "match":
      return intent.branches.flatMap((branch) => edges(branch.intent));
    case "choose":
      if ("options" in intent) {
        return Object.values(intent.options).flatMap(edges);
      }
      return [intent.yes, intent.no].flatMap(edges);
    case "request":
      return [{ kind, action: intent.action, ...(intent.cap !== undefined && { cap: intent.cap }) }];
    case "stop":
      return [{ kind, action: intent.disposition }];
    default:
      return [{ kind, action: intent.port }];
  }
}

function capabilityActions(cap: NonNullable<ProgramPlan["caps"]>[number]): readonly string[] {
  if (cap.kind === "daemon-stream") {
    return cap.events;
  }
  if (cap.kind === "service") {
    return cap.actions;
  }
  return cap.endpoint.actions;
}

function reactionNode({ id, when, intent }: ProgramPlan["bank"][string]): JsonObject {
  const paths = edges(intent);
  let kind = "subscription";
  if (typeof intent !== "string") {
    ({ kind } = intent);
  }
  const actions = paths.map((path) => path.action);
  const [action] = actions;
  return { id, when, kind, actions, paths, ...(actions.length === 1 && action !== undefined && { action }) };
}

function nodes(plan: ProgramPlan): JsonObject[] {
  const result = Object.values(plan.bank).map(reactionNode);
  for (const { id, when } of Object.values(plan.reducers ?? {})) {
    result.push({ id, when, kind: "reducer" });
  }
  for (const { id, kind, policy, events } of plan.scopes ?? []) {
    result.push({ id, kind, policy, events });
  }
  for (const cap of plan.caps ?? []) {
    const { id, kind, mode, dependsOn } = cap;
    result.push({
      id,
      kind,
      mode,
      actions: [...capabilityActions(cap)],
      when: id,
      dependsOn: [...(dependsOn ?? [])],
      ...(kind === "service" && {
        capacity: cap.capacity,
        revision: cap.revision,
        service: cap.serviceId ?? id,
      }),
    });
  }
  for (const cluster of plan.clusters ?? []) {
    result.push({
      id: cluster.name,
      kind: "cluster",
      when: cluster.name,
      actions: [...cluster.caps],
      wires: cluster.wires.map(({ from, to, port }) => ({ from, to, port })),
    });
  }
  return result;
}

const history = `
  SELECT e.seq,entry->>'$.at' AS at,entry->>'$.input.kind' AS kind,entry->>'$.cut.phase' AS phase,
    entry->>'$.cut.cause' AS cause,entry->>'$.cut.rule' AS rule,entry->>'$.cut.reducer' AS reducer,
    coalesce(entry->>'$.input.event',entry->>'$.cut.event') AS event,entry->>'$.input.scope' AS scope,
    coalesce(entry->>'$.input.receipt.request.action',entry->>'$.cut.request.action') AS action,
    coalesce(entry->>'$.input.receipt.request.operation',entry->>'$.cut.request.operation') AS operation,
    entry->>'$.input.receipt.outcome' AS outcome,entry->>'$.input.dispatch' AS dispatch,
    entry->>'$.input.fact.id' AS fact,entry->>'$.input.fact.version' AS version,
    entry->>'$.input.fact.generation' AS generation,entry->>'$.input.fact.sequence' AS sequence,
    entry->>'$.input.reason' AS reason,entry->>'$.cut.disposition' AS disposition,
    o.seq AS decisionSeq,o.role AS role
  FROM reaction_entries e LEFT JOIN reaction_origins o ON o.run=e.run AND o.operation=
    coalesce(entry->>'$.input.receipt.request.operation',entry->>'$.cut.request.operation')
  WHERE e.run=? AND e.seq<? ORDER BY e.seq DESC LIMIT ${eventPageSize + 1}`;

function current(db: Database, id: string, cut: Cut): JsonObject {
  const { event, cause, remaining, deadline, rule, reducer, disposition, cleanup, request } = cut;
  const keyed = Object.entries(cut.keyedScopes ?? {}).map(([scope, state]) => ({
    scope,
    epoch: state.epoch,
    active: state.activeKey !== undefined,
    superseded: state.supersededKeys.length,
  }));
  const pending = db
    .query<JsonObject, [string]>(
      `SELECT port,rule_id AS rule,epoch,deadline FROM reaction_awakeables
       WHERE run=? AND status='pending' ORDER BY deadline LIMIT ${detailLimit}`,
    )
    .all(id);
  let attached: JsonObject[] = [];
  if (exists(db, "extension_links")) {
    attached = db
      .query<JsonObject, [string]>(
        `SELECT port,child,epoch,state,EXISTS(SELECT 1 FROM reaction_runs r WHERE r.run=child) AS hasJournal FROM extension_links WHERE id=? ORDER BY port LIMIT ${detailLimit}`,
      )
      .all(id);
  }
  const evidence = (cut.proofs ?? [])
    .slice(-detailLimit)
    .map(({ id: proofId, cause: proofCause, receipt }) => ({
      id: proofId,
      cause: proofCause,
      action: receipt.request.action,
      operation: receipt.request.operation,
      outcome: receipt.outcome,
    }));
  return {
    ...(cut.mode && { mode: cut.mode }),
    ...(cut.owner !== undefined && { owner: cut.owner }),
    ...(cut.activeScopeId !== undefined && { scope: cut.activeScopeId }),
    event,
    cause,
    remaining,
    deadline,
    keyed,
    pending,
    attached,
    evidence,
    ...(rule !== undefined && { rule }),
    ...(reducer !== undefined && { reducer }),
    ...(cleanup && { cleanup }),
    ...(disposition !== undefined && { disposition }),
    ...(request && { action: request.action, operation: request.operation }),
  };
}

interface BatchItem {
  batch: string;
  state: string;
  slot: string;
  disposition: string | null;
  withdrawn: number;
  capacity: number;
  provider: string | null;
  plan: string;
}

function detail(db: Database, id: string, before: number, hasBatches: boolean): JsonObject {
  const row = db
    .query<{ plan: string; snapshot: string; phase: string; revision: number; started: number }, [string]>(
      "SELECT admission->'$.plan' AS plan,snapshot,phase,revision,started FROM reaction_runs WHERE run=?",
    )
    .get(id);
  let slot: BatchItem | null = null;
  if (hasBatches) {
    slot = db
      .query<BatchItem, [string]>(
        `SELECT client AS batch,i.id AS slot,state,disposition,withdrawn,b.capacity,b.provider,b.plan
           FROM batch_items i JOIN batches b ON b.id=i.client WHERE i.run=?`,
      )
      .get(id);
  }
  let endpoint: { plan: string; phase: string; started: number } | null = null;
  if (!(row || slot) && exists(db, "endpoints")) {
    endpoint = db
      .query<{ plan: string; phase: string; started: number }, [string]>(
        `SELECT record->'$.plan' AS plan,${endpointPhase} AS phase,record->>'$.started' AS started FROM endpoints WHERE run=?`,
      )
      .get(id);
  }
  const source = row?.plan ?? slot?.plan ?? endpoint?.plan;
  if (!source) {
    throw new Error("Program run not found");
  }
  const plan: ProgramPlan = JSON.parse(source);
  const entries = db.query<JsonObject, [string, number]>(history).all(id, before);
  const batch = slot && {
    batch: slot.batch,
    slot: slot.slot,
    state: slot.state,
    disposition: slot.disposition,
    withdrawn: slot.withdrawn === 1,
    capacity: slot.capacity,
    provider: slot.provider,
  };
  return {
    ...(batch && present(batch)),
    id,
    name: plan.name,
    phase: row?.phase ?? slot?.state ?? endpoint?.phase ?? "unknown",
    hasJournal: row !== null,
    revision: row?.revision ?? 0,
    started: row?.started ?? endpoint?.started ?? 0,
    nodes: nodes(plan),
    events: entries.slice(0, eventPageSize).map(present),
    more: entries.length > eventPageSize,
    ...(row && current(db, id, JSON.parse(row.snapshot))),
  };
}

/** Read the plan, current state and journal page from the same committed snapshot. */
export function consoleRead(db: Database, query: URLSearchParams): JsonObject {
  return db.transaction(() => {
    const id = query.get("id");
    const hasBatches = exists(db, "batch_items");
    if (id === null) {
      return list(db, query, hasBatches);
    }
    return detail(db, id, cursor(query, "before", Number.MAX_SAFE_INTEGER), hasBatches);
  })();
}
