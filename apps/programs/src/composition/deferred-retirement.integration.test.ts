import { expect, test } from "bun:test";
import { compileReactions } from "@seatd/program/reactions";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { replay } from "../run/reactions.policy.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { binding, objective, rules, run } from "./_inspection.ts";
import { retireDeferredOnce } from "./deferred-retirement.ts";
import { type SettlementContext, settleRun } from "./run-settlement.ts";

const SHORT_CLEANUP_MS = 80;

function context(store: WorkflowStore, root: string): SettlementContext {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  return {
    root,
    store,
    rows,
    journal,
    servicePool: new ServicePool(rows),
    host: { signal: new AbortController().signal, changed: () => undefined },
    timers: new Map(),
  };
}

function passInspection({ journal }: SettlementContext): void {
  journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
  const request = journal.commit(run, 1, { at: 1, input: { kind: "dispatch", binding } })?.request;
  if (!request) {
    throw new Error("Missing inspection request");
  }
  const receipt = { request, application: "proof", outcome: "check.passed" };
  journal.commit(run, 2, { at: 1, input: { kind: "receipt", receipt } });
  journal.commit(run, journal.read(run).revision, { at: 1, input: { kind: "reduce" } });
}

function buildIsolatedRow(ctx: SettlementContext, dirPath: string): Lifetime {
  const plan = compileReactions("inspection", rules, {
    objective: {
      ...objective,
      endpoint: {
        template: { id: "worker", adapter: "test", argv: ["worker"], cwd: dirPath, workspace: "isolated" },
        catalog: { adapter: "test", revision: "v1" },
        actions: ["inspect"],
        cleanupMs: SHORT_CLEANUP_MS,
      },
    },
  });
  const row: Lifetime = { run, key: "worker", subject: "record", started: 1, plan };
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  ctx.rows.bind(row, live, ctx.journal);
  passInspection(ctx);
  return row;
}

function controlledRetireLaunch(dirPath: string): {
  markSettled(): void;
  reply(): { readonly ok: true; readonly result: Record<string, string | boolean> };
} {
  const launchState = { status: "retiring" };
  return {
    markSettled(): void {
      launchState.status = "settled";
    },
    reply: () => ({
      ok: true,
      result: {
        launchKey: "worker",
        scoped: true,
        declaration: "worker",
        status: launchState.status,
        cwd: dirPath,
        directory: dirPath,
        session: `${run}:worker`,
        seat: "worker",
        episode: "seat_1",
      },
    }),
  };
}

test("temporary cancelling and busy refusals retry deferred retirement until stop is confirmed", async () => {
  using dir = replayDirectory();
  const daemonLaunch = controlledRetireLaunch(dir.path);
  const refusals = [
    "worker is cancelling",
    "managed work is cancelling",
    "managed operation incomplete; reconcile the keyed receipt",
  ];
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    retire: () => {
      const nextReason = refusals.shift();
      if (nextReason !== undefined) {
        return { ok: false, error: "BACKEND_DENIED", reason: nextReason };
      }
      return daemonLaunch.reply();
    },
    inspect: daemonLaunch.reply,
  });
  using store = new WorkflowStore(":memory:");
  const ctx = context(store, dir.path);
  const row = buildIsolatedRow(ctx, dir.path);
  await settleRun(ctx, row, Date.now());
  expect(ctx.rows.read(run)).toMatchObject({ settled: true, isRetired: false, isRetiring: true });
  expect(ctx.rows.read(run)?.fault).toBeUndefined();
  expect(await retireDeferredOnce(ctx, run)).toBe("pending");
  expect(await retireDeferredOnce(ctx, run)).toBe("pending");
  expect(ctx.rows.read(run)?.fault).toBeUndefined();
  daemonLaunch.markSettled();
  expect(await retireDeferredOnce(ctx, run)).toBe("retired");
  expect(ctx.rows.read(run)).toMatchObject({ settled: true, isRetired: true });
  expect(ctx.rows.read(run)?.fault).toBeUndefined();
  expect(replay(ctx.journal.history(run))).toMatchObject({ cleanup: "proven", disposition: "success" });
});

test("real refusals and malformed daemon replies end deferred cleanup as failed and leave the run its result", async () => {
  for (const terminalReply of [
    { ok: false, error: "BACKEND_DENIED", reason: "archived task conflict" },
    { ok: true, result: {} },
  ]) {
    using dir = replayDirectory();
    const daemonLaunch = controlledRetireLaunch(dir.path);
    let hasEnteredDeferred = false;
    using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
      retire: () => {
        if (!hasEnteredDeferred) {
          hasEnteredDeferred = true;
          return daemonLaunch.reply();
        }
        return terminalReply;
      },
      inspect: daemonLaunch.reply,
    });
    using store = new WorkflowStore(":memory:");
    const ctx = context(store, dir.path);
    const row = buildIsolatedRow(ctx, dir.path);
    await settleRun(ctx, row, Date.now());
    expect(await retireDeferredOnce(ctx, run)).toBe("failed");
    expect(ctx.rows.read(run)).toMatchObject({
      settled: true,
      isRetired: false,
      cleanupFault: { held: [{ tool: "worker", seat: "worker" }] },
    });
    expect(ctx.rows.read(run)?.fault).toBeUndefined();
    expect(ctx.rows.read(run)?.isRetiring).toBeUndefined();
    expect(replay(ctx.journal.history(run))).toMatchObject({ cleanup: "failed", disposition: "success" });
  }
});
