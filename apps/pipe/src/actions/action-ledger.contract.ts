import { expect, test } from "bun:test";
import { empty, enqueue, message, rowAt } from "./_actions.ts";
import { fence, reconcile } from "./action-ledger.machine.ts";
import type { ActionLedger } from "./action-ledger.port.ts";

interface Fixture extends Disposable {
  open(): ActionLedger;
}
function ledgerContract(create: () => Fixture): void {
  test("a dropped reply and a crash after fencing leave one admission, uncertain until evidence", () => {
    using fixture = create();
    const store = fixture.open();
    const queued = enqueue(empty(), message);
    expect(fixture.open().load()).toBeUndefined();
    store.commit(0, queued);
    expect(fixture.open().load()).toEqual({ revision: 1, value: queued });
    expect(() => fixture.open().commit(0, empty())).toThrow();
    expect(fixture.open().load()?.value).toEqual(queued);
    const writing = fence(queued, rowAt(queued));
    store.commit(1, writing);
    const recovered = fixture.open();
    const snapshot = recovered.load();
    expect(snapshot?.value).toEqual(writing);
    if (snapshot === undefined) {
      throw new Error("lost ledger");
    }
    expect(enqueue(snapshot.value, message)).toBe(snapshot.value);
    const result = reconcile(snapshot.value, { ...message, generation: 1, outcome: "applied" });
    recovered.commit(snapshot.revision, result);
    expect(fixture.open().load()?.value).toEqual(result);
    expect(() => store.commit(2, writing)).toThrow();
  });
}

export { ledgerContract };
