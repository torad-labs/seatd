import { expect, test } from "bun:test";
import { cap, SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { type Contract, on, program, reduce, scope, spec } from "@seatd/program/program";
import {
  type CheckObjective,
  compileProgram,
  compileReactions,
  type ProgramPlan,
  type Source,
} from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY, MANAGED_LAUNCH_SCOPED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { type Cut, replay } from "../run/reactions.policy.ts";
import { rules } from "./_inspection.ts";
import { isInFlightChildStillLive } from "./child-liveness.ts";
import { startProgramCoordinators } from "./program-coordinators.ts";

const PARENT_MS = 60_000;
const CHILD_MS = 10_000;
const CLEANUP_MS = 1000;
const POLL_MS = 5;
const parent = "parent";
const child = "child-loop";
const refusal = "worker would not start";
const advertised: readonly string[] = [
  ...Object.values(MANAGED_CAPABILITY),
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
];
const wake = {
  childRunId: "string",
  disposition: "string",
  batchStatus: "string",
  success: "number",
  loss: "number",
  valuesJson: "string",
  wakeKey: "string",
} as const;

const childObjective: CheckObjective = {
  action: "inspect",
  timeoutMs: CHILD_MS,
  endpoint: {
    template: { id: "worker", adapter: "test", argv: ["worker"], cwd: "/tmp", workspace: "isolated" },
    catalog: { adapter: "test", revision: "v1" },
    actions: ["inspect"],
    cleanupMs: CLEANUP_MS,
  },
};
const childPlan = compileReactions("inspection", rules, { objective: childObjective });

const sub = cap.subprogram("sub", { cwd: "/tmp" });
const work = {
  subject: expr.lit("sample"),
  proposal: expr.lit(JSON.stringify(childPlan)),
  batch: expr.lit(""),
};
const loops = scope.keyed("loops", {
  keyField: "wakeKey",
  policy: "reject-duplicate",
  events: ["loopEnded"],
});

/** A parent that closes with the action's outcome in its values, and gives the child the parent's own grant. */
function compileParent(
  source: Pick<Source, "initial" | "rules" | "reducers"> & { readonly scopes?: Source["scopes"] },
  action: string,
  contract: Omit<Contract, "scope" | "limit">,
): ProgramPlan {
  const { scopes, ...rest } = source;
  const scoped = scopes && { scopes };
  return compileProgram(program({ name: "parent", caps: [sub], ...rest, ...scoped }), {
    action,
    timeoutMs: PARENT_MS,
    caps: [sub.declaration],
    ...scoped,
    extension: {
      maxProposals: 1,
      maxChildren: 1,
      maxActions: 1,
      maxDepth: 1,
      ports: [{ id: "sub", actions: ["inspect"], reserveMs: CLEANUP_MS, child: childObjective }],
    },
    contract: spec({ scope: "parent", limit: 2, ...contract }),
  });
}

function runParent(childRunId: string): ProgramPlan {
  const payload = { ...work, subRunId: expr.lit(childRunId) };
  return compileParent(
    {
      initial: { reason: "" },
      reducers: [reduce({ id: "refused", when: "subprogramFailed" }, { reason: "reason" })],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) => request("sub.run", {}, { payload })),
        on({ id: "ran", when: "subprogramCompleted" }, ({ stop }) => stop("success")),
        on({ id: "failed", when: "subprogramFailed" }, ({ stop }) => stop("failure")),
      ],
    },
    "sub.run",
    { proof: "subprogramCompleted", effects: { "sub.run": { cap: "sub", ...SUBPROGRAM_OPERATIONS.run } } },
  );
}

function spawnParent(childRunId: string): ProgramPlan {
  const payload = {
    ...work,
    childRunId: expr.lit(childRunId),
    wakeScope: expr.lit("loops"),
    wakeKey: expr.lit(""),
    wakeEvent: expr.lit("loopEnded"),
  };
  return compileParent(
    {
      scopes: [loops],
      initial: { reason: "", woke: "" },
      reducers: [
        reduce({ id: "refused", when: "loopSpawnFailed" }, { reason: "reason" }),
        reduce({ id: "woken", when: "loopEnded" }, { woke: "childRunId" }),
      ],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) =>
          request("sub.spawnLoop", {}, { payload }),
        ),
        on({ id: "spawned", when: "loopSpawned" }, ({ awakeable, stop }) =>
          awakeable("loopEnded", { deadlineMs: PARENT_MS, onExpire: stop("failure") }),
        ),
        on({ id: "failed", when: "loopSpawnFailed" }, ({ stop }) => stop("failure")),
        on({ id: "ended", when: "loopEnded" }, ({ stop }) => stop("success")),
      ],
    },
    "sub.spawnLoop",
    {
      proof: "loopEnded",
      awakeables: { loopEnded: wake },
      effects: { "sub.spawnLoop": { cap: "sub", ...SUBPROGRAM_OPERATIONS.spawnLoop } },
    },
  );
}

function refuseLaunch({ launchKey = "", session = "", seat = "" }: JsonObject): JsonObject {
  const launch = { launchKey, session, seat, scoped: true, declaration: "worker" };
  return {
    ok: true,
    result: { ...launch, cwd: "/tmp", directory: "/tmp", status: "failed", reason: refusal },
  };
}

type Dispatch = ReturnType<typeof startProgramCoordinators>["dispatch"];
function start(store: WorkflowStore, root: string, resources: DisposableStack): Dispatch {
  return startProgramCoordinators(store, root, {
    journal: new ReactionStore(store),
    resources,
    failed: () => undefined,
  }).dispatch;
}

async function until(isDone: () => boolean): Promise<void> {
  if (!isDone()) {
    await Bun.sleep(POLL_MS);
    await until(isDone);
  }
}

/** The parent's last cut, as its stored history replays to it. */
async function finished(store: WorkflowStore): Promise<Cut> {
  const journal = new ReactionStore(store);
  await until(() => {
    const { phase, cleanup } = journal.read(parent).cut;
    return phase === "closed" && cleanup !== "pending";
  });
  return replay(journal.history(parent));
}

test("a child that faults while its parent waits for it is a subprogramFailed outcome", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, advertised, { launch: refuseLaunch });
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using resources = new DisposableStack();
  const dispatch = start(store, dir.path, resources);
  await dispatch({ action: "run", id: parent, plan: runParent(child), subject: "sample" });
  expect(await finished(store)).toMatchObject({
    disposition: "failure",
    values: { reason: expect.stringContaining(refusal) },
  });
});

for (const { verb, plan } of [
  { verb: "run", plan: runParent("a/b") },
  { verb: "spawnLoop", plan: spawnParent("a/b") },
]) {
  test(`${verb} refuses a child run ID it cannot use without ending the parent`, async () => {
    using dir = replayDirectory();
    using daemon = standIn(dir.path, advertised, { launch: refuseLaunch });
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    using resources = new DisposableStack();
    const dispatch = start(store, dir.path, resources);
    await dispatch({ action: "run", id: parent, plan, subject: "sample" });
    expect(await finished(store)).toMatchObject({
      disposition: "failure",
      values: { reason: "Invalid subprogram run ID a/b" },
    });
    expect(daemon.asked.some(({ op }) => op === "launch")).toBe(false);
  });
}

test("a spawned loop that never opens wakes its parent", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, advertised, { launch: refuseLaunch });
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using resources = new DisposableStack();
  const dispatch = start(store, dir.path, resources);
  await dispatch({ action: "run", id: parent, plan: spawnParent(child), subject: "sample" });
  expect(await finished(store)).toMatchObject({ values: { woke: child } });
});

test("a spawned loop interrupted by a restart while it opens still wakes its parent", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  {
    using daemon = standIn(dir.path, advertised, { stallOp: "launch" });
    using resources = new DisposableStack();
    const dispatch = start(store, dir.path, resources);
    await dispatch({ action: "run", id: parent, plan: spawnParent(child), subject: "sample" });
    await until(() => daemon.asked.some(({ op }) => op === "launch"));
    expect(new ReactionStore(store).read(parent).cut).toMatchObject({
      phase: "waiting",
      values: { woke: "" },
    });
  }
  using _daemon = standIn(dir.path, advertised, { launch: refuseLaunch });
  using resources = new DisposableStack();
  start(store, dir.path, resources);
  expect(await finished(store)).toMatchObject({ values: { woke: child } });
});

test("a synchronous subprogram is live while its nested run opens and loses liveness on settlement", async () => {
  using dir = replayDirectory();
  using daemon = standIn(dir.path, advertised, { stallOp: "launch" });
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using resources = new DisposableStack();
  const dispatch = start(store, dir.path, resources);
  const pending = dispatch({ action: "run", id: parent, plan: runParent(child), subject: "sample" });
  await until(() => daemon.asked.some(({ op }) => op === "launch"));
  const ctx = {
    rows: new Endpoints(store),
    journal: new ReactionStore(store),
    links: new Links(store),
    store,
    signal: new AbortController().signal,
  };
  const deadline = Date.now() + CHILD_MS;
  expect(await isInFlightChildStillLive(ctx, parent, { deadline })).toBe(true);
  await dispatch({ action: "cancel", id: parent });
  await pending;
  expect(await isInFlightChildStillLive(ctx, parent, { deadline })).toBe(false);
});
