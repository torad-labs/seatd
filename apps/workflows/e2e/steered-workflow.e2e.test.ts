import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { buildWorkflow } from "@seatd/workflow/compiler";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { respond, verified } from "../src/control/commands.service.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";
import type { Effect, Graph } from "../src/run/graph.types.ts";

const LIMIT_MS = 30_000;
const TICK_MS = 25;
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PEER = `${import.meta.dir}/_claude-peer.ts`;
const RUN = "steered";

/** Its translator counts the inputs the pipe tells of, so a state lost between two frames shows in the numbers. */
async function planAt(directory: string, cwd: string): Promise<WorkflowPlan> {
  const script = `${directory}/steered.ts`;
  const template = {
    adapter: "claude-stream",
    workspace: "isolated",
    cwd,
    argv: [process.execPath, PEER],
    interfaces: ["conversation@1"],
    actions: ["input"],
  };
  await Bun.write(
    `${directory}/counter.ts`,
    `export function count({ state, frame }) {
  if (frame.kind !== "fact" || frame.fact !== "input") return {};
  const count = Number(state ?? 0) + 1;
  return { state: count, facts: [{ fact: "inputCounted", payload: { count, status: frame.payload.status } }] };
}
`,
  );
  await Bun.write(
    script,
    `import { agent, flow, human, implementation, pipeFacts, session, workflow } from "@seatd/workflow";
const work = agent("work", {
  session: session("worker", ${JSON.stringify(template)}), prompt: "proof", steers: ["lead"], deadline: "30s",
  result: { prompt: "string", steer: "string" },
});
const gate = human("gate", {
  role: "reviewer", deadline: "30s", protects: [work.output.steer, pipeFacts(work)],
});
export default workflow("steered", flow(work, gate), {
  translator: {
    derives: ["inputCounted"],
    run: implementation("./counter.ts", "count"),
  },
});
`,
  );
  return verified(await buildWorkflow(script));
}

interface Place {
  readonly root: string;
  readonly database: string;
}

/** One pass of a coordinator that has just started and stops after it, so nothing is carried but what is stored. */
async function pass(place: Place, change?: (coordinator: Coordinator) => Promise<unknown>): Promise<Graph> {
  using store = new WorkflowStore(place.database);
  const coordinator = new Coordinator(store, place.root);
  await change?.(coordinator);
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  await coordinator.stop();
  const run = store.read(RUN);
  const fault = run.effects.find((effect) => effect.fault !== undefined)?.fault;
  if (fault !== undefined) {
    throw new Error(fault);
  }
  return run;
}

async function passUntil(place: Place, isDone: (run: Graph) => boolean): Promise<Graph> {
  const run = await pass(place);
  const [effect] = run.effects;
  if (isDone(run)) {
    return run;
  }
  if (effect === undefined || Date.now() >= effect.deadline || run.status !== "running") {
    throw new Error(`stalled: ${effect?.reason ?? effect?.state ?? run.status}`);
  }
  await Bun.sleep(TICK_MS);
  return passUntil(place, isDone);
}

/** How far the pipe was told the run has read its session, and how far the run's own store says it has. */
async function acknowledged(
  place: Place,
  { source = "", journal = "" }: Effect,
): Promise<{ readonly told: number; readonly read: number }> {
  using store = new WorkflowStore(place.database);
  const { [`workflow:${RUN}`]: mark } = await Bun.file(`${journal}/watermarks.json`).json();
  return { told: Number(mark?.ackSeq), read: store.cursor(RUN, source).seq };
}

interface Command {
  readonly action: string;
  readonly plan?: WorkflowPlan;
  readonly role?: string;
  readonly effect?: string;
  readonly text?: string;
}

function commander(place: Place): (request: Command) => Promise<Graph> {
  return async (request: Command): Promise<Graph> => {
    const token = await Bun.file(`${place.root}/${request.role ?? "host"}.token`).text();
    return await pass(place, (coordinator) =>
      respond(
        coordinator,
        JSON.parse(JSON.stringify({ ...request, id: RUN, token: token.trim() })),
        () => new AbortController().signal,
      ),
    );
  };
}

test(
  "a role steers the running turn, a translator keeps its count over restarts, and the pipe learns how far it was read",
  async () => {
    const home = await plainPlace("private");
    const daemon = await bootPlainDaemon(home, {
      [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
      [SEATD_VARIABLE.roles.current]: "lead,stranger",
    });
    using directory = replayDirectory();
    try {
      const place = {
        root: home.root,
        database: `${directory.path}/workflows.sqlite`,
      };
      const command = commander(place);
      await command({ action: "run", plan: await planAt(directory.path, home.home) });
      const open = await passUntil(place, (run) => run.effects[0]?.proof.turn !== undefined);
      const [session] = open.effects;
      if (session === undefined) {
        throw new Error("the step has no session");
      }
      const { id: effect } = session;
      const before = await acknowledged(place, session);
      expect(before.told).toBe(before.read);

      const steer = { action: "steer", effect, text: "and quickly" };
      await expect(command({ ...steer, role: "stranger" })).rejects.toThrow("does not let you steer");
      await command({ ...steer, role: "lead" });
      const hasEntered = ({ proof }: Effect): boolean =>
        proof.steers?.some(({ entry }) => entry !== undefined) === true;
      await passUntil(place, ({ effects }) => effects.some(hasEntered));
      const after = await acknowledged(place, session);
      expect(after.told).toBe(after.read);
      expect(after.told).toBeGreaterThan(before.told);
      const ended = await passUntil(place, ({ cases }) => cases.length > 0);

      expect(ended.accepted[0]?.output).toEqual({ prompt: "proof", steer: "and quickly" });
      const steers = ended.effects[0]?.proof.steers;
      expect(steers).toMatchObject([{ actor: { kind: "role", role: "lead" }, text: "and quickly" }]);
      const counted = ended.effects[0]?.facts?.filter((event) => event.fact === "inputCounted");
      expect(counted?.map((event) => event.payload)).toEqual([
        { count: 1, status: "accepted" },
        { count: 2, status: "dispatched" },
        { count: 3, status: "entered" },
        { count: 4, status: "accepted" },
        { count: 5, status: "dispatched" },
        { count: 6, status: "absorbed" },
      ]);
      expect(ended.cases[0]?.inputs[1]).toEqual(ended.effects[0]?.facts);
    } finally {
      await daemon.close();
      await removePlace(home);
    }
  },
  LIMIT_MS * 2,
);
