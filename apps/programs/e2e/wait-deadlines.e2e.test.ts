import { expect, test } from "bun:test";
import { type Controller, on, program, scope } from "@seatd/program";
import { compileProgram, type ProgramPlan, verifyBatch } from "@seatd/program/reactions";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { startProgramCoordinators } from "../src/composition/program-coordinators.ts";
import { replay } from "../src/run/reactions.policy.ts";
import { buildEchoChild, writeRacePeer } from "./_organism-fixtures.ts";
import { cli, isolated, LIMIT_MS, waitSettledEndpoint, waitUntil } from "./_program-session.ts";

test(
  "the delay and stream examples print a label and replay their typed return",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    for (const [id, ...args] of [
      ["delayed-label", "--input", '{"label":"ab-123"}'],
      ["stream-label"],
    ] as const) {
      const source = `${import.meta.dir}/../../../examples/programs/${id}.ts`;
      await cli(daemon.place, "run", "--program", source, "--id", id, ...args);
      const { history } = await waitSettledEndpoint(daemon, id);
      expect(replay(history)).toMatchObject({ disposition: "success", returned: { label: "AB-123" } });
    }
  },
  LIMIT_MS,
);

const OUTER_MS = 30_000;
const ORIGINAL_MS = 20_000;
const SHORT_MS = 200;
const SLACK_MS = 5000;
const PARENT_MS = 60_000;
const RESERVE_MS = 1000;

type Echo = ReturnType<typeof buildEchoChild>["echoCap"];

function waitingPlan(echo: Echo, wait: "delay" | "awakeable"): ProgramPlan {
  const run = (subject: string): { payload: { subject: { op: "lit"; value: string } } } => ({
    payload: { subject: { op: "lit", value: subject } },
  });
  const start = { id: "start", when: "program.started" };
  const rules: Controller[] = [];
  if (wait === "delay") {
    rules.push(
      on(start, ({ delay, request }) => delay(ORIGINAL_MS, request("echo.run", {}, run("original")))),
    );
  } else {
    rules.push(
      on(start, ({ awakeable, request }) =>
        awakeable("callback", { deadlineMs: SHORT_MS, onExpire: request("echo.run", {}, run("expired")) }),
      ),
      on({ id: "callback", when: "callback" }, ({ stop }) => stop("failure")),
    );
  }
  return compileProgram(
    program({
      name: "timed",
      caps: [echo],
      limit: 1,
      timeoutMs: OUTER_MS,
      initial: {},
      reducers: [],
      scopes: [scope.keyed("updates", { keyField: "key", policy: "replace-by-key", events: ["update"] })],
      emits: { update: { key: "string" } },
      ...(wait === "awakeable" && { awakeables: { callback: {} } }),
      rules: [
        ...rules,
        on({ id: "replace", when: "update" }, ({ delay, request }) =>
          delay(SHORT_MS, request("echo.run", {}, run("replacement"))),
        ),
        on({ id: "done", when: "done" }, ({ stop }) => stop("success")),
        on({ id: "failed", when: "failed" }, ({ stop }) => stop("failure")),
      ],
    }),
  );
}

function parentPlan(echo: Echo, child: ProgramPlan): ProgramPlan {
  return compileProgram(
    program({
      name: "parent",
      caps: [echo.declaration],
      limit: 2,
      timeoutMs: PARENT_MS,
      initial: { proposal: JSON.stringify(child) },
      reducers: [],
      extension: {
        maxChildren: 1,
        maxProposals: 1,
        maxActions: 1,
        maxDepth: 1,
        ports: [{ id: "work", actions: ["echo.run"], child: child.objective, reserveMs: RESERVE_MS }],
      },
      effects: {
        work: {
          input: { proposal: "string" },
          outcomes: { returned: { child: "string" }, refused: { reason: "string" } },
        },
      },
      rules: [
        on({ id: "attach", when: "program.started", attaches: ["work"] }, ({ attach }) =>
          attach("work", { proposal: "proposal" }),
        ),
        on({ id: "returned", when: "returned" }, ({ stop }) => stop("success")),
        on({ id: "refused", when: "refused" }, ({ stop }) => stop("failure")),
      ],
    }),
  );
}

// Use the internal dispatch boundary: attached IDs are not public launch IDs.
// The tools still run on a real private daemon.
async function world(
  resources: AsyncDisposableStack,
  store: WorkflowStore,
  wait: "delay" | "awakeable",
): Promise<{
  dispatch: ReturnType<typeof startProgramCoordinators>["dispatch"];
  journal: ReactionStore;
  plan: ProgramPlan;
  echoCap: Echo;
  links: Links;
}> {
  const { daemon } = await isolated(resources);
  const { home, root } = daemon.place;
  const { echoCap } = buildEchoChild(home, await writeRacePeer(home), OUTER_MS);
  const plan = waitingPlan(echoCap, wait);
  const journal = new ReactionStore(store);
  const { dispatch } = startProgramCoordinators(store, root, {
    journal,
    resources: resources.use(new DisposableStack()),
    failed(error: unknown): never {
      throw error;
    },
  });
  return { dispatch, journal, plan, echoCap, links: new Links(store) };
}

// The parent can already be closed while cleanup still owns the final disposition.
function settledResult(journal: ReactionStore, id: string): Promise<string> {
  return waitUntil(
    `${id} settled`,
    () => {
      const { cut } = journal.read(id);
      if (cut.phase === "closed" && cut.disposition !== "settling") {
        return cut.disposition;
      }
    },
    { timeoutMs: SLACK_MS },
  );
}

function expiry(journal: ReactionStore, id: string): { lateness: number; payload: string | undefined } {
  const history = journal.history(id);
  const expired = history.entries.find(({ input }) => input.kind === "expire");
  const waits = history.entries.filter(({ cut }) => cut.phase === "waiting");
  const waiting = waits.at(-1)?.cut;
  const deadline = waiting?.timer?.deadline ?? Object.values(waiting?.awakeables ?? {})[0]?.deadline;
  if (!expired || deadline === undefined) {
    throw new Error(`Missing wait or expiry for ${id}`);
  }
  return { lateness: expired.at - deadline, payload: expired.cut.request?.payload };
}

for (const owner of ["root", "child"] as const) {
  test(
    `${owner} replaces a sleeping delay in the same epoch and ignores repeated and late delivery`,
    async () => {
      using store = new WorkflowStore(":memory:");
      await using resources = new AsyncDisposableStack();
      const { dispatch, journal, plan, echoCap, links } = await world(resources, store, "delay");
      let root = plan;
      if (owner === "child") {
        root = parentPlan(echoCap, plan);
      }
      const started = dispatch({ action: "run", id: "root", plan: root, subject: "start" });
      const id = await waitUntil("original delay", () => {
        let run: string | undefined = "root";
        if (owner === "child") {
          run = links.list("root")[0]?.child;
        }
        if (
          run !== undefined &&
          journal.list().includes(run) &&
          journal.read(run).cut.timer?.status === "pending"
        ) {
          return run;
        }
      });
      expect(id).toStartWith(owner);
      const rows = new Endpoints(store);
      const epoch = rows.read(id)?.activeEpoch;
      const original = journal.read(id).cut.timer;
      const keyed = { scope: "updates", key: "v1", event: "update", eventId: "once", payload: { key: "v1" } };
      const send = (): Promise<unknown> => dispatch({ action: "keyed", id, keyed });
      const replaced = send();
      await waitUntil("replacement delay", () => {
        if (journal.read(id).cut.rule === "replace") {
          return true;
        }
      });
      const pending = journal.read(id);
      expect(pending.cut.timer?.id).not.toBe(original?.id);
      expect(rows.read(id)?.activeEpoch).toBe(epoch);
      await send();
      expect(journal.read(id)).toEqual(pending);
      await Promise.all([started, replaced]);
      const { lateness, payload } = expiry(journal, id);
      expect(lateness).toBeGreaterThanOrEqual(0);
      expect(lateness).toBeLessThan(SLACK_MS);
      expect(payload).toContain("replacement");
      expect(replay(journal.history(id))).toMatchObject({ phase: "closed", disposition: "success" });
      const closed = journal.read(id);
      await send();
      expect(journal.read(id)).toEqual(closed);
      expect(await settledResult(journal, "root")).toBe("success");
    },
    LIMIT_MS,
  );
}

for (const owner of ["child", "batch"] as const) {
  test(
    `a parked ${owner} runs onExpire before the outer timeout and returns its result`,
    async () => {
      using store = new WorkflowStore(":memory:");
      await using resources = new AsyncDisposableStack();
      const { dispatch, journal, plan, echoCap, links } = await world(resources, store, "awakeable");
      if (owner === "batch") {
        const batch = verifyBatch(plan, {
          version: 1,
          slots: [{ id: "one", subject: "start" }],
          capacity: 1,
          maxActions: 1,
        });
        await dispatch({ action: "batch", id: "group", plan, batch });
      } else {
        await dispatch({ action: "run", id: "root", plan: parentPlan(echoCap, plan), subject: "start" });
      }
      const id = journal.list().find((run) => run.startsWith(`${owner}:`));
      if (!id) {
        throw new Error(`Missing ${owner} run`);
      }
      expect(await settledResult(journal, links.parent(id)?.id ?? id)).toBe("success");
      const { lateness, payload } = expiry(journal, id);
      expect(lateness).toBeGreaterThanOrEqual(0);
      expect(lateness).toBeLessThan(SLACK_MS);
      expect(payload).toContain("expired");
      expect(replay(journal.history(id))).toMatchObject({ phase: "closed", disposition: "success" });
    },
    LIMIT_MS,
  );
}
