import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { count, label } from "@seatd/protocol/fleet-fields";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Measured, MeterAttempt, Registration } from "./managed.port.ts";
import { createTaskManager } from "./task.service.ts";
import type { Usage } from "./task-accounting.policy.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

const MS_PER_SECOND = 1000;

function nonnegative(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function isBound(value: JsonValue, record: Registration): value is Measured {
  return (
    isJsonObjectValue(value) &&
    value.owner === record.seat &&
    typeof value.workId === "string" &&
    value.attemptId === value.workId &&
    typeof value.measurementId === "string" &&
    value.measurementId !== "" &&
    count(value.generation) &&
    value.generation > 0 &&
    typeof value.scope === "string" &&
    value.scope !== ""
  );
}

// Baselines, including the observe-first and counter reset cases, belong to the launcher.
// Only its measured delta is billable; a context quantity is a gauge, never a cost or a burn.
function units(row: JsonObject): Usage | undefined {
  const { measurement, unit, mode, quantity, delta, provenance } = row;
  if (!(nonnegative(delta) && nonnegative(quantity))) {
    return;
  }
  if (measurement === "context") {
    if (mode === "snapshot" && unit === "tokens" && count(quantity) && delta === 0) {
      return { contextTokens: quantity };
    }
    return;
  }
  if (
    provenance === "seatd_context_tokens" ||
    (mode !== "cumulative" && mode !== "incremental") ||
    delta > quantity
  ) {
    return;
  }
  return charge(measurement, unit, delta);
}
function charge(
  measurement: JsonValue | undefined,
  unit: JsonValue | undefined,
  delta: number,
): Usage | undefined {
  if (measurement === "tokens" && unit === "tokens" && count(delta)) {
    return { tokens: delta };
  }
  if (measurement === "spend" && typeof unit === "string" && unit.toLowerCase() === "usd") {
    return { costUsd: delta };
  }
  if (measurement === "time" && unit === "ms") {
    return { meteredMs: delta };
  }
  if (measurement === "time" && unit === "s" && Number.isFinite(delta * MS_PER_SECOND)) {
    return { meteredMs: delta * MS_PER_SECOND };
  }
}
function consume(store: TaskStore, record: Registration, rows: readonly JsonValue[]): Set<string> {
  const tasks = createTaskManager(store);
  const changed = new Set<string>();
  function apply(row: JsonValue): void {
    if (!(isBound(row, record) && label(row.provenance))) {
      return;
    }
    const usage = units(row);
    if (usage === undefined) {
      return;
    }
    const task = store.measured(record.source, row);
    if (task === undefined) {
      return;
    }
    tasks.accountAttempt(task, { ...usage, provenances: [row.provenance] });
    changed.add(task.id);
  }
  for (const row of rows) {
    apply(row);
  }
  return changed;
}
interface ManagedUsage {
  follow(record: Registration): void;
  read(task?: MeterAttempt): void;
  close(): void;
}
function sink(
  deps: ManagedDeps,
  record: Registration,
  options: { stamps: Map<string, string>; watches: Map<string, () => void> },
): void {
  const { stamps, watches } = options;
  try {
    const store = deps.store(false);
    const snapshot = deps.io.usage(record, stamps.get(record.source));
    if (store === undefined || snapshot === undefined) {
      return;
    }
    const changed = store.transaction(() => consume(store, record, snapshot.rows));
    if (watches.has(record.source)) {
      stamps.set(record.source, snapshot.stamp);
    }
    for (const id of changed) {
      deps.note("usage", id);
    }
  } catch (error) {
    deps.io.logger.warn("managed usage unavailable", { seat: record.seat, kind: typeof error });
  }
}
function createManagedUsage(deps: ManagedDeps): ManagedUsage {
  const watches = new Map<string, () => void>();
  const stamps = new Map<string, string>();
  let isClosed = false;
  function ingest(record: Registration): void {
    if (isClosed || record.receipt.assignment === undefined) {
      return;
    }
    sink(deps, record, { stamps, watches });
  }
  function follow(record: Registration): void {
    const { source, receipt } = record;
    if (isClosed || receipt.assignment === undefined) {
      return;
    }
    if (receipt.status !== "ready") {
      watches.get(source)?.();
      watches.delete(source);
      stamps.delete(source);
    } else if (!watches.has(source)) {
      try {
        watches.set(
          source,
          deps.io.watchUsage(record, (error?: unknown) => {
            if (error !== undefined) {
              deps.io.logger.warn("managed usage watch ended", { seat: record.seat, kind: typeof error });
              watches.get(source)?.();
              watches.delete(source);
            }
            ingest(record);
          }),
        );
      } catch (error) {
        deps.io.logger.warn("managed usage watch unavailable", { seat: record.seat, kind: typeof error });
      }
    }
    ingest(record);
  }
  return {
    follow,
    read(task?: MeterAttempt): void {
      const store = deps.store(false);
      if (store === undefined) {
        return;
      }
      if (task !== undefined) {
        const record = store.workLaunch(task);
        if (record !== undefined) {
          follow(record);
        }
        return;
      }
      for (const record of store.openLaunches()) {
        ingest(record);
      }
    },
    close(): void {
      isClosed = true;
      for (const stop of watches.values()) {
        stop();
      }
      watches.clear();
      stamps.clear();
    },
  };
}

export { createManagedUsage, type ManagedUsage };
