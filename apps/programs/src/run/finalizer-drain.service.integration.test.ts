import { expect, test } from "bun:test";
import { publish, replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { binding, cancelWithCleanup, run, terminal } from "./_claim-fixture.ts";
import { beginCleanup, finishCleanup, handleDrainFinalizer } from "./finalizer.policy.ts";
import { drainFinalizerStack, isFinalizerSuccessOutcome } from "./finalizer-drain.service.ts";
import { replay } from "./reactions.policy.ts";
import type { Binding, Cut, Receipt, Request } from "./reactions.types.ts";
import { terminalChecker } from "./terminal-endpoint.adapter.ts";

// An endpoint can exit cleanly while reporting that its workspace is still occupied.
function releaseWorkspace(path: string): string {
  const release = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { rmdirSync } from "node:fs";
    try {
      rmdirSync(await Bun.stdin.text());
      process.stdout.write("Vacant");
    } catch (error) {
      if (error.code !== "ENOTEMPTY") throw error;
      process.stdout.write("still.dirty.ok");
    }`,
    ],
    { stdin: new TextEncoder().encode(path) },
  );
  if (release.exitCode !== 0) {
    throw new Error(release.stderr.toString());
  }
  return release.stdout.toString();
}

test("a declared success is exact even when a negative outcome sounds successful", () => {
  using empty = replayDirectory();
  using occupied = replayDirectory();
  publish(`${occupied.path}/lease`, "busy");
  const released = releaseWorkspace(empty.path);
  const blocked = releaseWorkspace(occupied.path);
  expect(released).toBe("Vacant");
  expect(blocked).toBe("still.dirty.ok");
  expect(isFinalizerSuccessOutcome(released, "Vacant")).toBe(true);
  expect(isFinalizerSuccessOutcome(blocked, "Vacant")).toBe(false);
  expect(isFinalizerSuccessOutcome("check.passed", "Vacant")).toBe(false);
  expect(isFinalizerSuccessOutcome("cleanup.done")).toBe(true);
});

const requested: Cut = {
  phase: "closed",
  disposition: "graduated",
  event: "verified",
  cause: 1,
  deadline: 1,
  remaining: 0,
  state: {},
  finalizers: [
    { id: "workspace", action: "release", seq: 1, epoch: 1, status: "armed" },
    { id: "client", action: "close", seq: 2, epoch: 1, status: "armed" },
  ],
};

test("graduation waits for the whole LIFO stack and retirement, not the last application result", () => {
  const pending = beginCleanup(requested);
  expect(pending.disposition).toBe("settling");
  expect(() => handleDrainFinalizer(pending, "workspace")).toThrow("LIFO");
  const partial = handleDrainFinalizer(pending, "client");
  expect(() => finishCleanup(partial, "proven")).toThrow("Missing finalizer evidence");
  using workspace = replayDirectory();
  const outcome = releaseWorkspace(workspace.path);
  if (!isFinalizerSuccessOutcome(outcome, "Vacant")) {
    throw new Error(outcome);
  }
  const drained = handleDrainFinalizer(partial, "workspace");
  expect(drained.disposition).toBe("settling");
  expect(finishCleanup(drained, "proven").disposition).toBe("graduated");
});

test("a failed cleanup retains the missing operation and fences a late drain", () => {
  const partial = handleDrainFinalizer(beginCleanup(requested), "client");
  using workspace = replayDirectory();
  publish(`${workspace.path}/lease`, "busy");
  const outcome = releaseWorkspace(workspace.path);
  if (isFinalizerSuccessOutcome(outcome, "Vacant")) {
    throw new Error("Occupied workspace was released");
  }
  const failed = finishCleanup(partial, "failed");
  expect(failed.disposition).toBe("failure");
  expect(failed.finalizers?.[0]).toMatchObject({ id: "workspace", status: "draining" });
  expect(() => handleDrainFinalizer(failed, "workspace")).toThrow();
  expect(() => finishCleanup(failed, "proven")).toThrow();
});

async function drainExpired(journal: ReturnType<typeof reactions>, cwd: string): Promise<void> {
  const checker = terminalChecker(
    cwd,
    { run, capId: "term", key: binding.launch, endpoint: terminal(cwd), deadline: 0 },
    {
      live: { kind: "terminal", binding, cwd, seat: "term", episode: "seat_1" },
      signal: new AbortController().signal,
    },
  );
  await drainFinalizerStack({ journal, run, checker, bindingFor: (): Binding => binding });
}

function claimed(cut: Cut): { id: string; request: Request } {
  const entry = cut.finalizers?.[0];
  if (!entry?.request) {
    throw new Error("Missing terminal cleanup claim");
  }
  return { id: entry.id, request: entry.request };
}

test("a terminal close is claimed before send and only reconciled after restart", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  {
    using store = new WorkflowStore(path);
    const journal = reactions(store);
    cancelWithCleanup(journal, dir.path);
    await expect(drainExpired(journal, dir.path)).rejects.toThrow("deadline elapsed");
  }
  using store = new WorkflowStore(path);
  const journal = reactions(store);
  const { revision, cut } = journal.read(run);
  const { id, request } = claimed(cut);
  expect(request).toMatchObject({ run, action: "term.close", binding, payload: '{"subject":"record"}' });
  expect(() =>
    journal.commit(run, revision, { at: Date.now(), input: { kind: "claimFinalizer", id, binding } }),
  ).toThrow("already claimed");
  // A second send would hit the expired deadline. Lookup of a mutation has no proof.
  await expect(drainExpired(journal, dir.path)).rejects.toThrow("outcome: none");
  expect(journal.read(run)).toEqual({ revision, cut });
  expect(replay(journal.history(run))).toEqual(cut);
});

test("a finalizer launch is pinned with the claim and cannot move on restart", () => {
  using dir = replayDirectory();
  const path = `${dir.path}/cleanup.sqlite`;
  const serviceLaunch = { ...binding, launch: "provider" };
  {
    using store = new WorkflowStore(path);
    const journal = reactions(store);
    const rows = new Endpoints(store);
    cancelWithCleanup(journal, dir.path);
    const { revision, cut } = journal.read(run);
    const top = cut.finalizers?.[0];
    if (!top) {
      throw new Error("Missing cleanup");
    }
    const input = { kind: "claimFinalizer", id: top.id, binding } as const;
    journal.commit(run, revision, { at: Date.now(), input, serviceLaunch });
    const { request } = claimed(journal.read(run).cut);
    expect(rows.serviceLaunch(run, request.operation)).toBe(JSON.stringify(serviceLaunch));
  }
  using store = new WorkflowStore(path);
  const journal = reactions(store);
  const { revision, cut } = journal.read(run);
  const { id, request } = claimed(cut);
  const input = { kind: "claimFinalizer", id, binding } as const;
  expect(() => journal.commit(run, revision, { at: Date.now(), input, serviceLaunch: binding })).toThrow(
    "already claimed",
  );
  expect(new Endpoints(store).serviceLaunch(run, request.operation)).toBe(JSON.stringify(serviceLaunch));
});

test("only a matching application can settle a claimed cleanup and survive replay", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  cancelWithCleanup(journal, dir.path);
  await expect(drainExpired(journal, dir.path)).rejects.toThrow("deadline elapsed");
  const { revision, cut } = journal.read(run);
  const { id, request } = claimed(cut);
  const receipt = { request, application: "closed-episode", outcome: "terminal.ok" };
  const conflict = { ...receipt, request: { ...request, payload: "other" } };
  expect(() =>
    journal.commit(run, revision, {
      at: Date.now(),
      input: { kind: "drainFinalizer", id, receipt: conflict },
    }),
  ).toThrow("conflicting finalizer");
  expect(() =>
    journal.commit(run, revision, { at: Date.now(), input: { kind: "drainFinalizer", id } }),
  ).toThrow("Missing");
  const input = { kind: "drainFinalizer", id, receipt } as const;
  const history = journal.history(run);
  journal.commit(run, revision, { at: Date.now(), input });
  const forged = { seq: revision + 1, at: Date.now(), input: { ...input, receipt: conflict }, cut };
  expect(() => replay({ ...history, entries: [...history.entries, forged] })).toThrow(
    "conflicting finalizer",
  );
  expect(() => journal.commit(run, revision + 1, { at: Date.now(), input })).toThrow("LIFO");
  journal.commit(run, revision + 1, { at: Date.now(), input: { kind: "settleCleanup", result: "proven" } });
  await drainExpired(journal, dir.path);
  expect(replay(journal.history(run))).toMatchObject({
    cleanup: "proven",
    disposition: "invalidated",
    finalizers: [{ status: "drained", request, receipt }],
  });
});

test("a negative application stays inspectable and cannot turn into a second close", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  cancelWithCleanup(journal, dir.path);
  await expect(drainExpired(journal, dir.path)).rejects.toThrow("deadline elapsed");
  const { revision, cut } = journal.read(run);
  const { id, request } = claimed(cut);
  const receipt = { request, application: "denied", outcome: "terminal.failed" };
  journal.commit(run, revision, { at: Date.now(), input: { kind: "drainFinalizer", id, receipt } });
  await expect(drainExpired(journal, dir.path)).rejects.toThrow("terminal.failed");
  expect(() =>
    journal.commit(run, revision + 1, { at: Date.now(), input: { kind: "settleCleanup", result: "proven" } }),
  ).toThrow("Missing finalizer evidence");
  expect(replay(journal.history(run))).toMatchObject({
    cleanup: "pending",
    finalizers: [{ status: "draining", request, receipt }],
  });
});

test("a preflight refusal leaves no send claim; invalidation in flight preserves the later cleanup receipt", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/preflight.sqlite`;
  {
    using store = new WorkflowStore(path);
    const journal = reactions(store);
    cancelWithCleanup(journal, dir.path);
    const checker = terminalChecker(
      dir.path,
      { run, capId: "term", key: binding.launch, endpoint: terminal(dir.path), deadline: 0 },
      {
        live: { kind: "terminal", binding, cwd: dir.path, seat: "term", episode: "seat_1" },
        signal: new AbortController().signal,
      },
    );
    await expect(
      drainFinalizerStack({
        journal,
        run,
        bindingFor: () => binding,
        checker: { ...checker, beforeClaim: () => Promise.reject(new Error("Lease unavailable")) },
      }),
    ).rejects.toThrow("Lease unavailable");
    expect(journal.read(run).cut.finalizers?.[0]?.request).toBeUndefined();
  }
  using store = new WorkflowStore(path);
  const journal = reactions(store);
  using other = new WorkflowStore(path);
  const receiver = reactions(other);
  const workspace = `${dir.path}/occupied`;
  await Bun.write(`${workspace}/marker`, "pending", { createPath: true });
  const cleanup = async (request: Request): Promise<Receipt> => {
    receiver.capture(run, { input: { kind: "invalidate", reason: "withdrawn", version: 1 }, at: Date.now() });
    await Bun.file(`${workspace}/marker`).delete();
    return { request, application: releaseWorkspace(workspace), outcome: "terminal.ok" };
  };
  await drainFinalizerStack({
    run,
    journal,
    bindingFor: () => binding,
    checker: { current: () => binding, send: cleanup, lookup: () => Promise.resolve(undefined) },
  });
  const { revision } = journal.read(run);
  journal.commit(run, revision, { input: { kind: "settleCleanup", result: "proven" }, at: Date.now() });
  expect(replay(journal.history(run))).toMatchObject({
    disposition: "invalidated",
    invalidated: "withdrawn",
    cleanup: "proven",
    finalizers: [{ status: "drained", receipt: { application: "Vacant" } }],
  });
});
