import { expect, test } from "bun:test";
import type { Active } from "./attempt-lease.types.ts";
import type { AttemptLeaseStore } from "./attempt-lease-store.port.ts";

const active: Active = {
  state: "leased",
  generation: "seat_1",
  environmentId: "00000000-0000-4000-8000-000000000001",
  leaseId: "00000000-0000-4000-8000-000000000002",
  runId: "00000000-0000-4000-8000-000000000003",
  episodeId: "00000000-0000-4000-8000-000000000004",
  expiresAtMs: 10,
  endReason: null,
  fence: 2,
};

export function attemptStoreContract(open: () => AttemptLeaseStore): void {
  test("one episode cannot own two environments; a failed batch rolls back every change", () => {
    using store = open();
    const key = active.environmentId;
    store.transaction((rows) => rows.set(key, active));
    expect(() =>
      store.transaction((rows) => {
        rows.set(key, { ...active, fence: 3 });
        rows.set(active.runId, { ...active, environmentId: active.runId, leaseId: active.runId });
      }),
    ).toThrow();
    expect(() =>
      store.transaction((rows) => {
        rows.set(key, { ...active, fence: 3 });
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(store.transaction((rows) => [...rows.values()])).toEqual([active]);
  });

  test("quarantine survives until reset; available retains the fence, not the old binding", () => {
    using store = open();
    const { environmentId } = active;
    const row = { ...active, state: "quarantined", endReason: "restart" } as const;
    store.transaction((rows) => rows.set(environmentId, row));
    expect(store.transaction((rows) => rows.get(environmentId))).toEqual(row);
    const clean = { environmentId, state: "available", fence: active.fence } as const;
    store.transaction((rows) => rows.set(environmentId, clean));
    expect(() => store.transaction((rows) => rows.set(environmentId, { ...clean, fence: 1 }))).toThrow();
    expect(() => store.transaction((rows) => rows.delete(environmentId))).toThrow();
    expect(store.transaction((rows) => rows.get(environmentId))).toEqual(clean);
  });
}
