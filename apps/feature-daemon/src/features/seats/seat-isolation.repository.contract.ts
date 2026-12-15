import { expect, test } from "bun:test";
import type { ResourceRepository } from "./seat-isolation.repository.ts";
import type { Resource } from "./seat-isolation.types.ts";

const ID_LENGTH = 32;
export function resourceContract(open: () => ResourceRepository): void {
  test("reservation survives rename; neither name nor stale update can change the generation", () => {
    const ledger = open();
    const record: Resource = {
      resourceId: `res_${"a".repeat(ID_LENGTH)}`,
      mode: "ephemeral",
      configRevision: "1",
      pinnedBackendSpec: { mode: "ephemeral", root: "/example" },
      launchSeat: "demo",
      currentSeat: "demo",
      hasConfirmedProviderReadiness: false,
      lifecycleState: "reserved",
      cleanupStatus: "pending",
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    ledger.reserve(record);
    expect(ledger.get(record.resourceId)).toEqual(record);
    const renamed = { ...record, currentSeat: "second", episodeId: 5 };
    ledger.update(renamed);
    expect(() => ledger.reserve(record)).toThrow();
    expect(() => ledger.update({ ...record, launchSeat: "other" })).toThrow();
    expect(() => ledger.update({ ...record, resourceId: "unknown" })).toThrow();
    expect(ledger.list()).toEqual([renamed]);
  });
}
