import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { ClusterRuntimeContext } from "./cluster-service.service.ts";
import type { Lifetime } from "./lifetime.types.ts";
import { pollDaemonStreamBatch } from "./stream-observer.adapter.ts";

async function pollClusterStreams(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  journal: ReturnType<typeof reactions>,
): Promise<number> {
  const streams = (row.plan.caps ?? []).filter((cap) => cap.kind === "daemon-stream");
  if (streams.length === 0) {
    return 0;
  }
  const deadline = Math.min(journal.read(row.run).cut.deadline, Date.now() + row.plan.objective.timeoutMs);
  const batches = await Promise.allSettled(
    streams.map((cap) =>
      pollDaemonStreamBatch(ctx.root, {
        run: row.run,
        capability: cap,
        store: ctx.rows,
        limit: { deadline, signal: ctx.signal },
        shouldAutoSaveCursor: false,
      }),
    ),
  );
  const now = Date.now();
  let totalStored = 0;
  // Commit successful reads in declaration order even when a sibling failed.
  const failures: unknown[] = [];
  for (const result of batches) {
    if (result.status === "rejected") {
      failures.push(result.reason);
    } else {
      const batch = result.value;
      totalStored += ctx.rows.commitStreamBatch(row.run, {
        observations: batch.observations,
        ...(batch.cursorUpdate !== undefined && { cursorUpdate: batch.cursorUpdate }),
        journal,
        subject: row.subject,
        at: now,
      });
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Stream polls failed");
  }
  return totalStored;
}

export { pollClusterStreams };
