import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import type { WorkflowNode } from "@seatd/workflow/plan";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { respond } from "../control/commands.service.ts";
import { serve } from "../control/socket.adapter.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { planOf, WAIT, worker } from "./_fixtures.ts";
import { advance } from "./advance.machine.ts";
import { Coordinator } from "./coordinator.service.ts";
import { newRun } from "./graph.machine.ts";
import type { Graph } from "./graph.types.ts";

/* A step that could not start: what the run says of it, and when it may be tried again. */

const RUN = "unstarted";
const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** Longer than a busy machine takes to try a step once: what stands in its way is only heard before its deadline. */
const DEADLINE_MS = 3000;
const LOOK_MS = 20;
const CAPABILITIES: readonly string[] = [...new Set(Object.values(MANAGED_CAPABILITY))];
const REFUSED = "managed seat or session unavailable";
const SEAT_LENGTH = 16;
const BUILD: WorkflowNode = { ...worker("done"), deadlineMs: DEADLINE_MS };

function begun(root: string, node: WorkflowNode): Coordinator {
  const store = new WorkflowStore(`${root}/workflows.sqlite`);
  const at = Date.now();
  const run = newRun(planOf({ work: node }), { id: RUN, at });
  advance(run, at);
  store.create(run);
  return new Coordinator(store, root);
}

async function look(coordinator: Coordinator): Promise<Graph> {
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  return coordinator.store.read(RUN);
}

/** Looks until the step has used what it may, and a person is asked. */
async function untilAsked(coordinator: Coordinator): Promise<Graph> {
  const run = await look(coordinator);
  if (run.cases.length > 0) {
    return run;
  }
  await Bun.sleep(LOOK_MS);
  return await untilAsked(coordinator);
}

/** What a person who asks for the run is told, in a process of its own as the host. */
async function show(root: string, ...words: string[]): Promise<unknown> {
  const child = Bun.spawn([process.execPath, ENTRY, "client", "show", RUN, "--root", root, ...words], {
    env: {},
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  return JSON.parse(await new Response(child.stdout).text());
}

const launchesOf = (asked: readonly JsonObject[]): readonly unknown[] => [
  ...new Set(asked.filter(({ op }) => op === "launch").map(({ launchKey }) => launchKey)),
];

test("a run shows why its step does not start, and says it when each attempt runs out of time", async () => {
  using dir = replayDirectory();
  using daemon = standIn(dir.path, CAPABILITIES, () => ({
    ok: false,
    error: "BACKEND_DENIED",
    reason: REFUSED,
  }));
  const coordinator = begun(dir.path, BUILD);
  using _store = coordinator.store;
  using _service = serve(`${dir.path}/workflows.sock`, (request, authenticated) =>
    respond(coordinator, request, authenticated),
  );
  await look(coordinator);
  const shown = { effects: [{ state: "fenced", fault: REFUSED }] };
  expect(await show(dir.path)).toMatchObject(shown);
  expect(await show(dir.path, "--json")).toMatchObject(shown);
  // What is shown is stored, so a coordinator that starts again still says it.
  using reopened = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  expect(reopened.read(RUN).effects[0]?.fault).toBe(REFUSED);

  const run = await untilAsked(coordinator);
  const failed = { state: "settled", reason: `deadline: ${REFUSED}` };
  expect(run.effects).toMatchObject([failed, failed]);
  expect(run.cases).toMatchObject([{ reason: failed.reason }]);
  expect(launchesOf(daemon.asked)).toHaveLength(2);
});

test("a second attempt that only waits for the first one's cleanup says what holds that up", async () => {
  using dir = replayDirectory();
  const coordinator = begun(dir.path, BUILD);
  using _store = coordinator.store;
  const { effects } = await untilAsked(coordinator);
  const reason = "deadline: workflow daemon connection unavailable";
  expect(effects.map((effect) => effect.reason)).toEqual([reason, reason]);
});

test("a session that is launched and never gets ready is what the run says its step waits for", async () => {
  using dir = replayDirectory();
  const registered = ({ launchKey = "" }: JsonObject): JsonObject => ({
    ok: true,
    result: {
      launchKey,
      session: `${RUN}:worker`,
      seat: "seat",
      declaration: "worker",
      cwd: dir.path,
      directory: dir.path,
      status: "registered",
    },
  });
  using _daemon = standIn(dir.path, CAPABILITIES, { launch: registered, inspect: registered });
  const coordinator = begun(dir.path, BUILD);
  using _store = coordinator.store;
  await look(coordinator);
  const [effect] = (await look(coordinator)).effects;
  expect(effect).toMatchObject({ isLaunched: true, fault: "session is still registered, not ready" });
  const { effects } = await untilAsked(coordinator);
  expect(effects).toMatchObject([
    { state: "settled", reason: "deadline: session is still registered, not ready" },
    // It never got its turn, since the session before it could not be retired either.
    { state: "settled", reason: "deadline: session is still registered, not over" },
  ]);
});

test("a step goes on as soon as what stood in its way is gone, and says no more of it", async () => {
  using dir = replayDirectory();
  const coordinator = begun(dir.path, { ...BUILD, deadlineMs: DEADLINE_MS * DEADLINE_MS });
  using _store = coordinator.store;
  expect((await look(coordinator)).effects[0]?.fault).toBe("workflow daemon connection unavailable");
  using _daemon = standIn(
    dir.path,
    CAPABILITIES,
    ({ launchKey = "", session = "", seat = "" }: JsonObject) => ({
      ok: true,
      result: {
        launchKey,
        session,
        seat,
        declaration: "worker",
        cwd: dir.path,
        directory: dir.path,
        status: "registered",
      },
    }),
  );
  const [effect] = (await look(coordinator)).effects;
  expect(effect).toMatchObject({ isLaunched: true, state: "fenced" });
  expect(effect?.fault).toBeUndefined();
});

const CATALOG = {
  adapter: "acp",
  revision: "v1",
  interfaces: ["conversation@1"],
  facts: {},
  actions: { input: { type: "object" } },
  evidenceKinds: ["protocol"],
};

test("a step whose input may have reached its session is never run again", async () => {
  using dir = replayDirectory();
  await Bun.write(`${dir.path}/catalog.json`, JSON.stringify(CATALOG));
  const coordinator = begun(dir.path, BUILD);
  using _store = coordinator.store;
  const key = coordinator.store.read(RUN).effects[0]?.id ?? "";
  let assignment: JsonObject | undefined;
  const session = (): JsonObject => ({
    launchKey: key,
    session: `${RUN}:worker`,
    seat: key.slice(0, SEAT_LENGTH),
    declaration: "worker",
    cwd: dir.path,
    directory: dir.path,
    status: "ready",
    episode: "seat_1",
    origin: "seat_1",
    source: "acp",
    generation: 1,
    child: 1,
    ...(assignment !== undefined && { assignment }),
  });
  using daemon = standIn(dir.path, CAPABILITIES, {
    launch: () => ({ ok: true, result: session() }),
    inspect: () => ({ ok: true, result: session() }),
    lookup: () => ({ ok: true, result: { receipt: null } }),
    assign: ({ goal = "", criteria = "" }: JsonObject) => {
      assignment = { id: key, attempt: 1 };
      const spent = { createdAt: 1, updatedAt: 1, workingMs: 0, blockedMs: 0, corrections: 0 };
      const task = {
        ...assignment,
        goal,
        criteria,
        seat: "worker",
        seatId: "seat_1",
        dependsOn: [],
        state: "assigned",
      };
      return { ok: true, result: { task: { ...task, ...spent } } };
    },
    // The session may have it: only the reply is lost.
    action: () => undefined,
  });
  const run = await untilAsked(coordinator);
  expect(daemon.asked.some(({ op }) => op === "action")).toBe(true);
  expect(run.effects).toMatchObject([
    {
      state: "uncertain",
      reason: "deadline: managed command outcome unknown",
      workspace: dir.path,
    },
  ]);
  expect(launchesOf(daemon.asked)).toHaveLength(1);
});

const ANSWER = 'await Bun.stdout.write(JSON.stringify({ outcome: "accepted", output: {} }));';
const SHA = Bun.CryptoHasher.hash("sha256", ANSWER, "hex");
const ONCE: WorkflowNode = {
  ...WAIT,
  kind: "activity",
  effect: "reconcile",
  deadlineMs: DEADLINE_MS * DEADLINE_MS,
  outcomes: ["accepted"],
  artifact: { code: ANSWER, sha256: SHA },
  edges: [{ outcome: "accepted", target: "done" }],
};

test("an activity whose program could not be run at all is tried again, though it may run only once", async () => {
  using dir = replayDirectory();
  const inTheWay = `${dir.path}/workflow-${SHA}.mjs`;
  await Bun.write(`${inTheWay}/held`, "");
  const coordinator = begun(dir.path, ONCE);
  using _store = coordinator.store;
  const reason = expect.stringContaining("cannot write workflow file");
  expect((await look(coordinator)).effects).toMatchObject([
    { state: "settled", reason },
    { state: "intended", attempt: 2 },
  ]);
  Bun.spawnSync(["rm", "-r", "--", inTheWay]);
  expect(await look(coordinator)).toMatchObject({ status: "end" });
});
