import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import { compileProgram, compileReactions } from "@seatd/program/reactions";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { replay } from "../run/reactions.policy.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { binding, objective, rules, run } from "./_inspection.ts";
import { causalInspection, outcome, showEndpoint } from "./causal-inspection.ts";
import { retireDeferredOnce } from "./deferred-retirement.ts";
import { type SettlementContext, settleRun } from "./run-settlement.ts";

const cleanupMs = 1000;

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

function bind(store: WorkflowStore, root: string): { ctx: SettlementContext; row: Lifetime } {
  const ctx = context(store, root);
  const { rows, journal } = ctx;
  const plan = compileReactions("inspection", rules, {
    objective: {
      ...objective,
      endpoint: {
        template: { id: "worker", adapter: "test", argv: ["worker"], cwd: root, workspace: "shared" },
        catalog: { adapter: "test", revision: "v1" },
        actions: ["inspect"],
        cleanupMs,
      },
    },
  });
  const row: Lifetime = { run, key: "worker", subject: "record", started: 1, plan };
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  rows.acquireWorkspaceLock(canonicalWorkspace(root).environmentId, root, run, "worker");
  rows.bind(row, live, journal);
  return { ctx, row };
}

function passInspection({ journal }: SettlementContext, result = "check.passed"): void {
  journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
  const request = journal.commit(run, 1, { at: 1, input: { kind: "dispatch", binding } })?.request;
  if (!request) {
    throw new Error("Missing inspection request");
  }
  const receipt = {
    request,
    application: "proof",
    outcome: result,
    ...(result !== "check.passed" && { fields: {} }),
  };
  journal.commit(run, 2, { at: 1, input: { kind: "receipt", receipt } });
  journal.commit(run, journal.read(run).revision, { at: 1, input: { kind: "reduce" } });
}

test("a successful inspection stays provisional until retirement succeeds", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using store = new WorkflowStore(":memory:");
  const { ctx, row } = bind(store, dir.path);
  passInspection(ctx);
  expect(causalInspection(store, run)).toMatchObject({ cleanup: "pending", disposition: "settling" });
  await settleRun(ctx, row, Date.now());
  expect(replay(ctx.journal.history(run))).toMatchObject({ cleanup: "proven", disposition: "success" });
  expect(ctx.rows.resetWorkspaceLock(canonicalWorkspace(dir.path).environmentId)).toBe(false);
});

test("a run whose tool cannot be stopped keeps its result, with the failed cleanup beside it", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    release: () => ({ ok: false, error: "BACKEND_DENIED", reason: "release refused" }),
  });
  const path = `${dir.path}/workflows.sqlite`;
  const kept = { cleanup: "failed", disposition: "success" };
  {
    using store = new WorkflowStore(path);
    const { ctx, row } = bind(store, dir.path);
    passInspection(ctx);
    await settleRun(ctx, row, Date.now());
    await settleRun(ctx, row, Date.now());
    const latest = ctx.rows.read(run);
    if (!latest) {
      throw new Error("Missing endpoint");
    }
    expect(latest).toMatchObject({ settled: true, isRetired: false });
    expect(latest.fault).toBeUndefined();
    expect(latest.cleanupFault?.reason).toContain("release refused");
    expect(latest.cleanupFault?.held.map(({ tool, seat, episode }) => [tool, seat, episode])).toEqual([
      ["worker", "worker", "seat_1"],
    ]);
    expect(outcome(ctx, latest)).toMatchObject({ cut: kept });
    expect(outcome(ctx, latest)).toHaveProperty("cleanupFault", latest.cleanupFault);
    expect(showEndpoint(ctx, latest)).toMatchObject({ cut: kept });
    expect(ctx.rows.resetWorkspaceLock(canonicalWorkspace(dir.path).environmentId)).toBe(true);
  }
  using store = new WorkflowStore(path);
  const journal = new ReactionStore(store);
  const { revision } = journal.read(run);
  const input = { kind: "settleCleanup", result: "proven" } as const;
  expect(() => journal.commit(run, revision, { at: Date.now(), input })).toThrow("No pending");
  expect(replay(journal.history(run))).toMatchObject(kept);
  expect(causalInspection(store, run)).toMatchObject(kept);
  expect(causalInspection(store, run)).toHaveProperty("cleanupFault.held.0.tool", "worker");
});

test("a lost cluster member cannot turn an unconfirmed onExit into a successful replay", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const ctx = context(store, dir.path);
  const term = cap.endpoint("term", {
    kind: "terminal",
    mode: "partitioned",
    endpoint: {
      template: { id: "term", cwd: dir.path, workspace: "shared", argv: ["tool"], adapter: "terminal" },
      catalog: { adapter: "terminal", revision: "1" },
      actions: ["readScreen", "waitExit"],
      cleanupMs,
    },
  });
  const source = program({
    name: "cleanup",
    caps: [term],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "open", when: "program.started" }, ({ request, onExit }) =>
        request("term.readScreen", {}, { onExit: [onExit("term.waitExit", { cap: "term" })] }),
      ),
      on({ id: "done", when: "terminal.ok" }, ({ stop }) => stop("success")),
    ],
  });
  const draft = compileProgram(source, {
    action: "term.readScreen",
    timeoutMs: cleanupMs,
    caps: [term],
    contract: spec({
      scope: "cleanup",
      limit: 2,
      proof: "terminal.ok",
      effects: { "term.readScreen": { input: {}, outcomes: { "terminal.ok": {} } } },
    }),
  });
  const plan = verifiedPlan(draft);
  const primary = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  const row = ctx.rows.bindCluster(
    { run, key: "worker", subject: "record", started: 1, plan },
    { primary, capLives: {}, leaseBindings: {} },
    ctx.journal,
  );
  passInspection(ctx, "terminal.ok");
  const said = "its exit step term.waitExit was not confirmed; its cleanup ended with: ";
  await expect(settleRun(ctx, row, Date.now())).rejects.toThrow(`had closed with success, but ${said}`);
  expect(replay(ctx.journal.history(run))).toMatchObject({ cleanup: "failed", disposition: "failure" });
  const exitFault = { result: "success", steps: ["term.waitExit"] };
  expect(causalInspection(store, run)).toMatchObject({
    missingEvidence: ["term.waitExit"],
    cleanup: "failed",
    disposition: "failure",
    event: "terminal.ok",
    exitFault,
  });
  const ended = { ...row, ...ctx.rows.read(run) };
  expect(ended.exitFault?.reason).toContain("not open");
  expect(outcome(ctx, ended)).toMatchObject({ cut: { event: "terminal.ok" }, exitFault });
});

test("a live fault retires even with no draining finalizer and an unbounded deadline", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using store = new WorkflowStore(":memory:");
  const { ctx, row } = bind(store, dir.path);
  const latest = ctx.rows.read(run);
  if (!latest) {
    throw new Error("Missing endpoint");
  }
  ctx.rows.save({ ...latest, fault: "lost ownership" });
  await settleRun(ctx, row, Number.MAX_SAFE_INTEGER);
  expect(ctx.rows.read(run)).toMatchObject({ settled: true, fault: "lost ownership" });
  expect(ctx.rows.resetWorkspaceLock(canonicalWorkspace(dir.path).environmentId)).toBe(true);
  expect(replay(ctx.journal.history(run))).toMatchObject({ phase: "closed", disposition: "invalidated" });
});

test("an old closed cut replays before and after completing its interrupted retirement", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  const path = `${dir.path}/upgrade.sqlite`;
  {
    using store = new WorkflowStore(path);
    const { ctx } = bind(store, dir.path);
    passInspection(ctx);
    const { cut, revision } = ctx.journal.read(run);
    const { pendingDisposition, cleanup: _cleanup, ...snapshot } = cut;
    const legacy = JSON.stringify({ ...snapshot, disposition: pendingDisposition });
    store.db.run("UPDATE reaction_runs SET snapshot=? WHERE run=?", [legacy, run]);
    store.db.run("UPDATE reaction_entries SET entry=json_set(entry,'$.cut',json(?)) WHERE run=? AND seq=?", [
      legacy,
      run,
      revision,
    ]);
    store.db.run("DROP TABLE reaction_legacy_prefix");
  }
  using reopened = new WorkflowStore(path);
  const ctx = context(reopened, dir.path);
  const row = ctx.rows.read(run);
  if (!row) {
    throw new Error("Missing interrupted run");
  }
  expect(replay(ctx.journal.history(run))).toMatchObject({ phase: "closed", disposition: "success" });
  await settleRun(ctx, row, Date.now());
  expect(replay(ctx.journal.history(run))).toMatchObject({ cleanup: "proven", disposition: "success" });
});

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

test("an isolated finished run keeps isRetired false and cleanup pending until stop is confirmed", async () => {
  const shortCleanupMs = 80;
  using dir = replayDirectory();
  const daemonLaunch = controlledRetireLaunch(dir.path);
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    retire: daemonLaunch.reply,
    inspect: daemonLaunch.reply,
  });
  using store = new WorkflowStore(":memory:");
  const ctx = context(store, dir.path);
  const plan = compileReactions("inspection", rules, {
    objective: {
      ...objective,
      endpoint: {
        template: { id: "worker", adapter: "test", argv: ["worker"], cwd: dir.path, workspace: "isolated" },
        catalog: { adapter: "test", revision: "v1" },
        actions: ["inspect"],
        cleanupMs: shortCleanupMs,
      },
    },
  });
  const row: Lifetime = { run, key: "worker", subject: "record", started: 1, plan };
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  ctx.rows.bind(row, live, ctx.journal);
  passInspection(ctx);
  await settleRun(ctx, row, Date.now());
  expect(ctx.rows.read(run)).toMatchObject({ settled: true, isRetired: false, isRetiring: true });
  expect(ctx.rows.read(run)?.fault).toBeUndefined();
  expect(replay(ctx.journal.history(run))).toMatchObject({
    cleanup: "pending",
    disposition: "settling",
    pendingDisposition: "success",
  });
  expect(await retireDeferredOnce(ctx, run)).toBe("pending");

  daemonLaunch.markSettled();
  expect(await retireDeferredOnce(ctx, run)).toBe("retired");
  expect(ctx.rows.read(run)).toMatchObject({ settled: true, isRetired: true });
  expect(ctx.rows.read(run)?.isRetiring).toBeUndefined();
  expect(ctx.rows.read(run)?.fault).toBeUndefined();
  expect(replay(ctx.journal.history(run))).toMatchObject({ cleanup: "proven", disposition: "success" });
});
