import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { untilSeenToEnd } from "../../pipe/src/pipe/_pipe-launcher-scene.adapter.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { verified } from "../src/control/commands.service.ts";
import { planOf, WAIT, worker } from "../src/run/_fixtures.ts";
import { advance } from "../src/run/advance.machine.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";
import { newRun } from "../src/run/graph.machine.ts";
import type { Graph } from "../src/run/graph.types.ts";

type SessionTemplate = WorkflowPlan["sessions"][string];
const DEADLINE = 30_000;
const TICK_MS = 25;
const QUIET_MS = 100;
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const CODE = 'console.error("build output already exists"); process.exitCode = 1;';
const ANSWER = JSON.stringify({
  action: "substitute",
  outcome: "accepted",
  output: JSON.stringify({ reply: "verified" }),
});

/** A program that speaks ACP and does as its last word says, with the answer before it. */
function peer(cwd: string, answer: string, does: "resolve" | "hold" | "answer"): SessionTemplate {
  return {
    adapter: "acp",
    workspace: "isolated",
    cwd,
    argv: [process.execPath, `${import.meta.dir}/_journal-peer.ts`, answer, does],
    interfaces: ["conversation@1", "prompt@1"],
    actions: ["input", "permission"],
  };
}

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
    sessions: { peer: peer(cwd, `Inspection complete.\n${ANSWER}`, "resolve") },
  });
}

/** Ticks until the run is as asked. A fault may pass, as the coordinator tries again; one that stays is told. */
async function drive(
  coordinator: Coordinator,
  isThere: (run: Graph) => boolean | Promise<boolean>,
): Promise<Graph> {
  const started = Date.now();
  let run = coordinator.store.read("recover");
  while (!(await isThere(run))) {
    if (Date.now() - started >= DEADLINE) {
      throw new Error(
        `managed recovery did not settle: ${run.effects.findLast((e) => e.fault !== undefined)?.fault ?? "no fault"}`,
      );
    }
    coordinator.tick();
    await Promise.all(coordinator.tasks);
    await Bun.sleep(TICK_MS);
    run = coordinator.store.read("recover");
  }
  return run;
}

function isOver(run: Graph): boolean {
  return run.status !== "running" && run.effects.every((effect) => effect.cleanup !== "required");
}

async function withRun(
  planned: (home: string) => WorkflowPlan,
  check: (coordinator: Coordinator) => Promise<void>,
): Promise<void> {
  const place = await plainPlace("private");
  const daemon = await bootPlainDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  });
  try {
    using dir = replayDirectory();
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    const at = Date.now();
    const run = newRun(planned(place.home), { id: "recover", at });
    advance(run, at);
    store.create(run);
    const coordinator = new Coordinator(store, place.root, QUIET_MS);
    try {
      await check(coordinator);
    } finally {
      await coordinator.stop();
    }
  } finally {
    await daemon.close();
    await removePlace(place);
  }
}

test(
  "a failed activity reaches a real managed resolver and accepts one checked reply without repeating work",
  async () => {
    await withRun(recoveryPlan, async (coordinator) => {
      const result = await drive(coordinator, isOver);
      expect(result.effects.map((effect) => effect.kind)).toEqual(["activity", "escalation"]);
      expect(result.effects[0]?.reason).toContain("build output already exists");
      expect(result.status).toBe("end");
      expect(result.accepted).toMatchObject([{ output: { reply: "verified" } }]);
    });
  },
  DEADLINE * 2,
);

const GAVE_UP = "the session was killed and left nothing to go on";

/** One agent step that never answers, and a resolver that gives up and says why. */
function killedPlan(cwd: string): WorkflowPlan {
  return verified({
    ...planOf({ work: { ...worker("done"), deadlineMs: DEADLINE * 10 } }),
    resolver: { pool: ["peer"], attempts: 1, deadlineMs: DEADLINE },
    sessions: {
      worker: peer(cwd, "", "hold"),
      peer: peer(cwd, JSON.stringify({ action: "abort", reason: GAVE_UP }), "answer"),
    },
  });
}

test.each([
  { journal: "has no end", isCut: false, why: /ended without closing its journal(?!.*cannot be read)/u },
  { journal: "lost what was already read", isCut: true, why: /ended without .* its journal cannot be read/u },
])(
  "a step fails as soon as its session is killed outright, though its journal $journal",
  async ({ isCut, why }) => {
    await withRun(killedPlan, async (coordinator) => {
      const running = await drive(coordinator, async (run) => {
        const [first] = run.effects;
        return first?.state === "actuated" && (await Bun.file(`${first.workspace}/launcher.pid`).exists());
      });
      const [step] = running.effects;
      // The daemon is asked again and again meanwhile. A session that only thinks for long is left alone.
      const quiet = Date.now() + QUIET_MS * 10;
      expect((await drive(coordinator, () => Date.now() > quiet)).effects).toHaveLength(1);

      const pid = Number(await Bun.file(`${step?.workspace}/launcher.pid`).text());
      process.kill(pid, "SIGKILL");
      if (isCut) {
        await untilSeenToEnd(pid);
        await Bun.write(`${step?.journal}/journal.ndjson`, "{");
      }
      const result = await drive(coordinator, isOver);
      expect(result.effects).toMatchObject([
        { state: "uncertain", reason: expect.stringMatching(why) },
        { kind: "escalation", reason: `the resolver gave up: ${GAVE_UP}` },
      ]);
      expect(result).toMatchObject({ status: "abort", reason: `the resolver gave up: ${GAVE_UP}` });
    });
  },
  DEADLINE * 2,
);
