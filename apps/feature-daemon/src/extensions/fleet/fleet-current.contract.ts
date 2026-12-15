import { expect, test } from "bun:test";
import type { FleetCurrentWork } from "@seatd/protocol/fleet-current";
import { currentClaim } from "./fleet-current.service.ts";
import { createTaskManager } from "./task.service.ts";
import type { TaskStore } from "./task-store.port.ts";

type Open = () => TaskStore & Disposable;
type WithFile = (run: (open: Open) => void) => Promise<void>;
const worker = { seatId: "seat_1", now: 10 };
const builder = { seatId: "seat_2", now: 10 };
const linter = { seatId: "seat_3", now: 10 };
const supervisor = { seatId: undefined, now: 20 };
const assign = { action: "assign", id: "ship", seat: "worker", goal: "release", criteria: "ci" } as const;
const build = { ...assign, id: "private-build", seat: "builder" } as const;
const lint = { ...assign, id: "private-lint", seat: "linter" } as const;
const ship = { ...assign, dependsOn: [build.id, lint.id] } as const;
const target = { id: assign.id, attempt: 1 } as const;
const report = { action: "report", id: build.id, attempt: 1, artifact: "private-artifact" } as const;
const verify = { action: "verify", id: build.id, attempt: 1, verifier: "review" } as const;

function view(store: TaskStore): FleetCurrentWork | undefined {
  const task = store.active(worker.seatId);
  return task && currentClaim(store, { task, seatId: worker.seatId });
}

function seed(store: TaskStore): void {
  const tasks = createTaskManager(store);
  tasks.change({ ...builder, request: build });
  tasks.change({ ...linter, request: lint });
  tasks.change({ ...worker, request: ship });
}

function dependencyTests(open: Open): void {
  test("failure, retry and cancellation change the failed subset without releasing a prerequisite", () => {
    using store = open();
    seed(store);
    const tasks = createTaskManager(store);
    const fail = { action: "fail", id: lint.id, attempt: 1, reason: "private-reason" } as const;
    tasks.change({ ...linter, request: fail });
    const failed = view(store);
    expect(failed).toMatchObject({ state: "pending", pendingCount: 2, failedCount: 1, revision: 2 });
    expect(JSON.stringify(failed)).not.toContain("private");
    tasks.change({ ...linter, request: fail });
    expect(view(store)).toEqual(failed);
    const retry = { action: "retry", id: lint.id, attempt: 1, seat: lint.seat } as const;
    tasks.change({ ...linter, request: retry });
    expect(view(store)).toMatchObject({ pendingCount: 2, failedCount: 0, revision: 3 });
    const cancelled = { id: lint.id, attempt: 2 };
    tasks.change({ ...supervisor, request: { action: "cancel", ...cancelled } });
    tasks.change({ ...supervisor, request: { action: "archive", ...cancelled } });
    expect(view(store)).toMatchObject({
      pendingCount: 2,
      failedCount: 1,
      revision: 4,
      updatedAt: worker.now,
    });
  });

  test("a rolled back verification cannot advance the dependent's revision", () => {
    using store = open();
    seed(store);
    const tasks = createTaskManager(store);
    tasks.change({ ...builder, request: report });
    const before = view(store);
    expect(() =>
      store.transaction(() => {
        tasks.change({ ...supervisor, request: verify });
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(view(store)).toEqual(before);
  });
}

function budgetTests(open: Open): void {
  test("a retry carries the task sequence and late charges can exhaust its approved budget", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ ...worker, request: { ...assign, budgetTokens: 1 } });
    const approve = { action: "approve-budget", ...target, budgetTokens: 2 } as const;
    tasks.change({ ...supervisor, request: approve });
    expect(view(store)).toMatchObject({ revision: 2, updatedAt: worker.now, budgetExhausted: false });
    tasks.change({ ...supervisor, request: { action: "cancel", ...target } });
    expect(view(store)).toBeUndefined();
    tasks.change({ ...worker, request: { action: "retry", ...target, seat: assign.seat } });
    expect(view(store)).toMatchObject({ attempt: 2, revision: 4, budgetExhausted: false });
    tasks.accountAttempt(target, { tokens: 2 });
    expect(view(store)).toMatchObject({ attempt: 2, revision: 5, budgetExhausted: true });
  });

  test("same-clock changes advance the task revision; replays, unrelated work and private usage do not", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ ...worker, request: { ...assign, budgetTokens: 2 } });
    expect(view(store)).toMatchObject({ revision: 1, budgetExhausted: false });
    const work = { ...worker, request: { action: "work", ...target } } as const;
    tasks.change(work);
    tasks.change(work);
    tasks.change({ ...builder, request: build });
    tasks.accountAttempt(target, { tokens: 1 });
    expect(view(store)).toMatchObject({ revision: 2, updatedAt: worker.now, budgetExhausted: false });
    tasks.accountAttempt(target, { tokens: 1 });
    const exhausted = view(store);
    expect(exhausted).toMatchObject({ revision: 3, updatedAt: worker.now, budgetExhausted: true });
    tasks.accountAttempt(target, { tokens: 1 });
    expect(view(store)).toEqual(exhausted);
    const approve = { action: "approve-budget", ...target, budgetTokens: 4 } as const;
    tasks.change({ ...supervisor, request: approve });
    expect(view(store)).toMatchObject({ revision: 4, updatedAt: worker.now, budgetExhausted: false });
    expect(tasks.change({ ...supervisor, request: approve }).ok).toBe(false);
    expect(view(store)).toMatchObject({ revision: 4 });
  });
}

export function runCurrentContract(open: Open, withFile: WithFile): void {
  dependencyTests(open);
  budgetTests(open);

  test("partial release survives reopen without restarting the state clock", async () => {
    await withFile((reopen) => {
      {
        using first = reopen();
        seed(first);
        const tasks = createTaskManager(first);
        expect(view(first)).toMatchObject({ pendingCount: 2, failedCount: 0, revision: 1 });
        tasks.change({ ...builder, request: report });
        tasks.change({ ...supervisor, request: verify });
        expect(view(first)).toMatchObject({ pendingCount: 1, revision: 2, updatedAt: worker.now });
      }
      using store = reopen();
      const tasks = createTaskManager(store);
      tasks.change({ ...supervisor, request: verify });
      expect(view(store)).toMatchObject({ state: "pending", pendingCount: 1, revision: 2 });
      tasks.change({ ...linter, request: { ...report, id: lint.id } });
      tasks.change({ ...supervisor, request: { ...verify, id: lint.id } });
      expect(view(store)).toMatchObject({
        state: "assigned",
        pendingCount: 0,
        failedCount: 0,
        revision: 3,
        updatedAt: supervisor.now,
      });
    });
  });
}
