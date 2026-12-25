import { expect, setSystemTime, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import type { WorkflowNode, WorkflowPlan } from "@seatd/workflow/plan";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { respond } from "../control/commands.service.ts";
import { HOST_TOKEN, standIn } from "./_daemon-stand-in.ts";
import { planOf, WAIT } from "./_fixtures.ts";
import { advance } from "./advance.machine.ts";
import { Coordinator } from "./coordinator.service.ts";
import { newRun } from "./graph.machine.ts";
import type { Graph } from "./graph.types.ts";

/* When a coordinator that was started looks at its runs: on a command, at a deadline, and once a minute in between. */

const SECOND = 1000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const HOURS_ASLEEP = 3;
const SOON = 300;
const LOOK_MS = 20;
const CAPABILITIES: readonly string[] = [...new Set(Object.values(MANAGED_CAPABILITY))];

function asking(deadlineMs: number): WorkflowPlan {
  return planOf({
    work: {
      ...WAIT,
      kind: "human",
      role: "reviewer",
      deadlineMs,
      protects: [],
      edges: [{ outcome: "accepted", target: "done" }],
    },
  });
}

function doing(code: string): WorkflowPlan {
  const work: WorkflowNode = {
    ...WAIT,
    kind: "activity",
    effect: "reconcile",
    deadlineMs: HOUR,
    outcomes: ["accepted"],
    artifact: { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") },
    edges: [{ outcome: "accepted", target: "done" }],
  };
  return planOf({ work });
}

function waiting(store: WorkflowStore, deadlineMs: number): void {
  const at = Date.now();
  const run = newRun(asking(deadlineMs), { id: "waiting", at });
  advance(run, at);
  store.create(run);
}

async function until(store: WorkflowStore, id: string, isSo: (run: Graph) => boolean): Promise<Graph> {
  const run = store.read(id);
  if (isSo(run)) {
    return run;
  }
  await Bun.sleep(LOOK_MS);
  return await until(store, id, isSo);
}

/** A coordinator that looks by itself, and fails the test if a look fails. */
function started(store: WorkflowStore, root: string): Coordinator {
  const coordinator = new Coordinator(store, root);
  coordinator.start((error) => {
    throw error;
  });
  return coordinator;
}

test("a coordinator whose runs only wait for people looks again at the next deadline, or in a minute", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const coordinator = new Coordinator(store, dir.path);
  expect(coordinator.tick()).toBe(MINUTE);
  waiting(store, MINUTE / 2);
  const wait = coordinator.tick();
  expect(wait).toBeGreaterThan(MINUTE / 2 - SECOND);
  expect(wait).toBeLessThanOrEqual(MINUTE / 2);
  await coordinator.stop();
});

test("a deadline that passed while the host slept is acted on within a minute of its waking", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  waiting(store, HOUR);
  const coordinator = new Coordinator(store, dir.path);
  // Its timer stands still with the host, so what is left of this wait is still to come afterwards.
  expect(coordinator.tick()).toBeLessThanOrEqual(MINUTE);
  try {
    setSystemTime(new Date(Date.now() + HOURS_ASLEEP * HOUR));
    coordinator.tick();
  } finally {
    setSystemTime();
  }
  expect(store.read("waiting").cases).toMatchObject([{ isExpired: true }]);
  await coordinator.stop();
});

test("a deadline that passes while nothing happens is acted on", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  waiting(store, SOON);
  const coordinator = started(store, dir.path);
  const run = await until(store, "waiting", ({ cases }) => cases[0]?.isExpired === true);
  expect(run.status).toBe("running");
  await coordinator.stop();
});

test("a result that cannot be stored stops the coordinator in order, and ends the programs of its other runs", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const go = `${dir.path}/go`;
  const begin = (id: string, code: string): void => {
    const at = Date.now();
    const run = newRun(doing(code), { id, at });
    advance(run, at);
    store.create(run);
  };
  begin(
    "full",
    `while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(${LOOK_MS});
     await Bun.stdout.write(JSON.stringify({ outcome: "accepted", output: {} }));`,
  );
  begin("other", "await Bun.sleep(3_600_000);");
  const coordinator = new Coordinator(store, dir.path);
  const told = Promise.withResolvers<unknown>();
  coordinator.start(told.resolve);
  await until(store, "full", ({ effects }) => effects[0]?.state === "fenced");
  await until(store, "other", ({ effects }) => effects[0]?.state === "fenced");
  store.db.run(
    `CREATE TRIGGER full BEFORE UPDATE ON runs WHEN NEW.id='full'
     BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`,
  );
  await Bun.write(go, "");
  expect(await told.promise).toMatchObject({ message: "database or disk is full" });
  await coordinator.stop();
  expect(coordinator.tasks.size).toBe(0);
  expect(store.read("other").effects).toMatchObject([
    { state: "uncertain", reason: "workflow host interrupted" },
  ]);
});

test("a command wakes an idle coordinator: a run starts, and a cancelled one's program is ended", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, CAPABILITIES, () => undefined);
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  waiting(store, HOUR);
  const coordinator = started(store, dir.path);
  // Long enough for the first look, after which only the command gives it a reason for another.
  await Bun.sleep(SOON);
  const command = (request: JsonObject): Promise<unknown> =>
    respond(coordinator, { token: HOST_TOKEN, ...request }, () => new AbortController().signal);

  const answers = 'await Bun.stdout.write(JSON.stringify({ outcome: "accepted", output: {} }));';
  const plan: JsonObject = JSON.parse(JSON.stringify(doing(answers)));
  await command({ action: "run", id: "quick", plan });
  await until(store, "quick", ({ status }) => status === "end");

  const hangs: JsonObject = JSON.parse(JSON.stringify(doing("await Bun.sleep(3_600_000);")));
  await command({ action: "run", id: "slow", plan: hangs });
  await until(store, "slow", ({ effects }) => effects[0]?.state === "fenced");
  await Bun.sleep(SOON);
  expect(coordinator.tasks.size).toBe(1);
  await command({ action: "cancel", id: "slow" });
  await Promise.all(coordinator.tasks);
  expect(store.read("slow").status).toBe("cancelled");
  await coordinator.stop();
});
