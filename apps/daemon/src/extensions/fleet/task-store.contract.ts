import { expect, test } from "bun:test";
import { runCurrentContract } from "./fleet-current.contract.ts";
import { createTaskManager } from "./task.service.ts";
import { runSchedulingContract } from "./task-scheduling.contract.ts";
import type { TaskStore } from "./task-store.port.ts";
import { runVerificationContract } from "./task-verification.contract.ts";

type Open = () => TaskStore & Disposable;
type WithFile = (run: (open: Open) => void) => Promise<void>;
const seatId = "generation-a";
const now = 100;
const later = 110;
const end = 120;
const interval = 10;
const secondAttempt = 2;
const id = "build";
const target = { id, attempt: 1 } as const;
const assign = {
  action: "assign",
  id,
  seat: "worker",
  goal: "release",
  criteria: "ci",
  dependsOn: [],
} as const;
const work = { action: "work", ...target } as const;
const report = { action: "report", ...target, artifact: "commit-1" } as const;
const verify = { action: "verify", ...target, verifier: "ci-1" } as const;
const retry = { action: "retry", ...target, seat: assign.seat } as const;
const archive = { action: "archive", ...target } as const;
const offline = { seatId: undefined, now } as const;
const live = { seatId, now } as const;

function ownershipTests(open: Open): void {
  test("claims are exclusive and identical assignment replays do not reset progress", () => {
    using store = open();
    const tasks = createTaskManager(store);
    expect(tasks.change({ request: assign, ...offline }).ok).toBe(false);
    expect(tasks.change({ request: assign, ...live }).ok).toBe(true);
    expect(tasks.change({ request: work, ...live }).ok).toBe(true);
    expect(tasks.change({ request: assign, seatId, now: later })).toMatchObject({
      ok: true,
      value: { state: "working", updatedAt: now },
    });
    expect(tasks.change({ request: { ...assign, criteria: "different" }, ...live }).ok).toBe(false);
    expect(tasks.change({ request: { ...assign, id: "second" }, ...live }).ok).toBe(false);
    expect(tasks.change({ request: verify, ...offline }).ok).toBe(false);
    expect(tasks.change({ request: report, ...live }).ok).toBe(true);
    expect(tasks.change({ request: { ...report, artifact: "other" }, ...live }).ok).toBe(false);
    expect(tasks.change({ request: { ...assign, id: "second" }, ...live }).ok).toBe(true);
    expect(tasks.change({ request: verify, ...offline }).ok).toBe(true);
    expect(tasks.list(now).map((task) => task.state)).toEqual(["verified", "assigned"]);
  });

  test("a replacement generation needs an explicit retry; old messages cannot act on it", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: assign, ...live });
    tasks.change({ request: work, ...live });
    const replacement = { seatId: "generation-b", now: later };
    const block = { action: "block", ...target, reason: "review" } as const;
    const fail = { action: "fail", ...target, reason: "ci" } as const;
    for (const request of [work, block, fail, report]) {
      expect(tasks.change({ request, ...replacement }).ok).toBe(false);
      expect(tasks.change({ request, ...offline }).ok).toBe(false);
    }
    expect(tasks.change({ request: retry, ...live }).ok).toBe(false);
    expect(tasks.change({ request: retry, ...offline }).ok).toBe(false);
    expect(tasks.change({ request: retry, ...replacement })).toMatchObject({
      ok: true,
      value: { attempt: 2, state: "assigned", corrections: 1 },
    });
    expect(store.get(id, 1)?.task).toMatchObject({ state: "cancelled", seatId, workingMs: interval });
    expect(tasks.change({ request: retry, ...replacement }).ok).toBe(false);
    expect(tasks.change({ request: report, ...replacement }).ok).toBe(false);
    expect(tasks.change({ request: { ...report, attempt: 2 }, ...live }).ok).toBe(false);
    expect(tasks.change({ request: { ...report, attempt: 2 }, ...replacement }).ok).toBe(true);
  });
}

function accountingTests(open: Open): void {
  test("time is projected once and turn deltas do not change the state clock", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: assign, ...live });
    tasks.change({ request: work, ...live });
    tasks.accountAttempt({ id: "other", attempt: 1 }, { tokens: 1 });
    tasks.accountAttempt(target, { tokens: 1 });
    tasks.accountAttempt(target, { tokens: 1, costUsd: 1 });
    expect(tasks.list(later)[0]).toMatchObject({ workingMs: interval, updatedAt: now, tokens: 2 });
    const block = { action: "block", ...target, reason: "review" } as const;
    tasks.change({ request: block, seatId, now: later });
    expect(tasks.list(end)[0]).toMatchObject({ blockedMs: interval, workingMs: interval });
    tasks.change({ request: work, seatId, now: end });
    tasks.change({ request: report, seatId, now: end });
    const [task] = tasks.list(end + interval);
    expect(task).toMatchObject({ blockedMs: interval, workingMs: interval, tokens: 2, costUsd: 1 });
    expect(task).not.toHaveProperty("reason");
  });

  test("offline review preserves the rejected report, and a retry starts a distinct attempt", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: assign, ...live });
    tasks.change({ request: report, ...live });
    const request = { action: "fail", ...target, reason: "ci" } as const;
    expect(tasks.change({ request, seatId: "replacement", now }).ok).toBe(false);
    expect(tasks.change({ request, ...offline }).ok).toBe(true);
    expect(tasks.change({ request: retry, ...live }).ok).toBe(true);
    expect(store.get(id, 1)?.task).toMatchObject({ state: "failed", artifact: "commit-1", reason: "ci" });
    expect(tasks.list(now)).toHaveLength(1);
    expect(tasks.list(now)[0]).not.toHaveProperty("artifact");
    expect(tasks.list(now)[0]).not.toHaveProperty("reason");
    expect(tasks.change({ request: { action: "cancel", id, attempt: 2 }, ...offline }).ok).toBe(true);
    expect(tasks.change({ request: { ...retry, attempt: 2 }, ...live })).toMatchObject({
      ok: true,
      value: { corrections: 2 },
    });
  });
}

const capacity = 64;

function lateUsageTests(open: Open): void {
  test("the final turn stays with its report through verification and archival, not the next claim", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: assign, ...live });
    tasks.accountAttempt(target, { tokens: 1 });
    expect(store.active(seatId)?.tokens).toBe(1);
    tasks.change({ request: report, seatId, now: later });
    tasks.change({ request: { ...assign, id: "second" }, seatId, now: end });
    tasks.accountAttempt(target, { tokens: 1 });
    tasks.accountAttempt({ id: "second", attempt: 1 }, { tokens: 1 });
    expect(store.get(id)?.task).toMatchObject({ state: "reported", updatedAt: later, tokens: 2 });
    tasks.change({ request: verify, seatId: undefined, now: end });
    tasks.accountAttempt(target, { costUsd: 1 });
    expect(store.get(id)?.task).toMatchObject({ state: "verified", updatedAt: end, costUsd: 1 });
    tasks.change({ request: archive, ...offline });
    tasks.accountAttempt(target, { costUsd: 1 });
    expect(store.get(id)).toMatchObject({
      isArchived: true,
      task: { state: "verified", verifier: "ci-1", tokens: 2, costUsd: 2, updatedAt: end },
    });
    expect(tasks.list(end).map((task) => task.id)).toEqual(["second"]);
    expect(store.active(seatId)).toMatchObject({ id: "second", tokens: 1, state: "assigned" });
    expect(store.active(seatId)).not.toHaveProperty("costUsd");
  });

  test("a late sample updates the original attempt and the same task’s cumulative retry budget", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: assign, ...live });
    tasks.change({ request: { action: "fail", ...target, reason: "ci" }, seatId, now: later });
    tasks.accountAttempt(target, { tokens: 1, humanWaitMs: interval });
    expect(store.get(id)?.task).toMatchObject({ state: "failed", tokens: 1 });
    tasks.change({ request: retry, seatId, now: end });
    tasks.accountAttempt(target, { tokens: 1, costUsd: 1, humanWaitMs: interval });
    tasks.accountAttempt({ id, attempt: secondAttempt }, { humanWaitMs: interval });
    tasks.accountAttempt({ id, attempt: secondAttempt + 1 }, { tokens: 1 });
    expect(store.get(id, 1)).toMatchObject({
      isArchived: true,
      task: { state: "failed", reason: "ci", updatedAt: later, tokens: 2, costUsd: 1 },
    });
    expect(store.get(id, 1)?.task.humanWaitMs).toBe(interval + interval);
    expect(store.active(seatId)?.humanWaitMs).toBe(interval + interval + interval);
    expect(store.active(seatId)).toMatchObject({ attempt: 2, state: "assigned", tokens: 2, costUsd: 1 });
  });
}

function amendmentTests(open: Open): void {
  const approve = { action: "approve-budget", ...target, budgetTokens: 3 } as const;
  const reject = { action: "fail", ...target, reason: "review" } as const;

  test("an exhausted budget stops work and retry, not reporting, review or late charges", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: { ...assign, budgetTokens: 1 }, ...live });
    tasks.change({ request: work, ...live });
    tasks.accountAttempt(target, { tokens: 1 });
    expect(tasks.change({ request: work, ...live }).ok).toBe(false);
    expect(store.active(seatId)?.state).toBe("working");
    expect(tasks.change({ request: report, ...live }).ok).toBe(true);
    expect(tasks.change({ request: reject, ...offline }).ok).toBe(true);
    tasks.accountAttempt(target, { tokens: 1 });
    expect(tasks.change({ request: retry, ...live }).ok).toBe(false);
    expect(tasks.change({ request: { ...approve, budgetTokens: 2 }, ...offline }).ok).toBe(false);
    expect(tasks.change({ request: approve, ...offline }).ok).toBe(true);
    expect(tasks.change({ request: approve, ...offline }).ok).toBe(false);
    expect(tasks.change({ request: retry, ...live }).ok).toBe(true);
    expect(store.active(seatId)).toMatchObject({ budgetTokens: approve.budgetTokens, tokens: 2 });
    const resume = { ...work, attempt: secondAttempt };
    expect(tasks.change({ request: resume, ...live }).ok).toBe(true);
    tasks.accountAttempt(target, { tokens: 1 });
    expect(tasks.change({ request: resume, ...live }).ok).toBe(false);
    expect(tasks.change({ request: { ...approve, budgetTokens: 4 }, ...live }).ok).toBe(false);
  });
}

function transactionTests(open: Open): void {
  test("rollback restores the previous attempt and its exclusive claim", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: assign, ...live });
    expect(() =>
      store.transaction(() => {
        const result = tasks.change({ request: retry, seatId: "replacement", now: later });
        if (!result.ok) {
          throw new Error(result.error);
        }
        throw new Error("abort retry");
      }),
    ).toThrow("abort retry");
    expect(store.active(seatId)).toMatchObject({ id, attempt: 1, state: "assigned" });
    expect(store.get(id, secondAttempt)).toBeUndefined();
    expect(store.active("replacement")).toBeUndefined();
  });

  test("the visible set never evicts work and only closed tasks can make room", () => {
    using store = open();
    const tasks = createTaskManager(store);
    tasks.change({ request: assign, ...live });
    expect(tasks.change({ request: archive, ...offline }).ok).toBe(false);
    for (let index = 1; index < capacity; index += 1) {
      const request = { ...assign, id: String(index) };
      expect(tasks.change({ request, seatId: String(index), now }).ok).toBe(true);
    }
    const extra = { request: { ...assign, id: "extra" }, seatId: "extra", now };
    expect(tasks.change(extra).ok).toBe(false);
    expect(tasks.list(now)).toHaveLength(capacity);
    tasks.change({ request: { action: "cancel", ...target }, ...offline });
    expect(tasks.change({ request: archive, ...offline }).ok).toBe(true);
    expect(tasks.change({ request: retry, ...live }).ok).toBe(false);
    expect(tasks.change(extra).ok).toBe(true);
  });
}

export function runTaskStoreContract(open: Open, withFile: WithFile): void {
  ownershipTests(open);
  accountingTests(open);
  lateUsageTests(open);
  transactionTests(open);
  amendmentTests(open);
  runCurrentContract(open, withFile);
  runSchedulingContract(open, withFile);
  runVerificationContract(open, withFile);

  test("reopen preserves the owner and archived verification, not a reusable task id", async () => {
    await withFile((reopen) => {
      const next = { ...assign, id: "ship", parent: id, dependsOn: [id] };
      {
        using first = reopen();
        const tasks = createTaskManager(first);
        expect(tasks.change({ request: { ...next, dependsOn: [] }, ...live }).ok).toBe(false);
        tasks.change({ request: assign, ...live });
        tasks.change({ request: report, ...live });
        expect(tasks.change({ request: { ...next, dependsOn: ["unknown"] }, ...live }).ok).toBe(false);
        tasks.change({ request: verify, ...offline });
        tasks.change({ request: archive, ...offline });
      }
      using second = reopen();
      const tasks = createTaskManager(second);
      expect(tasks.list(now)).toEqual([]);
      expect(tasks.change({ request: assign, ...live }).ok).toBe(false);
      expect(tasks.change({ request: next, ...live }).ok).toBe(true);
      using rival = reopen();
      const other = createTaskManager(rival);
      expect(other.change({ request: { ...assign, id: "third" }, ...live }).ok).toBe(false);
      expect(other.list(now)[0]?.id).toBe("ship");
    });
  });
}
