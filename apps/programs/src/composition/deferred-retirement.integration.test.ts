import { expect, test } from "bun:test";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { replay } from "../run/reactions.policy.ts";
import { run } from "./_inspection.ts";
import { closedWorker, controlledRetireLaunch, settlementContext } from "./_settled-worker.ts";
import { retireDeferredOnce } from "./deferred-retirement.ts";
import { settleRun } from "./run-settlement.ts";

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
  const ctx = settlementContext(store, dir.path);
  const row = closedWorker(ctx, "isolated");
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
    const ctx = settlementContext(store, dir.path);
    const row = closedWorker(ctx, "isolated");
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
