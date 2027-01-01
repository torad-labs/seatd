import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { clientKey } from "../run/service-client-key.policy.ts";
import { IDENTIFIER } from "./program-router.ts";
import { subtreeRetirement, subtreeRetirementFields } from "./subtree-retirement.ts";

// Binding writes the journal and the live endpoint together. Keep journal history, adding only
// independently addressable admissions that have not reached that transaction.
function programRoster(store: WorkflowStore, isLifecycleOnly: boolean): string[] {
  return store.db
    .query<{ run: string; admitted: number }, []>(
      `SELECT run, started, 1 AS admitted FROM reaction_runs
       UNION ALL
       SELECT run, json_extract(record, '$.started') AS started, 0 AS admitted FROM endpoints e
       WHERE NOT EXISTS (SELECT 1 FROM reaction_runs r WHERE r.run = e.run)
       ORDER BY started, run`,
    )
    .all()
    .filter(({ run, admitted }) => (!isLifecycleOnly && admitted === 1) || IDENTIFIER.test(run))
    .map(({ run }) => run);
}

function capacityWaits(store: WorkflowStore, row: Lifetime): { kind: string; client: string }[] {
  const queued = store.db.query(
    "SELECT 1 FROM service_tickets WHERE service_id = ? AND run = ? AND state = 'queued'",
  );
  const waits: { kind: string; client: string }[] = [];
  for (const cap of row.plan.caps ?? []) {
    if (cap.kind === "service" && queued.get(cap.serviceId ?? cap.id, clientKey(row, cap))) {
      waits.push({ kind: "service-capacity", client: cap.id });
    }
  }
  return waits;
}

// No journal revision exists before bind. Never project the launch key, subject, plan, ticket
// or provider fault text into the public inspection.
function prebindInspection(store: WorkflowStore, id: string): unknown {
  const endpoint = store.db
    .query<{ record: string }, [string]>("SELECT record FROM endpoints WHERE run = ?")
    .get(id);
  if (!endpoint) {
    return null;
  }
  const row: Lifetime = JSON.parse(endpoint.record);
  const deadline = row.started + row.plan.objective.timeoutMs;
  if (row.settled || row.cancelled || row.fault !== undefined) {
    let disposition = "expired";
    if (row.cancelled) {
      disposition = "cancelled";
    } else if (row.fault !== undefined) {
      disposition = "failure";
    }
    let status = "settling";
    if (row.settled) {
      status = "closed";
    }
    return {
      id,
      phase: status,
      status,
      disposition,
      deadline,
      waits: [],
      ...subtreeRetirementFields(subtreeRetirement(store, id)),
    };
  }
  const waits = capacityWaits(store, row);
  let status = "starting";
  if (waits.length > 0) {
    status = "queued";
  }
  return { id, phase: "admitting", status, deadline, waits, cancel: true };
}

export { prebindInspection, programRoster };
