import { expect, test } from "bun:test";
import { cap } from "@seatd/workflow/capabilities";
import { on, program, spec } from "@seatd/workflow/program";
import { compileProgram, type Endpoint } from "@seatd/workflow/reactions";
import { publish, replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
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

const run = "cleanup-restart";
const cleanupMs = 1000;
const binding: Binding = {
  launch: "worker",
  realm: { run, id: "term", revision: 1 },
  child: "terminal",
  generation: 1,
};

function terminal(cwd: string): Endpoint {
  return {
    template: { id: "term", cwd, workspace: "shared", argv: ["tool"], adapter: "terminal" },
    catalog: { adapter: "terminal", revision: "1" },
    actions: ["readScreen", "close"],
    cleanupMs,
  };
}

function cancelWithCleanup(journal: ReturnType<typeof reactions>, cwd: string): void {
  const term = cap.endpoint("term", { kind: "terminal", mode: "partitioned", endpoint: terminal(cwd) });
  const source = program({
    name: "cleanup",
    caps: [term],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "open", when: "program.started" }, ({ request, onExit }) =>
        request("term.readScreen", {}, { onExit: [onExit("term.close", { cap: "term" })] }),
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
  journal.admit(
    {
      run,
      principal: "host",
      launchKey: binding.launch,
      binding,
      input: "record",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
  journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
  journal.commit(run, 1, { at: 1, input: { kind: "invalidate", reason: "cancelled", version: 1 } });
}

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
