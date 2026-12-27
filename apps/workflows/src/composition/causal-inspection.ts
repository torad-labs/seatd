import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { programStatus } from "../run/program-status.policy.ts";
import type { Cut } from "../run/reactions.types.ts";

interface Edge {
  from: string;
  to: string;
  kind: string;
}

function outstanding(cut: Cut) {
  const pending = Object.values(cut.awakeables ?? {}).filter((item) => item.status === "pending");
  const cleanup = cut.finalizers?.filter((item) => item.status !== "drained") ?? [];
  const received = new Set(cut.frontier?.consumed.map(({ fact }) => fact.id));
  const required = cut.frontier?.ports.filter((port) => !received.has(port.id)) ?? [];
  const missing = [
    ...required.map(({ id }) => id),
    ...pending.map((item) => item.port),
    ...cleanup.map((item) => item.action),
  ];
  if (cut.phase === "sent" && cut.request) missing.push(cut.request.operation);
  if (cut.phase === "choosing" && cut.choice) missing.push(cut.choice.decision);
  return {
    waits: [
      ...required.map(({ id, producer, generation }) => ({ port: id, producer, generation })),
      ...pending.map(({ port, epoch, deadline }) => ({ port, epoch, deadline })),
    ],
    missingEvidence: missing,
    retry: cut.phase === "sent" ? "reconcile" : cut.phase === "committed" ? "dispatch" : null,
  };
}

// Inspection uses durable addresses only. Neither request payloads nor awakeable tokens are public.
function causalInspection(store: WorkflowStore, id: string): unknown {
  const { db } = store;
  return db.transaction(() => {
    if (!db.query("SELECT 1 FROM reaction_runs WHERE run=?").get(id)) return null;
    const journal = reactions(store);
    const { cut, revision } = journal.read(id);
    const { entries, admission } = journal.history(id);
    const edges: Edge[] = [];
    let cause = 0;
    for (const entry of entries) {
      const { seq, input, cut: next } = entry;
      const step = "step:" + seq;
      if (input.kind === "select") {
        edges.push({ from: "step:" + input.selection.revision, to: step, kind: "select" });
      }
      if (input.kind === "reduce") {
        edges.push({ from: "step:" + cause, to: step, kind: input.kind });
      }
      if (next.phase === "committed" && next.request && next.cause === seq) {
        edges.push({ from: step, to: next.request.operation, kind: "issued" });
      }
      if (input.kind === "receipt") {
        edges.push({ from: input.receipt.request.operation, to: step, kind: "applied" });
      }
      cause = next.cause;
    }
    const origins = db.query<{ id: string; operation: string }, [string]>(
      "SELECT id,operation FROM reaction_origins WHERE run=? ORDER BY seq",
    ).all(id);
    for (const origin of origins) {
      edges.push({ from: origin.id, to: origin.operation, kind: "decision" });
    }
    return {
      id, revision, phase: cut.phase, event: cut.event, deadline: cut.deadline,
      owner: cut.owner ?? admission.principal,
      versions: { input: admission.version, generation: admission.binding.generation, realm: admission.binding.realm.revision },
      edges,
      ...outstanding(cut),
      ...programStatus(cut),
    };
  })();
}

export { causalInspection };
