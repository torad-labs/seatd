import { expect, test } from "bun:test";
import { empty, enqueue, message, pipe, rowAt } from "./_actions.ts";
import {
  admit,
  fence,
  reconcile,
  recoveredLedger,
  replaceGeneration,
  resumed,
  retire,
} from "./action-ledger.machine.ts";

const queued = enqueue(empty(), message);
const writing = fence(queued, rowAt(queued));
const evidence = { sender: "desk", id: "one", generation: 1, outcome: "entered" } as const;
const cancel = { ...message, id: "cancel", class: "control", kind: "cancel_work", workId: "run" } as const;

test("only a continuing launch recovers the uncertain write, never an older or conflicting child", () => {
  const prior = { ...writing, launchIdentity: "session" };
  const { owner } = prior;
  const next = { ...pipe, generation: pipe.generation + 1, child: pipe.child + 1 };
  for (const current of [pipe, next]) {
    const recovered = recoveredLedger(prior, current, owner, "session");
    expect(rowAt(recovered).receipt.outcome).toBe("uncertain");
    expect(enqueue(recovered, message)).toBe(recovered);
  }
  const conflicting = [
    { ...prior, owner: "other" },
    { ...prior, launchIdentity: "other" },
    { ...prior, source: "other" },
    { ...prior, generation: next.generation },
    { ...prior, child: next.child },
  ];
  for (const ledger of conflicting) {
    expect(() => recoveredLedger(ledger, pipe, owner, "session")).toThrow(
      "managed owner or generation conflict",
    );
  }
});

test("a sender owns its id from the first admission through settlement", () => {
  for (const ledger of [queued, writing, reconcile(writing, evidence)]) {
    expect(enqueue(ledger, message)).toBe(ledger);
    expect(admit(ledger, { action: message, fingerprint: "changed" }).receipt.reason).toBe("id_conflict");
    expect(enqueue(ledger, { ...message, sender: "other" }).rows).toHaveLength(2);
  }
});
test("only evidence matching an uncertain write can settle it", () => {
  expect(reconcile(queued, evidence)).toBe(queued);
  expect(fence(writing, rowAt(writing))).toBe(writing);
  expect(fence(writing, rowAt(queued))).toBe(writing);
  expect(reconcile(writing, { ...evidence, generation: 2 })).toBe(writing);
  for (const outcome of ["entered", "refused", "applied"] as const) {
    const settled = reconcile(writing, { ...evidence, outcome });
    expect(rowAt(settled).receipt).toEqual({
      ...evidence,
      outcome,
      seq: 3,
      ...(outcome === "refused" && { reason: "driver_refused" }),
    });
    expect(reconcile(settled, evidence)).toBe(settled);
  }
});
test("cancellation withdraws only its work and fences later arrivals", () => {
  const next = enqueue(
    enqueue(enqueue(queued, { ...message, workId: "run", id: "two" }), {
      ...message,
      workId: "run",
      id: "three",
    }),
    cancel,
  );
  expect(next.rows.map((row) => row.receipt.outcome)).toEqual(["accepted", "refused", "refused", "applied"]);
  expect(next.rows.at(-1)?.receipt.cancellation).toEqual({
    workId: "run",
    abandoned: 2,
    disposition: "abandoned",
  });
  expect(enqueue(next, { ...message, workId: "run", id: "four" }).rows.at(-1)?.receipt.reason).toBe(
    "cancelled",
  );
});
test("cancelling an unconfirmed write retires the generation even after late evidence", () => {
  const first = enqueue(empty(), { ...message, workId: "run" });
  const next = enqueue(fence(first, rowAt(first)), cancel);
  expect(rowAt(next, 1).receipt.cancellation?.disposition).toBe("retire");
  expect(reconcile(next, evidence).isRetired).toBe(true);
  expect(enqueue(next, { ...message, id: "new" }).rows.at(-1)?.receipt.reason).toBe("retired");
  expect(replaceGeneration(next, pipe)).toBe(next);
  expect(replaceGeneration(next, { ...pipe, generation: 2 }).isRetired).toBe(false);
});
test("entry needs current settlement before abandonment, unlike a completed raw write", () => {
  const first = enqueue(empty(), { ...message, workId: "run" });
  const sent = fence(first, rowAt(first));
  const entered = reconcile(sent, evidence);
  const applied = reconcile(sent, { ...evidence, outcome: "applied" });
  const request = { action: cancel, fingerprint: "cancel" };
  const edge = { generation: 1, phase: "open", kind: "deferred", id: "pending" } as const;
  const active = { generation: 1, active: [edge] };
  const idle = { generation: 1, active: [] };
  const abandoned = { cancellation: { disposition: "abandoned" } };
  expect(admit(applied, { ...request, activity: active }).receipt).toMatchObject(abandoned);
  expect(admit(entered, { ...request, activity: idle }).receipt).toMatchObject(abandoned);
  for (const activity of [active, { ...idle, generation: 2 }]) {
    const { ledger, receipt } = admit(entered, { ...request, activity });
    expect(receipt.cancellation?.disposition).toBe("retire");
    expect(admit(ledger, { ...request, activity: idle }).receipt).toEqual(receipt);
    expect(enqueue(ledger, { ...message, id: "next" }).rows.at(-1)?.receipt.reason).toBe("retired");
  }
});

test("a replaced program leaves the next one its owner's settings, and nothing that was meant for it alone", () => {
  const setting = { ...message, kind: "set_effort", payload: "high", expectedGeneration: 1 };
  const asked = {
    owned: setting,
    guest: { ...setting, sender: "guest" },
    pinned: { ...setting, expectedChild: pipe.child },
    aimed: { ...setting, targetEntity: { kind: "config", id: "effort" } },
    text: message,
  } as const;
  const waiting = Object.entries(asked).reduce(
    (ledger, [id, action]) => enqueue(ledger, { ...action, id }),
    empty(),
  );
  const next = replaceGeneration(waiting, { ...pipe, generation: 2 });
  const [owned, ...others] = next.rows;
  expect(owned?.receipt).toMatchObject({ outcome: "accepted", generation: 2 });
  expect(owned?.action.expectedGeneration).toBe(2);
  expect(owned?.fingerprint).toBe(rowAt(waiting).fingerprint);
  for (const { receipt } of others) {
    expect(receipt, receipt.id).toMatchObject({
      outcome: "refused",
      reason: "retired",
      detail: "the program was replaced",
      generation: 1,
    });
  }
  expect(resumed(waiting, { ...pipe, generation: 2 }).rows[0]?.receipt.reason).toBe("retired");
});

test("retirement and stale targets never actuate queued work", () => {
  expect(rowAt(retire(queued)).receipt.reason).toBe("retired");
  expect(rowAt(fence(queued, rowAt(queued), { refusal: "stale_target" })).receipt.reason).toBe(
    "stale_target",
  );
});
