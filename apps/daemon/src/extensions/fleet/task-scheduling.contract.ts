import { expect, test } from "bun:test";
import { createTaskManager } from "./task.service.ts";
import type { TaskStore } from "./task-store.port.ts";

type Open = () => TaskStore & Disposable;
type WithFile = (run: (open: Open) => void) => Promise<void>;
const now = 100;
const later = 110;
const end = 120;
const build = { action: "assign", id: "build", seat: "builder", goal: "release", criteria: "ci" } as const;
const lint = { ...build, id: "lint", seat: "linter" } as const;
const ship = { ...build, id: "ship", seat: "shipper", dependsOn: [build.id, lint.id] } as const;
const shipping = { seatId: "shipper-1", now } as const;
const builder = { seatId: "builder-1", now } as const;
const linter = { seatId: "linter-1", now } as const;
const review = { seatId: undefined, now: later } as const;
const target = { id: ship.id, attempt: 1 } as const;
const report = { action: "report", id: build.id, attempt: 1, artifact: "revision" } as const;
const verify = { action: "verify", id: build.id, attempt: 1, verifier: "ci" } as const;
const retry = { action: "retry", ...target, seat: ship.seat } as const;

function seedPrerequisites(open: Open): void {
  using store = open();
  const tasks = createTaskManager(store);
  tasks.change({ request: build, ...builder });
  tasks.change({ request: lint, ...linter });
  tasks.change({ request: ship, ...shipping });
  tasks.change({ request: report, ...builder });
  tasks.change({ request: { ...report, id: lint.id }, ...linter });
  tasks.change({ request: verify, ...review });
  tasks.change({ request: { ...ship, id: "tag", seat: "tagger" }, seatId: "tagger-1", now: later });
}

function runSchedulingContract(openStore: Open, withFile: WithFile): void {
  reservationTests(openStore);
  test("pending claims survive reopen and release together with final verification or not at all", async () => {
    await withFile((open) => {
      seedPrerequisites(open);
      using reopened = open();
      const tasks = createTaskManager(reopened);
      expect(tasks.change({ request: ship, ...shipping })).toMatchObject({
        ok: true,
        value: { state: "pending", pendingOn: [lint.id], updatedAt: now },
      });
      const final = { request: { ...verify, id: lint.id }, seatId: undefined, now: end };
      expect(reopened.active(shipping.seatId)).toMatchObject({ state: "pending", pendingOn: [lint.id] });
      expect(() =>
        reopened.transaction(() => {
          tasks.change(final);
          if (reopened.active(shipping.seatId)?.state !== "assigned") {
            throw new Error("not released");
          }
          throw new Error("abort verification");
        }),
      ).toThrow("abort verification");
      expect(reopened.get(lint.id)?.task.state).toBe("reported");
      expect(reopened.active(shipping.seatId)?.state).toBe("pending");
      expect(tasks.change(final).ok).toBe(true);
      const ready = reopened.active(shipping.seatId);
      expect(ready).toMatchObject({ state: "assigned", dependsOn: ship.dependsOn, updatedAt: end });
      expect(ready).not.toHaveProperty("pendingOn");
      expect(reopened.active("tagger-1")?.state).toBe("assigned");
      expect(
        tasks.change({ request: { action: "work", ...target }, seatId: shipping.seatId, now: end }).ok,
      ).toBe(true);
    });
  });
}

function reservationTests(open: Open): void {
  test("pending reserves a generation without admitting a dispatch receipt, work or report", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: build, ...builder });
    expect(tasks.change({ request: ship, ...shipping }).ok).toBe(false);
    expect(store.active(shipping.seatId)).toBeUndefined();
    tasks.change({ request: lint, ...linter });
    expect(tasks.change({ request: ship, ...shipping })).toMatchObject({
      ok: true,
      value: { state: "pending", pendingOn: ship.dependsOn },
    });
    expect(tasks.change({ request: { ...ship, id: "other" }, ...shipping }).ok).toBe(false);
    expect(tasks.change({ request: { action: "work", ...target }, ...shipping }).ok).toBe(false);
    expect(tasks.change({ request: { ...report, ...target }, ...shipping }).ok).toBe(false);
  });

  test("retries track the prerequisite ID across generations and never revive cancelled dependents", () => {
    using store = open();
    const tasks = createTaskManager(store);
    const replacement = { seatId: "shipper-2", now: later };
    tasks.change({ request: build, ...builder });
    tasks.change({ request: { ...ship, dependsOn: [build.id] }, ...shipping });
    tasks.change({ request: { ...lint, dependsOn: [build.id] }, ...linter });
    expect(tasks.change({ request: retry, ...replacement })).toMatchObject({
      ok: true,
      value: { attempt: 2, state: "pending", pendingOn: [build.id] },
    });
    expect(store.active(shipping.seatId)).toBeUndefined();
    tasks.change({ request: { action: "cancel", id: lint.id, attempt: 1 }, ...review });
    tasks.change({ request: { action: "cancel", id: build.id, attempt: 1 }, ...review });
    tasks.change({ request: { ...retry, id: build.id, seat: build.seat }, ...builder });
    tasks.change({ request: { ...report, attempt: 2 }, ...builder });
    expect(tasks.change({ request: verify, ...review }).ok).toBe(false);
    expect(store.active(replacement.seatId)?.state).toBe("pending");
    expect(tasks.change({ request: { ...verify, attempt: 2 }, ...review }).ok).toBe(true);
    expect(store.active(replacement.seatId)).toMatchObject({ state: "assigned", attempt: 2 });
    expect(store.get(ship.id, 1)?.task.state).toBe("cancelled");
    expect(store.get(lint.id)?.task.state).toBe("cancelled");
    expect(tasks.change({ request: { ...retry, id: lint.id, seat: lint.seat }, ...linter })).toMatchObject({
      ok: true,
      value: { state: "assigned", attempt: 2 },
    });
  });
}

export { runSchedulingContract };
