import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { missingPorts } from "../run/keyed-coverage.policy.ts";
import { programStatus } from "../run/program-status.policy.ts";
import type { Cut, Entry } from "../run/reactions.types.ts";
import { pendingDispatches } from "./displaced-requests.ts";
import { heldBelow } from "./held-below.ts";
import { prebindInspection } from "./prebind-inspection.ts";
import type { SettlementContext } from "./run-settlement.ts";
import { readSubtreeRetirement, subtreeRetirement, subtreeRetirementFields } from "./subtree-retirement.ts";

interface Edge {
  from: string;
  to: string;
  kind: string;
}

function missingPortsFor(cut: Cut): ReturnType<typeof missingPorts> {
  if (!cut.frontier) {
    return [];
  }
  return missingPorts(cut.frontier);
}
function outstanding(cut: Cut): {
  waits: (
    | { port: string; producer: string; generation: number }
    | { port: string; epoch: number; deadline: number }
  )[];
  missingEvidence: string[];
  retry: string | null;
} {
  const pending = Object.values(cut.awakeables ?? {}).filter((awakeable) => awakeable.status === "pending");
  const cleanup = cut.finalizers?.filter((finalizer) => finalizer.status !== "drained") ?? [];
  const required = missingPortsFor(cut);
  const missing = [
    ...required.map(({ id }) => id),
    ...pending.map(({ port }) => port),
    ...cleanup.map(({ action }) => action),
  ];
  if (cut.phase === "sent" && cut.request) {
    missing.push(cut.request.operation);
  }
  if (cut.phase === "choosing" && cut.choice) {
    missing.push(cut.choice.decision);
  }
  let retry: string | null = null;
  if (cut.phase === "sent") {
    retry = "reconcile";
  } else if (cut.phase === "committed") {
    retry = "dispatch";
  }
  return {
    waits: [
      ...required.map(({ id, producer, generation }) => ({ port: id, producer, generation })),
      ...pending.map(({ port, epoch, deadline }) => ({ port, epoch, deadline })),
    ],
    missingEvidence: missing,
    retry,
  };
}

const inspectionWindow = 128;

function journalEdges(entries: readonly Entry[], priorCause: number): Edge[] {
  const edges: Edge[] = [];
  let cause = priorCause;
  for (const entry of entries) {
    const { seq, input, cut: next } = entry;
    const step = `step:${seq}`;
    if (input.kind === "select") {
      edges.push({ from: `step:${input.selection.revision}`, to: step, kind: "select" });
    }
    if (input.kind === "reduce") {
      edges.push({ from: `step:${cause}`, to: step, kind: input.kind });
    }
    if (next.phase === "committed" && next.request && next.cause === seq) {
      edges.push({ from: step, to: next.request.operation, kind: "issued" });
    }
    if (input.kind === "receipt") {
      edges.push({ from: input.receipt.request.operation, to: step, kind: "applied" });
    }
    ({ cause } = next);
  }
  return edges;
}

function recentEdges(
  store: WorkflowStore,
  id: string,
  { first, revision }: { first: number; revision: number },
): Edge[] {
  const entries = store.db
    .query<{ entry: string }, [string, number]>(
      "SELECT entry FROM reaction_entries WHERE run=? AND seq>=? ORDER BY seq",
    )
    .all(id, first)
    .map((row): Entry => JSON.parse(row.entry));
  if (entries.length !== revision - first + 1) {
    throw new Error(`Missing reaction entries for ${id}`);
  }
  const prior = store.db
    .query<{ cause: number }, [string, number]>(
      "SELECT entry->>'$.cut.cause' AS cause FROM reaction_entries WHERE run=? AND seq=?",
    )
    .get(id, first - 1);
  const edges = journalEdges(entries, prior?.cause ?? 0);
  const origins = store.db
    .query<{ id: string; operation: string }, [string, number]>(
      "SELECT id,operation FROM reaction_origins WHERE run=? AND seq>=? ORDER BY seq",
    )
    .all(id, first);
  for (const origin of origins) {
    edges.push({ from: origin.id, to: origin.operation, kind: "decision" });
  }
  return edges;
}

/**
 * What the run's row records beside its cut: why stopping its tools failed and what they still
 * hold, or what the run had closed with before its own exit steps failed.
 */
function faultsIn(store: WorkflowStore, id: string): { cleanupFault?: unknown; exitFault?: unknown } {
  const found = store.db
    .query<{ cleanup: string | null; exit: string | null }, [string]>(
      `SELECT json_extract(record, '$.cleanupFault') AS cleanup, json_extract(record, '$.exitFault') AS exit
       FROM endpoints WHERE run = ?`,
    )
    .get(id);
  return {
    ...(found?.cleanup && { cleanupFault: JSON.parse(found.cleanup) }),
    ...(found?.exit && { exitFault: JSON.parse(found.exit) }),
  };
}

const MAX_RETURNED_JSON_BYTES = 2048;
const MAX_RETURNED_STRING_CHARS = 256;
const MAX_RETURNED_KEYS = 16;

function truncateReturnedString(text: string): string {
  if (text.length <= MAX_RETURNED_STRING_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_RETURNED_STRING_CHARS)}…`;
}

function summarizeReturned(returned: Exclude<Cut["returned"], undefined>): unknown {
  if (typeof returned === "string") {
    return truncateReturnedString(returned);
  }
  if (returned === null || typeof returned !== "object") {
    return returned;
  }
  if (JSON.stringify(returned).length <= MAX_RETURNED_JSON_BYTES) {
    return returned;
  }
  if (Array.isArray(returned)) {
    return { kind: "array", length: returned.length };
  }
  const summary: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(returned).slice(0, MAX_RETURNED_KEYS)) {
    if (typeof fieldValue === "string") {
      summary[key] = truncateReturnedString(fieldValue);
    } else if (fieldValue === null || typeof fieldValue !== "object") {
      summary[key] = fieldValue;
    } else if (Array.isArray(fieldValue)) {
      summary[key] = `[array:${fieldValue.length}]`;
    } else {
      summary[key] = "[object]";
    }
  }
  return summary;
}

// Inspection uses durable addresses only. Neither request payloads nor awakeable tokens are public.
function causalInspection(store: WorkflowStore, id: string): unknown {
  const hasReaction = store.db.query("SELECT 1 FROM reaction_runs WHERE run=?").get(id) !== null;
  if (!hasReaction) {
    return prebindInspection(store, id);
  }
  return store.db.transaction(() => {
    const retirement = readSubtreeRetirement(store, id);
    const journal = new ReactionStore(store);
    const { cut, revision } = journal.read(id);
    const admission = journal.admission(id);
    const first = Math.max(1, revision - inspectionWindow + 1);
    const { proofRevision } = journal.cursors(id);
    const edges = recentEdges(store, id, { first, revision });
    return {
      id,
      revision,
      ...(proofRevision && {
        proofRevision: {
          ordinal: proofRevision.ordinal,
          state: proofRevision.state,
          reason: proofRevision.input.reason,
        },
      }),
      phase: cut.phase,
      ...(store.db
        .query(`SELECT 1 FROM endpoints WHERE run = ?
              AND json_extract(record, '$.terminalSeat') = ?`)
        .get(id, id) !== null && { kind: "terminal" }),
      ...(cut.ruleFailure && { ruleFailure: cut.ruleFailure }),
      ...(cut.disposition !== undefined && { disposition: cut.disposition }),
      ...(cut.terminalLabel !== undefined && { terminalLabel: cut.terminalLabel }),
      ...(cut.returned !== undefined && { returned: summarizeReturned(cut.returned) }),
      ...(cut.serviceEpoch !== undefined && { serviceEpoch: cut.serviceEpoch }),
      ...(cut.cleanup && { cleanup: cut.cleanup }),
      ...faultsIn(store, id),
      ...subtreeRetirementFields(retirement),
      event: cut.event,
      deadline: cut.deadline,
      owner: cut.owner ?? admission.principal,
      versions: {
        input: admission.version,
        generation: admission.binding.generation,
        realm: admission.binding.realm.revision,
      },
      ...(first > 1 && { edgesFromRevision: first }),
      edges,
      ...outstanding(cut),
      ...programStatus(cut),
      ...(cut.cleanup === "pending" && { status: "settling" }),
    };
  })();
}

function outcome(ctx: SettlementContext, row: Lifetime): unknown {
  const retirement = subtreeRetirementFields(subtreeRetirement(ctx.store, row.run));
  if (row.live) {
    const { cut } = ctx.journal.read(row.run);
    const below = heldBelow(ctx, row.run);
    return {
      cut,
      ...(row.cleanupFault && { cleanupFault: row.cleanupFault }),
      ...(row.exitFault && { exitFault: row.exitFault }),
      ...(below.length > 0 && { heldBelow: below }),
      ...retirement,
      ...(cut.mode && programStatus(cut)),
    };
  }
  return { cancelled: Boolean(row.cancelled), expired: !row.cancelled, ...retirement };
}

/** `waitingOn`: what a run that has not started stands behind, when failed cleanups hold what it needs. */
function showEndpoint(ctx: SettlementContext, row: Lifetime, waitingOn: readonly unknown[] = []): unknown {
  const { run: id } = row;
  const retirement = subtreeRetirementFields(subtreeRetirement(ctx.store, id));
  if (!row.live) {
    return { endpoint: row, ...retirement, ...(waitingOn.length > 0 && { waitingOn }) };
  }
  const artifacts = ctx.rows.broker.artifacts(id);
  const artifact = artifacts.at(-1) ?? ctx.rows.broker.grants.boundArtifact(id);
  const snapshot = ctx.journal.read(id);
  const history = ctx.journal.history(id);
  const unresolvedDispatches = [...pendingDispatches(history.entries)];
  const { proofRevision } = ctx.journal.cursors(id);
  return {
    endpoint: row,
    history,
    ...(unresolvedDispatches.length > 0 && { unresolvedDispatches }),
    ...snapshot,
    ...retirement,
    ...(proofRevision && { proofRevision }),
    ...(row.plan.objective.mode && programStatus(snapshot.cut)),
    ...(artifact && { artifact }),
    ...(artifacts.length > 1 && { artifacts }),
  };
}

export { causalInspection, outcome, showEndpoint };
