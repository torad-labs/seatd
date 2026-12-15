import { expect, test } from "bun:test";
import { attemptStoreContract } from "../../extensions/attempt-leases/attempt-lease-store.contract.ts";
import { openAttemptStore } from "./attempt-leases.sqlite.ts";

attemptStoreContract(() => openAttemptStore(":memory:", { isNew: true, verify: () => undefined }));

test("a corrupt authority file cannot be treated as an empty store", async () => {
  const file = Bun.file(`/tmp/seatd-attempt-${crypto.randomUUID()}.db`);
  try {
    await Bun.write(file, "not a database");
    expect(() => {
      using store = openAttemptStore(file.name ?? "", { isNew: false, verify: () => undefined });
      store.transaction((rows) => rows.size);
    }).toThrow();
    expect(await file.text()).toBe("not a database");
  } finally {
    await file.delete();
  }
});
