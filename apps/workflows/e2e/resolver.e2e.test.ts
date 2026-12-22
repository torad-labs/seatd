import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { verified } from "../src/control/commands.service.ts";
import { planOf, WAIT } from "../src/run/_fixtures.ts";
import { advance } from "../src/run/advance.machine.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";
import { newRun } from "../src/run/graph.machine.ts";
import type { Graph } from "../src/run/graph.types.ts";

const DEADLINE = 30_000;
const TICK_MS = 25;
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const CODE = 'console.error("build output already exists"); process.exitCode = 1;';
const ANSWER = JSON.stringify({
  action: "substitute",
  outcome: "accepted",
  output: JSON.stringify({ reply: "verified" }),
});

function recoveryPlan(cwd: string): WorkflowPlan {
  const plan = planOf({
    work: {
      ...WAIT,
      kind: "activity",
      effect: "reconcile",
      diagnostic: "stderr",
      deadlineMs: DEADLINE,
      artifact: { code: CODE, sha256: Bun.CryptoHasher.hash("sha256", CODE, "hex") },
      outcomes: ["accepted"],
      result: { reply: "string" },
      edges: [{ outcome: "accepted", target: "done" }],
    },
  });
  return verified({
    ...plan,
    resolver: { pool: ["peer"], attempts: 1, deadlineMs: DEADLINE },
    sessions: {
      peer: {
        adapter: "acp",
        workspace: "isolated",
        cwd,
        argv: [
          process.execPath,
          `${import.meta.dir}/_journal-peer.ts`,
          `Inspection complete.\n${ANSWER}`,
          "resolve",
        ],
        interfaces: ["conversation@1", "prompt@1"],
        actions: ["input", "permission"],
      },
    },
  });
}

async function complete(store: WorkflowStore, root: string): Promise<Graph> {
  const coordinator = new Coordinator(store, root);
  const started = Date.now();
  const done = Promise.withResolvers<Graph>();
  const drive = async (): Promise<void> => {
    coordinator.tick();
    await Promise.all(coordinator.tasks);
    const run = store.read("recover");
    const failure = coordinator.faults.get(run.id);
    if (failure !== undefined) {
      throw new Error(failure);
    }
    if (run.status !== "running" && run.effects.every((effect) => effect.cleanup !== "required")) {
      done.resolve(run);
      return;
    }
    if (Date.now() - started >= DEADLINE) {
      throw new Error("managed recovery did not settle");
    }
    setTimeout(launch, TICK_MS);
  };
  function launch(): void {
    void drive().catch((error: unknown) => done.reject(error));
  }
  try {
    launch();
    return await done.promise;
  } finally {
    await coordinator.stop();
  }
}

test(
  "a failed activity reaches a real managed resolver and accepts one checked reply without repeating work",
  async () => {
    const place = await plainPlace("private");
    const daemon = await bootPlainDaemon(place, {
      [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
    });
    try {
      using dir = replayDirectory();
      using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
      const at = Date.now();
      const run = newRun(recoveryPlan(place.home), { id: "recover", at });
      advance(run, at);
      store.create(run);
      const result = await complete(store, place.root);
      expect(result.effects.map((effect) => effect.kind)).toEqual(["activity", "escalation"]);
      expect(result.effects[0]?.reason).toContain("build output already exists");
      expect(result.status).toBe("end");
      expect(result.accepted).toMatchObject([{ output: { reply: "verified" } }]);
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  DEADLINE * 2,
);
