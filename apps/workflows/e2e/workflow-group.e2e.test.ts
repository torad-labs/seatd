import { managed } from "@seatd/client/seatd-client";
import { afterAll, expect, test } from "@seatd/host/_linux-tests";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { buildWorkflow } from "@seatd/workflow/compiler";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { unwrap } from "../../feature-daemon/e2e/_harness.ts";
import { until } from "../../feature-daemon/e2e/_holder-activity-rig.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { ancestorFolder, cgroupFile, cgroupOf } from "../../feature-daemon/e2e/_seat-groups-cli.ts";
import { stopRunSlices } from "../../feature-daemon/e2e/_seat-run-slices.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { verified } from "../src/control/commands.service.ts";
import { advance } from "../src/run/advance.machine.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";
import { newRun } from "../src/run/graph.machine.ts";
import type { Effect, Graph } from "../src/run/graph.types.ts";
import { answerPrompt } from "../src/run/prompt.policy.ts";
import { interruptDispatch } from "./_managed-reply-gap.ts";

/*
 * A workflow that names a group, on real systemd: where the kernel says its sessions are, with the coordinator killed
 * before it hears of its launch and the daemon replaced while the session runs. The group sits inside one of this
 * test's own, whose slice is stopped at the end.
 */

const LIMIT_MS = 60_000;
const TICK_MS = 25;
const ID_LENGTH = 10;
const OUTER = `t${crypto.randomUUID().replaceAll("-", "").slice(0, ID_LENGTH)}`;
const GROUP = `${OUTER}-workflow`;
const SLICE = `app-seatd-${GROUP}.slice`;
const GIBIBYTE = 1_073_741_824;
const RUN = "grouped";
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PEER = `${import.meta.dir}/_journal-peer.ts`;
/** Each session writes down the cgroup it was started in, in the workspace both share, and becomes the peer. */
const NOTED = 'cat /proc/self/cgroup >> cgroups.txt; exec "$0" "$@"';
afterAll(() => stopRunSlices(OUTER), LIMIT_MS);

/** Two steps in one workspace, each in a session of its own: the first waits for a permission, the second does not. */
async function planAt(directory: string, cwd: string): Promise<WorkflowPlan> {
  const template = {
    adapter: "acp",
    workspace: "isolated",
    cwd,
    argv: ["/bin/sh", "-c", NOTED, process.execPath, PEER, JSON.stringify({ prompt: "proof" }), "permission"],
    interfaces: ["conversation@1", "prompt@1"],
    actions: ["input", "permission"],
  };
  await Bun.write(
    `${directory}/grouped.ts`,
    `import { agent, end, flow, session, workflow } from "@seatd/workflow";
const step = { session: session("worker", ${JSON.stringify(template)}), deadline: "50s", result: { prompt: "string" } };
export default workflow("grouped", flow(
  agent("work", { ...step, prompt: "proof" }), agent("follow", { ...step, prompt: "resume" }), end(),
), { group: ${JSON.stringify(GROUP)} });
`,
  );
  return verified(await buildWorkflow(`${directory}/grouped.ts`));
}

/** One pass of a coordinator that has just started and stops after it, so nothing is carried but what is stored. */
async function pass(root: string, database: string): Promise<Graph> {
  using store = new WorkflowStore(database);
  const coordinator = new Coordinator(store, root);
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

async function passUntil(
  place: { readonly root: string; readonly database: string },
  isDone: (run: Graph) => boolean,
): Promise<Graph> {
  const run = await pass(place.root, place.database);
  if (isDone(run)) {
    return run;
  }
  if (run.status === "abort" || run.cases.length > 0) {
    throw new Error(`stalled: ${run.reason ?? run.cases[0]?.reason}`);
  }
  await Bun.sleep(TICK_MS);
  return await passUntil(place, isDone);
}

/** The pid and cgroup of an effect's session, once it is in a scope of its own rather than in this test's. */
async function placeOf(
  { host }: PlainDaemon,
  { seat }: Effect,
): Promise<{ readonly pid: number; readonly cgroup: string }> {
  return await until(async () => {
    const pid = Number(unwrap(await host.list()).seats.find((row) => row.seat === seat)?.pid);
    if (Number.isSafeInteger(pid)) {
      const cgroup = await cgroupOf(pid);
      if (cgroup.split("/").at(-1)?.startsWith(`seatd-spawn-${seat}-`) === true) {
        return { pid, cgroup };
      }
    }
  }, `the scope of ${seat}`);
}

test(
  "a workflow's sessions run in the group it names, under its cap, over a killed coordinator and a new daemon",
  async () => {
    const home = await plainPlace("private");
    const settings = { [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER };
    let daemon = await bootPlainDaemon(home, settings);
    using directory = replayDirectory();
    const place = { root: home.root, database: `${directory.path}/workflows.sqlite` };
    try {
      unwrap(await daemon.host.groupSet(GROUP, { memoryMax: "1G" }));
      const at = Date.now();
      const graph = newRun(await planAt(directory.path, home.home), { id: RUN, at });
      advance(graph, at);
      {
        using store = new WorkflowStore(place.database);
        store.create(graph);
      }
      // The daemon has the launch and the coordinator dies before it hears so. The next one asks for the same again.
      const gaps = await interruptDispatch(directory.path, home.root, { runId: RUN });
      expect(gaps.map(({ gap, isLaunched }) => [gap, isLaunched])).toEqual([
        ["launch", false],
        ["assign", true],
        ["action", true],
      ]);
      const asking = await passUntil(place, ({ effects }) => effects[0]?.proof.prompts.length === 1);
      const [first] = asking.effects;
      const prompt = first?.proof.prompts[0];
      if (first === undefined || prompt === undefined) {
        throw new Error("the first session asked nothing");
      }
      const before = await placeOf(daemon, first);
      expect(before.cgroup).toContain(`/${SLICE}/seatd-spawn-${first.seat}-`);
      expect(await cgroupFile(ancestorFolder(before.cgroup, SLICE), "memory.max")).toBe(String(GIBIBYTE));

      await daemon.kill();
      daemon = await bootPlainDaemon(home, settings);
      expect(await placeOf(daemon, first)).toEqual(before);
      {
        using store = new WorkflowStore(place.database);
        const answer = { actor: { kind: "host" }, at: Date.now(), answer: { decision: "allow" } } as const;
        store.update(RUN, (run) => answerPrompt(run, prompt.id, answer));
      }
      const isSettled = ({ cleanup }: Effect): boolean => cleanup === "settled";
      const ended = await passUntil(place, (run) => run.status === "end" && run.effects.every(isSettled));

      // The second session was launched by the new daemon, and both wrote down where the kernel had them.
      expect(ended.effects).toHaveLength(2);
      const noted = (await Bun.file(`${first.workspace}/cgroups.txt`).text()).trim().split("\n");
      const scopes = ended.effects.map(({ seat }) =>
        expect.stringContaining(`/${SLICE}/seatd-spawn-${seat}-`),
      );
      expect(noted).toEqual(scopes);
      const launches = await Promise.all(
        ended.effects.map(({ id }) => managed(daemon.host, { op: "inspect", launchKey: id })),
      );
      expect(launches.map((reply) => unwrap(reply).group)).toEqual([GROUP, GROUP]);
    } finally {
      await daemon.close();
      await removePlace(home);
    }
  },
  LIMIT_MS,
);
