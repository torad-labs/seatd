import type { Database } from "bun:sqlite";
import type { ProgramPlan } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Cut } from "../../run/reactions.types.ts";

import { graph } from "./console-graph.sqlite.ts";
import { historyPage } from "./console-history.sqlite.ts";
import { cursor, ended, endpointPhase, exists, list, present } from "./console-list.sqlite.ts";

const detailLimit = 50;

function stopRule(cut: Cut): string | undefined {
  if (
    cut.phase === "closed" &&
    !cut.ruleFailure &&
    (cut.disposition === "failure" || cut.disposition === "exhausted")
  ) {
    return cut.selected;
  }
}

function current(cut: Cut): JsonObject {
  const { event, cause, remaining, deadline, reducer, disposition, cleanup, request } = cut;
  const rule = stopRule(cut) ?? cut.rule;
  const keyed = Object.entries(cut.keyedScopes ?? {}).map(([scope, state]) => ({
    scope,
    epoch: state.epoch,
    active: state.activeKey !== undefined,
    superseded: Math.max(0, state.epoch - 1),
  }));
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
    ...(cut.phase === "choosing" &&
      cut.choice && {
        choice: {
          role: cut.choice.role,
          decision: cut.choice.decision,
          policyMode: cut.choice.policyMode ?? "human",
        },
      }),
    evidence,
    ...(rule !== undefined && { rule }),
    ...(cut.phase === "choosing" && cut.choice && { rule: cut.choice.decision }),
    ...(reducer !== undefined && { reducer }),
    ...(cleanup && { cleanup }),
    ...(disposition !== undefined && { disposition }),
    ...(request &&
      (cut.phase === "sent" || cut.phase === "committed") && {
        action: request.action,
        operation: request.operation,
      }),
  };
}

function relations(db: Database, id: string): JsonObject {
  const pending = db
    .query<JsonObject, [string]>(
      `SELECT port,rule_id AS rule,epoch,deadline FROM reaction_awakeables
       WHERE run=? AND status='pending' ORDER BY deadline,port,rule_id,epoch LIMIT ${detailLimit}`,
    )
    .all(id);
  let attached: JsonObject[] = [];
  let parent: JsonObject | null = null;
  if (exists(db, "extension_links")) {
    parent = db.query<JsonObject, [string]>("SELECT id AS parent FROM extension_links WHERE child=?").get(id);
    attached = db
      .query<JsonObject, [string]>(
        `SELECT port,child,epoch,state,EXISTS(SELECT 1 FROM reaction_runs r WHERE r.run=child) AS hasJournal FROM extension_links WHERE id=? ORDER BY port LIMIT ${detailLimit}`,
      )
      .all(id);
  }

  return { pending, attached, ...parent };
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

function batchItem(db: Database, id: string): BatchItem | null {
  if (!exists(db, "batch_items")) {
    return null;
  }
  return db
    .query<BatchItem, [string]>(
      `SELECT client AS batch,i.id AS slot,state,disposition,withdrawn,b.capacity,b.provider,b.plan
           FROM batch_items i JOIN batches b ON b.id=i.client WHERE i.run=?`,
    )
    .get(id);
}

function batchSummary(slot: BatchItem): JsonObject {
  return present({
    batch: slot.batch,
    slot: slot.slot,
    state: slot.state,
    disposition: slot.disposition,
    withdrawn: slot.withdrawn === 1,
    capacity: slot.capacity,
    provider: slot.provider,
  });
}

function markStop(page: JsonObject, selected: string | undefined): JsonObject {
  // Cleanup and late receipts can follow the closing reduction. Only the
  // closing reduction records the controller that selected this stop.
  if (selected === undefined || !Array.isArray(page.events)) {
    return page;
  }
  const events = page.events.map((entry) => {
    if (isJsonObjectValue(entry) && entry.phase === "closed" && entry.kind === "reduce") {
      return { ...entry, rule: selected };
    }
    return entry;
  });
  return { ...page, events };
}

function detail(db: Database, { id, query }: { id: string; query: URLSearchParams }): JsonObject {
  const row = db
    .query<{ plan: string; snapshot: string; phase: string; revision: number; started: number }, [string]>(
      "SELECT admission->'$.plan' AS plan,snapshot,phase,revision,started FROM reaction_runs WHERE run=?",
    )
    .get(id);
  const slot = batchItem(db, id);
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
  const before = cursor(query, "before");
  const links = relations(db, id);
  // Entries are append-only, but links, callbacks and batch state can change
  // without advancing the journal. Include the page boundary in its identity.
  const stamp = Bun.CryptoHasher.hash(
    "sha256",
    JSON.stringify([id, before, row, slot, endpoint, links]),
    "hex",
  );
  if (query.get("known") === stamp) {
    return { unchanged: true };
  }
  const plan: ProgramPlan = JSON.parse(source);
  const cut: Cut | undefined = row && JSON.parse(row.snapshot);
  const page = historyPage(db, { id, before });

  return {
    ...(slot && batchSummary(slot)),
    id,
    name: plan.name,
    phase: row?.phase ?? slot?.state ?? endpoint?.phase ?? "unknown",
    hasJournal: row !== null,
    revision: row?.revision ?? 0,
    started: row?.started ?? endpoint?.started ?? 0,
    stamp,
    ...graph(plan),
    ...markStop(page, cut && stopRule(cut)),
    ...links,
    ...(row && ended(db, { id, phase: row.phase, revision: row.revision })),
    ...(cut && current(cut)),
  };
}

/** Read the plan, current state and journal page from the same committed snapshot. */
export function consoleRead(db: Database, query: URLSearchParams): JsonObject {
  return db.transaction(() => {
    const id = query.get("id");
    if (id === null) {
      return list(db, query);
    }
    return detail(db, { id, query });
  })();
}
