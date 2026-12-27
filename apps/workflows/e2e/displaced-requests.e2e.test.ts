import { expect, test } from "bun:test";
import { cap, scope } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applications, applied, launch, observed, setup, subject } from "./_settlement.ts";

const WINDOW_MS = 60_000;
const CLEANUP_MS = 30_000;

function keyed(home: string): ReactionPlan {
  const { caps = [] } = setup(home, "grade");
  const scopes = [
    scope.keyed("changes", { keyField: "head", policy: "replace-by-key", events: ["revision"] }),
  ];
  return compileProgram(
    program({
      name: "preview",
      initial: {},
      reducers: [],
      caps,
      scopes,
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("tool.measure", {})),
        on({ id: "watch", when: "measure.ok" }, ({ awakeable, stop }) =>
          awakeable("revision", { deadlineMs: WINDOW_MS, onExpire: stop("failure") }),
        ),
        on({ id: "build", when: "revision" }, ({ request }) => request("tool.grade", {})),
        on({ id: "finish", when: "grade.ok" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "tool.measure",
      caps,
      timeoutMs: WINDOW_MS,
      contract: {
        scope: "review",
        limit: 4,
        proof: "grade.ok",
        awakeables: { revision: { head: "string" } },
        effects: {
          "tool.measure": { input: {}, outcomes: { "measure.ok": {} } },
          "tool.grade": { input: {}, outcomes: { "grade.ok": {} } },
        },
      },
    },
  );
}

test(
  "a duplicated keyed turn interrupted after application resumes by lookup, not a second build",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const { programs } = daemon.host;
    const id = "preview";
    await programs.run(launch(id, keyed(home)));
    const turn = { id, scope: "changes", key: "one", event: "revision", payload: { head: "one" } };
    const pending = Promise.allSettled([programs.keyed(turn), programs.keyed(turn)]);
    await applied(home, "grade");
    await expect(programs.keyed({ ...turn, payload: { head: "other" } })).rejects.toThrow();
    const before = await snapshot(daemon, id);
    expect(before.history.entries.filter(({ input }) => input.kind === "keyed")).toHaveLength(1);
    const reopened = await session.restart();
    await pending;
    await Bun.write(`${home}/resume`, "finish");
    await reopened.host.programs.recover({ id }, { timeoutMs: LIMIT_MS });
    const settled = await snapshot(reopened, id);
    expect(settled.cut).toMatchObject({ disposition: "success", cleanup: "proven" });
    expect(settled.cut.receipt?.request).toEqual(before.cut.request);
    await reopened.host.programs.keyed(turn);
    expect((await snapshot(reopened, id)).history).toEqual(settled.history);
    expect(await applications(home, "grade")).toHaveLength(1);
  },
  LIMIT_MS,
);

test(
  "replacing a sent key before a crash preserves the original evidence without advancing its branch",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const id = "replacement";
    const { programs } = daemon.host;
    await programs.run(launch(id, keyed(home)));
    function deliver(key: string): ReturnType<typeof programs.keyed> {
      return programs.keyed({ id, scope: "changes", key, event: "revision", payload: { head: key } });
    }
    const original = deliver("first");
    await applied(home, "grade");
    const first = await snapshot(daemon, id);
    const interrupted = Promise.allSettled([original, deliver("second")]);
    await changed(
      root,
      { signal: new AbortController().signal, deadline: Date.now() + WINDOW_MS },
      async () => {
        const { cut } = await snapshot(daemon, id);
        if (cut.keyedScopes?.changes?.activeKey === "second") {
          return true;
        }
      },
    );
    const writer = await session.restart();
    await interrupted;
    await Bun.write(`${home}/resume`, "return");
    await writer.host.programs.recover({ id }, { timeoutMs: LIMIT_MS });
    const { cut, history } = await snapshot(writer, id);
    expect(cut).toMatchObject({ disposition: "success", keyedScopes: { changes: { activeKey: "second" } } });
    expect(cut.receipt?.request.operation).not.toBe(first.cut.request?.operation);
    expect(history.entries.filter(({ input }) => input.kind === "lateReceipt")).toMatchObject([
      { input: { receipt: { request: first.cut.request } } },
    ]);
    expect(new Set(await applications(home, "grade")).size).toBe(2);
    expect(await applications(home, "grade")).toHaveLength(2);
    expect(await writer.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(cut)));
  },
  LIMIT_MS,
);

test(
  "withdrawing one applied batch item preserves its receipt and lets the sibling finish",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const { programs } = daemon.host;
    const id = "work";
    const slotId = "first";
    const { plan, objective } = launch(id, setup(home, "grade", "permit"));
    const batch = programs.batch(
      {
        id,
        plan,
        objective,
        batch: {
          version: 1,
          capacity: 2,
          maxActions: 8,
          slots: [
            { id: slotId, subject },
            { id: "second", subject },
          ],
          completion: { minimumSuccesses: 1 },
        },
      },
      { timeoutMs: LIMIT_MS },
    );
    await observed(daemon, id, "waiting", true);
    const observation = {
      id: "permit",
      producer: "permit",
      generation: 1,
      sequence: 1,
      subject,
      version: 1,
      reference: "ready",
      isPositive: true,
    };
    await programs.observe({ id, slotId, observation });
    await applied(home, "grade");
    const withdraw = programs.withdraw({ id, slotId }, { timeoutMs: LIMIT_MS });
    await observed(daemon, id, "invalidated", true);
    await Bun.write(`${home}/resume`, "return");
    await programs.observe({ id, slotId: "second", observation });
    await Promise.all([batch, withdraw]);
    const recovered = await session.restart();
    const reader = recovered.host.programs;
    expect(await reader.replay({ id, slotId: "second" })).toMatchObject({ disposition: "success" });
    expect(await reader.replay({ id, slotId })).toMatchObject({ invalidated: "cancelled" });
    const first = await reader.show({ id, slotId });
    const { history }: Awaited<ReturnType<typeof snapshot>> = JSON.parse(JSON.stringify(first));
    expect(history.entries.filter(({ input }) => input.kind === "lateReceipt")).toMatchObject([
      { input: { receipt: { outcome: "grade.ok" } } },
    ]);
    expect(await applications(home, "grade")).toHaveLength(2);
  },
  LIMIT_MS,
);

function terminalPlan(home: string): ReactionPlan {
  const term = cap.endpoint("term", {
    kind: "terminal",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "term",
        cwd: home,
        workspace: "isolated",
        adapter: "terminal",
        argv: ["/bin/sh", "-c", 'printf READY; read line; test "$line" = done'],
      },
      actions: ["waitExit", "write"],
      catalog: { adapter: "terminal", revision: "1" },
      cleanupMs: CLEANUP_MS,
    },
  });
  const caps = [term, ...(setup(home, "release").caps ?? [])];
  return compileProgram(
    program({
      name: "retirement",
      caps,
      initial: { ending: "done\n" },
      reducers: [],
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request, onExit }) =>
          request(
            "tool.measure",
            {},
            {
              onExit: [
                onExit("tool.release", { cap: "tool" }),
                onExit("term.waitExit", { cap: "term" }),
                onExit("term.write", { cap: "term", reads: { text: "ending" } }),
              ],
            },
          ),
        ),
        on({ id: "finish", when: "measure.ok" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps,
      timeoutMs: WINDOW_MS,
      action: "tool.measure",
      contract: {
        scope: "cleanup",
        proof: "measure.ok",
        limit: 2,
        effects: { "tool.measure": { input: {}, outcomes: { "measure.ok": {} } } },
      },
    },
  );
}

test(
  "an exited terminal retains its proof while another member is draining across restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const id = "cleanup";
    const interrupted = Promise.allSettled([daemon.host.programs.run(launch(id, terminalPlan(home)))]);
    await applied(home, "release");
    const before = await snapshot(daemon, id);
    const exit = before.cut.finalizers?.[1];
    expect(exit).toMatchObject({ status: "drained", receipt: { fields: { exitCode: 0 } } });
    const reopened = await session.restart();
    await interrupted;
    await Bun.write(`${home}/resume`, "finish");
    await reopened.host.programs.recover({ id }, { timeoutMs: LIMIT_MS });
    const after = await snapshot(reopened, id);
    expect(after.endpoint.fault).toBeUndefined();
    expect(after.cut.finalizers?.[1]).toEqual(exit);
    expect(after.cut).toMatchObject({ disposition: "success", cleanup: "proven" });
    expect(await applications(home, "release")).toHaveLength(1);
    expect(await reopened.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(after.cut)));
  },
  LIMIT_MS,
);

test(
  "cancellation survives loss of the writer between application and receipt",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const id = "cancelled";
    const { programs } = daemon.host;
    const running = programs.run(launch(id, setup(home, "measure")));
    await applied(home, "measure");
    const original = await snapshot(daemon, id);
    const interrupted = Promise.allSettled([running, programs.cancel({ id })]);
    await observed(daemon, id, "invalidated");
    const writer = await session.restart();
    await interrupted;
    await Bun.write(`${home}/resume`, "return");
    await writer.host.programs.recover({ id }, { timeoutMs: LIMIT_MS });
    const settled = await snapshot(writer, id);
    expect(settled.cut).toMatchObject({ invalidated: "cancelled", cleanup: "proven" });
    expect(settled.history.entries.filter(({ input }) => input.kind === "lateReceipt")).toMatchObject([
      { input: { receipt: { request: original.cut.request, outcome: "measure.ok" } } },
    ]);
    await writer.host.programs.cancel({ id });
    expect((await snapshot(writer, id)).history).toEqual(settled.history);
    expect(await applications(home, "measure")).toHaveLength(1);
    expect(await applications(home, "grade")).toHaveLength(0);
    expect(await writer.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(settled.cut)));
  },
  LIMIT_MS,
);
