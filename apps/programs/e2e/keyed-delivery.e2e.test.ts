import { expect, test } from "bun:test";
import { cap, type ServiceCapability, scope } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { pendingDispatches } from "../src/composition/displaced-requests.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { heldService } from "./_held-service.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applications, applied, launch, setup } from "./_settlement.ts";

const timeoutMs = 60_000;
const cleanupMs = 30_000;
const expectedMeasurements = 4;
const graded = "Graded";
const provider = "reviews";

function preview(home: string): ProgramPlan {
  const { caps = [] } = setup(home, "none");
  const scopes = [
    scope.keyed("changes", { keyField: "branch", policy: "replace-by-key", events: ["revision", "finish"] }),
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
        on({ id: "wait", when: "measure.ok" }, ({ awakeable, stop }) =>
          awakeable("revision", { deadlineMs: timeoutMs, onExpire: stop("failure") }),
        ),
        on({ id: "build", when: "revision" }, ({ request }) => request("tool.measure", {})),
        on({ id: "verify", when: "finish" }, ({ request }) => request("tool.grade", {})),
        on({ id: "end", when: "grade.ok" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "tool.measure",
      timeoutMs,
      caps,
      contract: {
        scope: "review",
        limit: 8,
        proof: "grade.ok",
        awakeables: { revision: { branch: "string", head: "string" } },
        emits: { finish: { branch: "string", head: "string" } },
        effects: {
          "tool.measure": { input: {}, outcomes: { "measure.ok": {} } },
          "tool.grade": { input: {}, outcomes: { "grade.ok": {} } },
        },
      },
    },
  );
}

test(
  "a branch accepts distinct source events, including equal payloads; only a redelivery is suppressed",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const id = "preview";
    const { programs } = daemon.host;
    const key = "release";
    const first = {
      id,
      scope: "changes",
      key,
      event: "revision",
      eventId: "source-1",
      payload: { branch: key, head: "a" },
    };
    const second = { ...first, eventId: "source-2", payload: { branch: key, head: "b" } };
    await programs.run(launch(id, preview(home)));
    await programs.keyed(first);
    await programs.keyed(second);
    const prior = await snapshot(daemon, id);
    const writer = await session.restart();
    const client = writer.host.programs;
    await client.keyed(first);
    await expect(client.keyed({ ...first, payload: second.payload })).rejects.toThrow("Conflicting");
    await expect(client.keyed({ ...first, event: "finish" })).rejects.toThrow("Conflicting");
    expect((await snapshot(writer, id)).history).toEqual(prior.history);
    await client.keyed({ ...second, eventId: "source-3" });
    const finish = { ...second, event: "finish", eventId: "source-4" };
    await client.keyed(finish);
    await client.keyed(finish);
    expect(await applications(home, "measure")).toHaveLength(expectedMeasurements);
    expect(await applications(home, "grade")).toHaveLength(1);
    const { cut } = await snapshot(writer, id);
    expect(cut.disposition).toBe("success");
    expect(await writer.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(cut)));
  },
  LIMIT_MS,
);

function heldClient(home: string): ServiceCapability {
  return cap.service("client", {
    serviceId: provider,
    mode: "shared-service",
    revision: "stable",
    capacity: 1,
    queue: 2,
    snapshot: "stable",
    namespace: "review",
    actions: ["grade"],
    endpoint: {
      template: {
        id: provider,
        workspace: "shared",
        cwd: home,
        argv: [process.execPath, heldService, home],
        adapter: "jsonl",
        io: "jsonl",
      },
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      actions: ["grade"],
      cleanupMs,
    },
  });
}

function shared(home: string): ProgramPlan {
  const caps = [heldClient(home)];
  return compileProgram(
    program({
      name: "review",
      caps,
      initial: {},
      reducers: [],
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("client.grade", {})),
        on({ id: "finish", when: graded }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps,
      timeoutMs,
      action: "client.grade",
      contract: {
        scope: "review",
        limit: 1,
        proof: graded,
        effects: { "client.grade": { input: {}, outcomes: { [graded]: {} } } },
      },
    },
  );
}

test(
  "queued and sent cancellations leave a held shared provider available to its next client",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const { programs } = daemon.host;
    const plan = shared(home);
    const id = "worker";
    const active = programs.run(launch(id, plan), { timeoutMs: LIMIT_MS });
    await applied(home, "grade");
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const rows = new Endpoints(store);
    const saved = rows.readServiceEndpoint(provider);
    const queued = Promise.allSettled([programs.run(launch("queued", plan), { timeoutMs: LIMIT_MS })]);
    await changed(root, { deadline: Date.now() + timeoutMs, signal: new AbortController().signal }, () =>
      Promise.resolve(rows.listServiceTickets(provider).find((ticket) => ticket.state === "queued")),
    );
    await programs.cancel({ id: "queued" });
    await queued;
    expect(rows.listServiceTickets(provider)).toMatchObject([{ state: "active" }]);
    await programs.cancel({ id });
    await active;
    const { cut, history, endpoint } = await snapshot(daemon, id);
    expect(endpoint.fault).toBeUndefined();
    expect(cut).toMatchObject({ invalidated: "cancelled", cleanup: "proven" });
    expect([...pendingDispatches(history.entries)]).toEqual([cut.cause]);
    expect(rows.listServiceTickets(provider)).toEqual([]);
    expect(rows.readServiceEndpoint(provider)).toEqual(saved);
    await Bun.write(`${home}/resume`, "answer");
    expect(await programs.run(launch("sibling", plan))).toMatchObject({ cut: { disposition: "success" } });
    expect(rows.readServiceEndpoint(provider)).toEqual(saved);
    expect(await applications(home, "grade")).toHaveLength(2);
    const writer = await session.restart();
    expect(await writer.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(cut)));
    expect(await applications(home, "grade")).toHaveLength(2);
  },
  LIMIT_MS,
);

function replaceable(home: string): ProgramPlan {
  const caps = [...(setup(home, "none").caps ?? []), heldClient(home)];
  const scopes = [
    scope.keyed("changes", { keyField: "branch", policy: "replace-by-key", events: ["review", "finish"] }),
  ];
  return compileProgram(
    program({
      name: "replace",
      initial: {},
      reducers: [],
      caps,
      scopes,
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) => request("tool.measure", {})),
        on({ id: "wait", when: "measure.ok" }, ({ awakeable, stop }) =>
          awakeable("review", { deadlineMs: timeoutMs, onExpire: stop("failure") }),
        ),
        on({ id: "old", when: "review" }, ({ request }) => request("client.grade", {})),
        on({ id: "obsolete", when: graded }, ({ stop }) => stop("failure")),
        on({ id: "new", when: "finish" }, ({ request }) => request("tool.grade", {})),
        on({ id: "done", when: "grade.ok" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "tool.measure",
      caps,
      timeoutMs,
      contract: {
        scope: "review",
        limit: 4,
        proof: "grade.ok",
        awakeables: { review: { branch: "string" } },
        emits: { finish: { branch: "string" } },
        effects: {
          "tool.measure": { input: {}, outcomes: { "measure.ok": {} } },
          "client.grade": { input: {}, outcomes: { [graded]: {} } },
          "tool.grade": { input: {}, outcomes: { "grade.ok": {} } },
        },
      },
    },
  );
}

test(
  "replacement advances before the superseded provider releases its reply",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const { programs } = daemon.host;
    const id = "replace";
    await programs.run(launch(id, replaceable(home)));
    const old = { id, scope: "changes", event: "review", key: "one", payload: { branch: "one" } };
    const pending = programs.keyed(old);
    await applied(home, "grade");
    try {
      const deadline = 10_000;
      const current = await snapshot(daemon, id);
      await programs.keyed({ ...old, eventId: "same-branch" }, { timeoutMs: deadline });
      const queued = await snapshot(daemon, id);
      expect(queued.cut.request).toEqual(current.cut.request);
      expect(queued.cut.phase).toBe("sent");
      expect(queued.cut.queuedKeyed).toMatchObject([{ eventId: "same-branch", key: old.key }]);
      await programs.keyed(
        { ...old, event: "finish", key: "two", payload: { branch: "two" } },
        { timeoutMs: deadline },
      );
      await pending;
      const result = await snapshot(daemon, id);
      expect(result.cut.disposition).toBe("success");
      expect(result.cut.receipt?.request.action).toBe("tool.grade");
      expect(await applications(home, "grade")).toHaveLength(2);
      await programs.keyed({ ...old, event: "finish", key: "two", payload: { branch: "two" } });
      expect((await snapshot(daemon, id)).history).toEqual(result.history);
    } finally {
      await Bun.write(`${home}/resume`, "release");
    }
  },
  LIMIT_MS,
);
