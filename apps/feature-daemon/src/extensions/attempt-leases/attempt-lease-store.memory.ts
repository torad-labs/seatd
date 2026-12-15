import type { Environment } from "./attempt-lease.types.ts";
import type { AttemptLeaseStore } from "./attempt-lease-store.port.ts";

function validate(stored: ReadonlyMap<string, Environment>, rows: ReadonlyMap<string, Environment>): void {
  const episodes = new Set<string>();
  const leases = new Set<string>();
  for (const [key, row] of rows) {
    if (
      key !== row.environmentId ||
      !Number.isSafeInteger(row.fence) ||
      row.fence < (stored.get(key)?.fence ?? 1)
    ) {
      throw new Error("invalid environment fence");
    }
    if (row.state !== "available") {
      if (episodes.has(row.episodeId) || leases.has(row.leaseId)) {
        throw new Error("duplicate attempt binding");
      }
      episodes.add(row.episodeId);
      leases.add(row.leaseId);
    }
  }
  for (const key of stored.keys()) {
    if (!rows.has(key)) {
      throw new Error("missing environment");
    }
  }
}

export function memoryAttemptStore(): AttemptLeaseStore {
  let stored = new Map<string, Environment>();
  return {
    transaction<T>(run: (rows: Map<string, Environment>) => T): T {
      const rows = new Map(stored);
      const result = run(rows);
      validate(stored, rows);
      stored = new Map(rows);
      return result;
    },
    [Symbol.dispose](): void {
      stored.clear();
    },
  };
}
