import type { Database } from "bun:sqlite";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { present } from "./console-list.sqlite.ts";

const pageSize = 25;

// A cut carries the previous request through answers, menus and termination.
// Only a newly committed request is an effect. Read the preceding cut even
// across a page boundary: issue() replaces the incoming cause with its own seq.
const history = `
  WITH page AS (
    SELECT e.run,e.seq,e.entry,e.entry->>'$.input.kind' AS kind,
      e.entry->>'$.cut.phase' AS phase,e.entry->>'$.cut.cause' AS cause,
      p.entry AS prior
    FROM reaction_entries e LEFT JOIN reaction_entries p ON p.run=e.run AND p.seq=e.seq-1
    WHERE e.run=? AND e.seq<? ORDER BY e.seq DESC LIMIT ${pageSize + 1}
  ), transitions AS (
    SELECT *,
      CASE WHEN phase='committed' AND cause=seq THEN entry->'$.cut.request' END AS issued,
      CASE WHEN kind IN ('reduce','select') AND prior->>'$.cut.phase' IN ('answered','choosing')
        THEN prior->>'$.cut.cause' END AS triggerSeq,
      CASE WHEN kind='dispatch' THEN entry->'$.cut.request'
        ELSE entry->'$.input.receipt.request' END AS received
    FROM page
  )
  SELECT t.seq,t.entry->>'$.at' AS at,t.kind,t.phase,t.cause,
    coalesce(t.entry->>'$.cut.choice.decision',t.entry->>'$.input.selection.decision',t.entry->>'$.cut.rule') AS rule,
    t.entry->>'$.cut.reducer' AS reducer,
    coalesce(t.entry->>'$.input.event',t.entry->>'$.cut.event') AS event,t.entry->>'$.input.scope' AS scope,
    coalesce(t.received,t.issued)->>'$.action' AS action,
    coalesce(t.received,t.issued)->>'$.operation' AS operation,
    t.issued->>'$.action' AS resultAction,t.issued->>'$.operation' AS resultOperation,
    coalesce(t.received->>'$.action',r.entry->>'$.input.receipt.request.action') AS inputAction,
    coalesce(t.received->>'$.operation',r.entry->>'$.input.receipt.request.operation') AS inputOperation,
    CASE WHEN t.kind IN ('receipt','lateReceipt') THEN t.seq ELSE r.seq END AS receiptSeq,
    t.triggerSeq, t.entry->>'$.input.receipt.outcome' AS outcome,coalesce(t.entry->>'$.input.dispatch',CASE WHEN t.kind='receipt' AND t.prior->>'$.cut.phase'='sent' THEN t.prior->>'$.cut.cause' END) AS dispatch,
    t.entry->>'$.input.fact.id' AS fact,t.entry->>'$.input.fact.version' AS version,
    t.entry->>'$.input.fact.generation' AS generation,t.entry->>'$.input.fact.sequence' AS sequence,
    t.entry->>'$.input.reason' AS reason,t.entry->>'$.cut.disposition' AS disposition,
    o.seq AS decisionSeq,coalesce(o.role,t.entry->>'$.cut.choice.role') AS role
  FROM transitions t LEFT JOIN reaction_entries r ON r.run=t.run AND r.seq=t.triggerSeq
    AND r.entry->>'$.input.kind'='receipt'
  LEFT JOIN reaction_origins o ON o.run=t.run AND o.operation=coalesce(t.received,t.issued)->>'$.operation'
  ORDER BY t.seq DESC`;

export function historyPage(db: Database, { id, before }: { id: string; before: number }): JsonObject {
  const entries = db.query<JsonObject, [string, number]>(history).all(id, before);
  return { events: entries.slice(0, pageSize).map(present), more: entries.length > pageSize };
}
