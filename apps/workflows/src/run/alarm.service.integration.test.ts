import { expect, test } from "bun:test";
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

/* When a coordinator that was started looks at its runs: on a command, at a deadline, and hardly at all in between. */

const SECOND = 1000;
const HOUR = 3_600_000;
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

test("a coordinator whose runs only wait for people asks to look again at the next deadline", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const coordinator = new Coordinator(store, dir.path);
  expect(coordinator.tick()).toBeGreaterThan(HOUR - SECOND);
  waiting(store, SECOND * SECOND);
  const wait = coordinator.tick();
  expect(wait).toBeGreaterThan(SECOND * SECOND - SECOND);
  expect(wait).toBeLessThanOrEqual(SECOND * SECOND);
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
