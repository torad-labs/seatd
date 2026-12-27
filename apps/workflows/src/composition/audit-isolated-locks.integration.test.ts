import { expect, test } from "bun:test";
import { connectWorkflows } from "@seatd/client/workflow-client";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { cap, type EndpointCapability } from "@seatd/workflow/capabilities";
import { type CheckObjective, on, program, spec } from "@seatd/workflow/program";
import { compileProgram, type ReactionPlan } from "@seatd/workflow/reactions";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { fenceDrainedInPlace } from "../adapters/sqlite/drain.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import {
  canonicalEnvironmentId,
  canonicalWorkspace,
  resolveCapWorkspace,
} from "../run/workspace-target.service.ts";
import { programHost } from "./_interruptible-host.ts";
import { driveSingle, settleSingle } from "./endpoint-single.ts";

const TIMEOUT_MS = 60_000;
const CHECKER_DEADLINE_MS = 5000;
const CLEANUP_MS = 1000;

function makeWorldCap(cwd: string, workspace: "shared" | "isolated"): EndpointCapability {
  return cap.endpoint("world", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: { id: "world", cwd, workspace, argv: ["/bin/true"], adapter: "a" },
      catalog: { adapter: "a", revision: "1" },
      actions: ["step"],
      cleanupMs: CLEANUP_MS,
    },
  });
}

function buildSingleSharedPlan(sharedCap: EndpointCapability): ReactionPlan {
  const objective: CheckObjective = {
    action: "step",
    timeoutMs: TIMEOUT_MS,
    endpoint: sharedCap.endpoint,
    contract: spec({
      scope: "single-shared",
      limit: 2,
      proof: "step.ok",
      effects: { step: { input: {}, outcomes: { "step.ok": {} } } },
    }),
  };
  const source = program({
    name: "single-shared",
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request }) => request("step", {})),
      on({ id: "s1", when: "step.ok" }, ({ stop }) => stop("success")),
    ],
  });
  return compileProgram(source, objective);
}

function buildUnboundServiceWithSibling(cwd: string): {
  readonly plan: ReactionPlan;
  readonly objective: CheckObjective;
} {
  const unboundService = cap.service("trainer", {
    mode: "shared-service",
    revision: "v1",
    capacity: 1,
    queue: 0,
    actions: ["learn"],
  });
  const siblingTool = makeWorldCap(cwd, "shared");
  const objective: CheckObjective = {
    action: "world.step",
    timeoutMs: TIMEOUT_MS,
    caps: [siblingTool, unboundService],
    contract: spec({
      scope: "unbound-svc",
      limit: 4,
      proof: "trainer.ok",
      effects: {
        "world.step": { input: {}, outcomes: { "world.done": {} } },
        "trainer.learn": { input: {}, outcomes: { "trainer.ok": {} } },
      },
    }),
  };
  const source = program({
    name: "unbound-svc",
    caps: [siblingTool, unboundService],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request }) => request("world.step", {})),
      on({ id: "s1", when: "world.done" }, ({ request }) => request("trainer.learn", {})),
      on({ id: "s2", when: "trainer.ok" }, ({ stop }) => stop("success")),
    ],
  });
  return { plan: compileProgram(source, objective), objective };
}

test("workspace: isolated allocates disjoint per-run locks for concurrent slots", () => {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  using dir = replayDirectory();
  const isolatedCap = makeWorldCap(dir.path, "isolated");

  const slot0 = resolveCapWorkspace(isolatedCap, "batch:gym:slot-0");
  const slot1 = resolveCapWorkspace(isolatedCap, "batch:gym:slot-1");
  expect(slot0.isIsolated).toBe(true);
  expect(slot1.isIsolated).toBe(true);
  expect(slot0.workspacePath).not.toBe(slot1.workspacePath);
  expect(slot0.environmentId).not.toBe(slot1.environmentId);

  rows.acquireWorkspaceLock(slot0.environmentId, slot0.workspacePath, "batch:gym:slot-0", "world");
  rows.acquireWorkspaceLock(slot1.environmentId, slot1.workspacePath, "batch:gym:slot-1", "world");
  rows.releaseWorkspaceLock(slot0.environmentId, "batch:gym:slot-0", true);
  rows.releaseWorkspaceLock(slot1.environmentId, "batch:gym:slot-1", true);
});

test("workspace: shared blocks concurrent driveSingle runs and quarantines on dirty settleSingle", async () => {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = reactions(store);
  using dir = replayDirectory();

  const sharedCap = makeWorldCap(dir.path, "shared");
  const sharedTarget = resolveCapWorkspace(sharedCap, "run-a");
  expect(sharedTarget.isIsolated).toBe(false);
  expect(sharedTarget.environmentId).toBe(canonicalEnvironmentId(dir.path));
  rows.acquireWorkspaceLock(sharedTarget.environmentId, sharedTarget.workspacePath, "run-a", "world");

  const singleRow = {
    run: "run-b",
    key: "key-b",
    subject: "s",
    started: Date.now(),
    plan: buildSingleSharedPlan(sharedCap),
  };
  const ctx = { root: dir.path, rows, journal, host: { changed: () => undefined } };
  await expect(
    driveSingle(
      ctx,
      {
        run: "run-b",
        key: "key-b",
        endpoint: sharedCap.endpoint,
        deadline: Date.now() + CHECKER_DEADLINE_MS,
      },
      { row: singleRow, signal: new AbortController().signal },
    ),
  ).rejects.toThrow("already locked by run run-a");

  rows.releaseWorkspaceLock(sharedTarget.environmentId, "run-a", true);
  rows.acquireWorkspaceLock(sharedTarget.environmentId, sharedTarget.workspacePath, "run-b", "world");
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  await settleSingle(ctx, singleRow, {
    deadline: Date.now() + CHECKER_DEADLINE_MS,
    signal: new AbortController().signal,
    isClean: false,
  });
  expect(() =>
    rows.acquireWorkspaceLock(sharedTarget.environmentId, sharedTarget.workspacePath, "run-c", "world"),
  ).toThrow("quarantined");
  expect(rows.resetWorkspaceLock(sharedTarget.environmentId)).toBe(true);
});

test("programHost rejects unbound cap.service at live admission before opening sibling capabilities", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  fenceDrainedInPlace(store);

  const { plan, objective } = buildUnboundServiceWithSibling(dir.path);
  using _host = programHost(store, dir.path, {
    failed(error: unknown): never {
      throw error;
    },
  });
  const wf = connectWorkflows(
    `${dir.path}/workflows.sock`,
    { token: HOST_TOKEN },
    { transport: "dedicated" },
  );
  await expect(
    wf.run({
      id: "unbound-run",
      plan: JSON.parse(JSON.stringify(plan)),
      objective: JSON.parse(JSON.stringify(objective)),
      subject: "s1",
    }),
  ).rejects.toThrow("requires a bound endpoint before live admission");

  const rows = new Endpoints(store);
  const ws = canonicalWorkspace(dir.path);
  rows.acquireWorkspaceLock(ws.environmentId, ws.workspacePath, "other-run", "world");
  rows.releaseWorkspaceLock(ws.environmentId, "other-run", true);
});
