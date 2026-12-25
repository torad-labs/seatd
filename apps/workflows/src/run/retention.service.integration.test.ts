import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { mountOf, replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { respond } from "../control/commands.service.ts";
import { HOST_TOKEN, standIn } from "./_daemon-stand-in.ts";
import { planOf, running, WAIT, worker } from "./_fixtures.ts";
import { advance, fence, settle } from "./advance.machine.ts";
import { Coordinator } from "./coordinator.service.ts";
import { newRun, stopRun } from "./graph.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { migrate } from "./migration.policy.ts";

/* Which finished runs go, and with them the folders of their sessions. */

const RUN = "finished";
const FOLDER = "seatd-0f8fad5b-d9cb-469f-a165-70867728950e";
const CAPABILITIES: readonly string[] = [...new Set(Object.values(MANAGED_CAPABILITY))];
const DEADLINE_MS = 1000;

function only(run: Graph): Effect {
  const [effect] = run.effects;
  if (effect === undefined) {
    throw new Error("the run has no step under way");
  }
  return effect;
}

/** A run whose one session worked in `folder` and has been cleaned up after. */
function finished(folder: string, id = RUN, plan?: WorkflowPlan): Graph {
  const run = running(id, plan);
  const effect = fence(run, only(run).id);
  effect.workspace = folder;
  settle(run, effect, {
    at: 1,
    evidence: "reply",
    result: { outcome: "accepted", output: { value: "ok" } },
  });
  effect.cleanup = "settled";
  return run;
}

/** What a coordinator that starts long after the runs in its store finished leaves there. */
async function lookLater(store: WorkflowStore, root: string): Promise<string[]> {
  store.db.run("UPDATE endings SET at=0");
  const coordinator = new Coordinator(store, root);
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  await coordinator.stop();
  return store.list().map(({ id }) => id);
}

function isFolder(path: string): boolean {
  return Bun.spawnSync(["test", "-d", path]).exitCode === 0;
}

function count(store: WorkflowStore, table: string): number {
  return store.db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? 0;
}

test("a run that finished long ago goes with its empty folder, its events and its plan, and its ID stays taken", async () => {
  using dir = replayDirectory();
  const folder = `${dir.path}/${FOLDER}`;
  await Bun.$`mkdir ${folder}`.quiet();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const run = finished(folder);
  store.create(run);
  store.project(run.id, only(run).id, { fact: "heard" }, 1);
  const other = running("active", { ...planOf({ work: worker("done") }), name: "other" });
  other.effects.length = 0;
  store.create(other);

  expect(await lookLater(store, dir.path)).toEqual(["active"]);
  expect(isFolder(folder)).toBe(false);
  expect(count(store, "pipe_events")).toBe(0);
  expect(count(store, "plans")).toBe(1);

  // The keys of its steps were made of its ID, and a daemon or another system may still know them.
  using _daemon = standIn(dir.path, CAPABILITIES, () => undefined);
  const request = { action: "run", token: HOST_TOKEN, id: RUN, plan: JSON.parse(JSON.stringify(run.plan)) };
  const again = respond(new Coordinator(store, dir.path), request, () => new AbortController().signal);
  await expect(again).rejects.toThrow("no longer kept");
});

test("a run that finished lately is kept, also when its database is from before endings were recorded", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  {
    using store = new WorkflowStore(path);
    store.create(finished(`${dir.path}/${FOLDER}`));
    store.db.run("DROP TABLE endings");
  }
  using store = new WorkflowStore(path);
  const coordinator = new Coordinator(store, dir.path);
  coordinator.tick();
  await coordinator.stop();
  expect(store.list()).toHaveLength(1);
  expect(await lookLater(store, dir.path)).toEqual([]);
});

test("runs that are due together go one at a time, a look soon after the other", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  store.create(finished(`${dir.path}/${FOLDER}`));
  store.create(finished(`${dir.path}/none`, "second"));
  store.db.run("UPDATE endings SET at=0");
  const coordinator = new Coordinator(store, dir.path);
  expect(coordinator.tick()).toBeLessThan(DEADLINE_MS);
  expect(store.list()).toMatchObject([{ id: "second" }]);
  expect(coordinator.tick()).toBeLessThan(DEADLINE_MS);
  expect(store.list()).toBeEmpty();
  expect(coordinator.tick()).toBeGreaterThan(DEADLINE_MS);
  await coordinator.stop();
});

function observing(directory: string): WorkflowPlan {
  return planOf({
    work: {
      kind: "observe",
      source: "pipe",
      directory,
      after: 0,
      fact: "heard",
      reads: [],
      requires: [],
      result: {},
      attempts: 1,
      deadlineMs: DEADLINE_MS,
      edges: [{ outcome: "accepted", target: "done" }],
    },
  });
}

const KEPT: Readonly<Record<string, (run: Graph, store: WorkflowStore) => void>> = {
  "it still runs": (run: Graph): void => {
    run.status = "running";
  },
  "its session is still to be retired": (run: Graph): void => {
    only(run).cleanup = "required";
  },
  "nobody can say what its step did": (run: Graph): void => {
    const [step] = run.activations;
    if (step !== undefined) {
      step.phase = "cancelled";
    }
    only(run).state = "uncertain";
  },
  "another run uses its folder": (run: Graph, store: WorkflowStore): void => {
    const plan = planOf({ work: worker("done") });
    const session = { ...plan.sessions.worker, cwd: only(run).workspace, workspace: "shared" };
    const user = running("user");
    user.plan = JSON.parse(JSON.stringify({ ...plan, sessions: { ...plan.sessions, worker: session } }));
    store.create(user);
  },
  "another run reads its journal": (run: Graph, store: WorkflowStore): void => {
    const journal = "/journals/m-1";
    only(run).journal = journal;
    store.create(running("reader", observing(journal)));
  },
};

test.each(Object.keys(KEPT))("a run that finished long ago is kept with its folder when %s", async (why) => {
  using dir = replayDirectory();
  const folder = `${dir.path}/${FOLDER}`;
  await Bun.$`mkdir ${folder}`.quiet();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const run = finished(folder);
  KEPT[why]?.(run, store);
  store.create(run);
  // `create` takes a run that needs no cleaning up; an update records what it needs.
  store.update(RUN, () => undefined);
  expect(await lookLater(store, dir.path)).toContain(RUN);
  expect(isFolder(folder)).toBe(true);
});

test("a run cancelled before its session was given any input goes like any other", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const run = running(RUN);
  const effect = fence(run, only(run).id);
  effect.isLaunched = true;
  stopRun(run, { status: "cancelled" });
  effect.cleanup = "settled";
  store.create(run);
  expect(await lookLater(store, dir.path)).toEqual([]);
});

test("a folder with work in it is kept, and the run that names it, until the work is collected", async () => {
  using dir = replayDirectory();
  const folder = `${dir.path}/${FOLDER}`;
  await Bun.write(`${folder}/report.md`, "found it");
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  store.create(finished(folder));
  expect(await lookLater(store, dir.path)).toEqual([RUN]);
  expect(await Bun.file(`${folder}/report.md`).text()).toBe("found it");
  await Bun.$`mv ${folder}/report.md ${dir.path}/collected.md`.quiet();
  expect(await lookLater(store, dir.path)).toEqual([]);
  expect(isFolder(folder)).toBe(false);
});

const MIGRATIONS: Readonly<Record<string, (plan: WorkflowPlan) => Partial<WorkflowPlan>>> = {
  "gives its session another name": ({ nodes, sessions }: WorkflowPlan): Partial<WorkflowPlan> => ({
    nodes: { ...nodes, work: worker("hold", "writer") },
    sessions: Object.fromEntries(
      Object.entries(sessions).map(([name, session]) => [name.replace("worker", "writer"), session]),
    ),
  }),
  "makes its session a shared one": ({ sessions }: WorkflowPlan): Partial<WorkflowPlan> => ({
    sessions: Object.fromEntries(
      Object.entries(sessions).map(([name, session]) => [name, { ...session, workspace: "shared" as const }]),
    ),
  }),
};

test.each(Object.keys(MIGRATIONS))(
  "a run is still the record of the work in its folder after a migration that %s",
  async (how) => {
    using dir = replayDirectory();
    const folder = `${dir.path}/${FOLDER}`;
    await Bun.write(`${folder}/report.md`, "found it");
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    const edges = [{ outcome: "accepted", target: "done" }];
    const hold = { ...WAIT, kind: "human", role: "lead", protects: [], edges } as const;
    const plan = planOf({ work: worker("hold"), hold });
    store.create(finished(folder, RUN, plan));
    const next = { ...plan, ...MIGRATIONS[how]?.(plan) };
    store.update(RUN, (run) => migrate(run, next, { at: 2, digest: run.digest }));
    store.update(RUN, (run) => stopRun(run, { status: "cancelled" }));
    expect(await lookLater(store, dir.path)).toEqual([RUN]);
    await Bun.$`rm ${folder}/report.md`.quiet();
    expect(await lookLater(store, dir.path)).toEqual([]);
    expect(isFolder(folder)).toBe(false);
  },
);

test("a run whose folder is on a volume that is not mounted is kept until the volume is back", async () => {
  using dir = replayDirectory();
  // What is left of the volume is the folder it was mounted at, with nothing in it.
  const volume = `${dir.path}/volume`;
  await Bun.$`mkdir ${volume}`.quiet();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const run = finished(`${volume}/${FOLDER}`);
  only(run).mount = volume;
  store.create(run);
  expect(await lookLater(store, dir.path)).toEqual([RUN]);
  store.update(RUN, (graph) => {
    only(graph).mount = mountOf(volume);
  });
  expect(await lookLater(store, dir.path)).toEqual([]);
});

test("a step an answer settled after all does not keep its run", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const run = finished(`${dir.path}/${FOLDER}`);
  only(run).state = "uncertain";
  store.create(run);
  expect(await lookLater(store, dir.path)).toEqual([]);
});

test("the folder of a session that failed to start goes too", async () => {
  using dir = replayDirectory();
  const folder = `${dir.path}/${FOLDER}`;
  await Bun.$`mkdir ${folder}`.quiet();
  const at = Date.now();
  const work = { ...worker("done"), deadlineMs: DEADLINE_MS * DEADLINE_MS, attempts: 1 };
  const run = newRun(planOf({ work }), { id: RUN, at });
  advance(run, at);
  const failed = ({ launchKey = only(run).id }: JsonObject): JsonObject => ({
    ok: true,
    result: {
      launchKey,
      session: `${RUN}:worker`,
      seat: "seat",
      declaration: "worker",
      cwd: folder,
      directory: `${dir.path}/m-1`,
      status: "failed",
      reason: "launcher exited",
    },
  });
  using _daemon = standIn(dir.path, CAPABILITIES, { launch: failed, inspect: failed });
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  store.create(run);
  const coordinator = new Coordinator(store, dir.path);
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  expect(only(store.read(RUN))).toMatchObject({ reason: "launcher exited", cleanup: "required" });
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  await coordinator.stop();
  expect(only(store.read(RUN)).cleanup).toBe("settled");
  store.update(RUN, (graph) => stopRun(graph, { status: "cancelled" }));
  expect(await lookLater(store, dir.path)).toEqual([]);
  expect(isFolder(folder)).toBe(false);
});
