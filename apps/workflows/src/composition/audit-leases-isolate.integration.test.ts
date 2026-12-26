import { expect, test } from "bun:test";
import { cap } from "@seatd/workflow/capabilities";
import { type CheckObjective, on, program, spec } from "@seatd/workflow/program";
import { compileProgram } from "@seatd/workflow/reactions";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { fenceDrainedInPlace, fenced } from "../adapters/sqlite/drain.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import { isFinalizerSuccessOutcome } from "../run/finalizer-drain.service.ts";
import { isolateChecker, revokeIsolateScope } from "../run/isolate-endpoint.adapter.ts";
import { canonicalEnvironmentId, canonicalWorkspace } from "../run/workspace-target.service.ts";

const TIMEOUT_MS = 60_000;
const CHECKER_DEADLINE_MS = 5000;
const CLEANUP_MS = 1000;
const EXPECTED_EPOCH_AFTER_TWO_SCOPES = 4;

function buildStreamPlan(): {
  readonly plan: ReturnType<typeof compileProgram>;
  readonly objective: CheckObjective;
} {
  const stream = cap.stream("events", { source: "daemon-events", events: ["exited"] });
  const tool = cap.endpoint("chk", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: { id: "c", cwd: "/tmp", workspace: "shared", argv: ["c"], adapter: "a" },
      catalog: { adapter: "a", revision: "1" },
      actions: ["check"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const objective: CheckObjective = {
    action: "chk.check",
    timeoutMs: TIMEOUT_MS,
    requires: [{ id: "ev1", producer: "events", generation: 1, after: [] }],
    caps: [stream, tool],
    contract: spec({
      scope: "b3",
      limit: 2,
      proof: "chk.ok",
      effects: { "chk.check": { input: {}, outcomes: { "chk.ok": {} } } },
    }),
  };
  const source = program({
    name: "b3-stream",
    caps: [stream, tool],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request }) => request("chk.check", {})),
      on({ id: "s1", when: "chk.ok" }, ({ stop }) => stop("success")),
    ],
  });
  return { plan: compileProgram(source, objective), objective };
}

test("commitStreamBatch atomically commits daemon-stream observations and cursor", () => {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = reactions(store);
  const { plan, objective } = buildStreamPlan();
  journal.admit(
    {
      run: "stream-run",
      binding: {
        launch: "l1",
        realm: { run: "stream-run", id: "events", revision: 1 },
        child: "events",
        generation: 1,
      },
      principal: "host",
      launchKey: "l1",
      plan,
      objective,
      input: "subj",
      version: 1,
    },
    Date.now(),
  );
  rows.commitStreamBatch("stream-run", {
    observations: [
      {
        kind: "event",
        capId: "events",
        source: "daemon-events",
        cursor: 1,
        eventKind: "exited",
        payload: { seat: "s1" },
      },
    ],
    cursorUpdate: { run: "stream-run", capId: "events", source: "daemon-events", watch: "all", cursor: 1 },
    journal,
    subject: "subj",
    at: Date.now(),
  });
  expect(rows.readStreamCursor("stream-run", "events")?.cursor).toBe(1);
  expect(journal.read("stream-run").cut.frontier?.mailbox).toHaveLength(1);
});

test("compiler rejects undeclared onExit cleanup action", () => {
  const tool = cap.endpoint("tool", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: { id: "t", cwd: "/tmp", workspace: "shared", argv: ["t"], adapter: "a" },
      catalog: { adapter: "a", revision: "1" },
      actions: ["run"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const badObjective: CheckObjective = {
    action: "tool.run",
    timeoutMs: TIMEOUT_MS,
    caps: [tool],
    contract: spec({
      scope: "b7",
      limit: 2,
      proof: "tool.done",
      effects: { "tool.run": { input: {}, outcomes: { "tool.done": {} } } },
    }),
  };
  const badSource = program({
    name: "b7-bad-cleanup",
    caps: [tool],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request, onExit }) =>
        request("tool.run", {}, { onExit: [onExit("tool.doesNotExist", { cap: "tool" })] }),
      ),
      on({ id: "s1", when: "tool.done" }, ({ stop }) => stop("success")),
    ],
  });
  expect(() => compileProgram(badSource, badObjective)).toThrow("Reserved or missing capability action");
});

test("drained store fences in place, canonicalEnvironmentId resolves symlinks, and revokeIsolateScope fences by epoch", () => {
  using store = new WorkflowStore(":memory:");
  expect(fenced(store.db)).toBe(false);
  fenceDrainedInPlace(store);
  expect(fenced(store.db)).toBe(true);

  using dir = replayDirectory();
  const link = `${dir.path}-link`;
  try {
    Bun.spawnSync(["ln", "-s", dir.path, link]);
    expect(canonicalEnvironmentId(dir.path)).toBe(canonicalEnvironmentId(link));
  } finally {
    Bun.spawnSync(["rm", "-rf", link]);
  }

  const rows = new Endpoints(store);
  const isoEndpoint = {
    template: {
      id: "builder",
      cwd: "/tmp",
      workspace: "isolated" as const,
      argv: ["/bin/true"],
      adapter: "isolate",
    },
    catalog: { adapter: "isolate", revision: "1" },
    actions: ["build"],
    cleanupMs: CLEANUP_MS,
    confinement: { provider: "isolate" as const, profile: "test", hasBrokerFd: true },
  };
  const scopeKey = `b11-scope-${crypto.randomUUID()}`;
  const mkChecker = (epoch: number): ReturnType<typeof isolateChecker> =>
    isolateChecker({
      root: "/tmp",
      broker: rows.broker,
      endpoint: isoEndpoint,
      live: {
        kind: "isolate",
        launchKey: scopeKey,
        profile: "test",
        epoch,
        binding: {
          launch: scopeKey,
          realm: { run: "r", id: "b", revision: 1 },
          child: "b",
          generation: epoch,
        },
      },
      deadline: Date.now() + CHECKER_DEADLINE_MS,
      signal: new AbortController().signal,
    });
  const epoch1 = mkChecker(1);
  const epoch2 = mkChecker(2);
  revokeIsolateScope(scopeKey, rows.broker, 1);
  expect(epoch1.current()).toBeUndefined();
  expect(epoch2.current()).toBeDefined();
});

test("workspace_locks enforces path overlap, quarantines dirty runs, and resets via resetWorkspaceLock", () => {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  using dir = replayDirectory();
  const subDir = `${dir.path}/nested`;
  Bun.spawnSync(["mkdir", "-p", subDir]);
  const parent = canonicalWorkspace(dir.path);
  const nested = canonicalWorkspace(subDir);

  rows.acquireWorkspaceLock(parent.environmentId, parent.workspacePath, "run-1", "world");
  expect(() =>
    rows.acquireWorkspaceLock(parent.environmentId, parent.workspacePath, "run-2", "term"),
  ).toThrow("already locked by run run-1");
  expect(() =>
    rows.acquireWorkspaceLock(nested.environmentId, nested.workspacePath, "run-2", "term"),
  ).toThrow("already locked by run run-1");
  expect(() => rows.resetWorkspaceLock(parent.environmentId)).toThrow("currently locked");

  rows.releaseWorkspaceLock(parent.environmentId, "run-1", false);
  expect(() =>
    rows.acquireWorkspaceLock(parent.environmentId, parent.workspacePath, "run-2", "world"),
  ).toThrow("resetWorkspace");
  expect(rows.resetWorkspaceLock(parent.environmentId)).toBe(true);
  rows.acquireWorkspaceLock(parent.environmentId, parent.workspacePath, "run-2", "world");
  rows.releaseWorkspaceLock(parent.environmentId, "run-2", true);
});

test("isFinalizerSuccessOutcome rejects turn.failed and custom failure outcomes", () => {
  expect(isFinalizerSuccessOutcome("check.passed")).toBe(true);
  expect(isFinalizerSuccessOutcome("terminal.exited")).toBe(true);
  expect(isFinalizerSuccessOutcome("turn.completed")).toBe(true);
  expect(isFinalizerSuccessOutcome("cleanup.ok")).toBe(true);
  expect(isFinalizerSuccessOutcome("turn.failed")).toBe(false);
  expect(isFinalizerSuccessOutcome("terminal.failed")).toBe(false);
  expect(isFinalizerSuccessOutcome("cleanup.failed")).toBe(false);
  expect(isFinalizerSuccessOutcome("world.broken")).toBe(false);
});

test("fenceSupersededEpoch advances across two keyed scopes and preserves stable binding generation", () => {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const isoEndpoint = {
    template: {
      id: "builder",
      cwd: "/tmp",
      workspace: "isolated" as const,
      argv: ["/bin/true"],
      adapter: "isolate",
    },
    catalog: { adapter: "isolate", revision: "1" },
    actions: ["build"],
    cleanupMs: CLEANUP_MS,
    confinement: { provider: "isolate" as const, profile: "test", hasBrokerFd: true },
  };
  const { plan } = buildStreamPlan();
  const baseBinding = {
    launch: "k1",
    realm: { run: "r1", id: "builder", revision: 1 },
    child: "builder",
    generation: 1,
  };
  const builderCap = cap.endpoint("builder", { kind: "pipe-tool", mode: "exclusive", endpoint: isoEndpoint });
  const row = {
    run: "r1",
    key: "k1",
    plan: { ...plan, endpoint: isoEndpoint, caps: [builderCap] },
    subject: "s",
    started: 1,
    activeEpoch: 3,
    capLives: {
      builder: { kind: "isolate" as const, launchKey: "k1", profile: "test", epoch: 3, binding: baseBinding },
    },
  };
  const cut = {
    phase: "waiting" as const,
    event: "program.started",
    state: {},
    values: {},
    cause: 1,
    remaining: 1,
    deadline: Date.now() + TIMEOUT_MS,
    keyedScopes: {
      scopeA: { key: "a3", epoch: 3, supersededKeys: [] },
      scopeB: { key: "b2", epoch: 2, supersededKeys: [] },
    },
  };
  const fencedResult = fenceSupersededEpoch(rows.broker, row, cut);
  expect(fencedResult.epoch).toBe(EXPECTED_EPOCH_AFTER_TWO_SCOPES);
  expect(fencedResult.capLives?.builder).toMatchObject({
    kind: "isolate",
    epoch: EXPECTED_EPOCH_AFTER_TWO_SCOPES,
    binding: { generation: 1 },
  });
});
