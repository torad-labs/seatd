import { expect, test } from "bun:test";
import { type Capability, cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import { type CheckObjective, compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { fixture, KEY, PORT, send } from "./_attachment.ts";
import { writer } from "./_batch.ts";
import { PEER } from "./_cluster-capabilities.ts";

const CHILD_MS = 20_000;
const ROOT_MS = 60_000;
const CLEANUP_MS = 5000;
const GRANTS = { grants: [{ target: "catalog", mode: "observe", relation: "granted" }] } as const;

function capabilities(home: string): Capability[] {
  const client = cap.service("build", {
    serviceId: "compiler",
    mode: "shared-service",
    revision: "stable",
    capacity: 2,
    queue: 2,
    actions: ["compile"],
    endpoint: {
      template: {
        id: "compiler",
        workspace: "shared",
        cwd: home,
        argv: [process.execPath, PEER, "builds-proc", `${home}/build.log`],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER, "builds-adapter"] }),
      },
      actions: ["compile"],
      catalog: { adapter: "gate1-builds", revision: "1" },
      cleanupMs: CLEANUP_MS,
    },
  });
  const checker = cap.endpoint("checker", {
    kind: "pipe-tool",
    mode: "partitioned",
    dependsOn: ["build"],
    endpoint: {
      template: {
        id: "checker",
        workspace: "shared",
        cwd: home,
        realmPolicy: GRANTS,
        argv: [process.execPath, PEER, "checker-proc", `${home}/verify.log`],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER, "checker-adapter"] }),
      },
      actions: ["verify"],
      catalog: { adapter: "gate1-checker", revision: "1" },
      cleanupMs: CLEANUP_MS,
    },
  });
  return [client, checker];
}

const buildContract = spec({
  scope: "build-unit",
  proof: "checker.verified",
  limit: 2,
  effects: {
    "build.compile": { input: {}, outcomes: { "build.compiled": {} } },
    "checker.verify": { input: {}, outcomes: { "checker.verified": {} } },
  },
});

function extension(child?: ReactionPlan): Pick<CheckObjective, "requires" | "extension"> {
  if (!child) {
    return {};
  }
  return {
    requires: [{ id: PORT, producer: PORT, generation: 1, after: [] }],
    extension: {
      maxDepth: 1,
      maxChildren: 1,
      maxActions: 2,
      maxProposals: 2,
      ports: [
        {
          id: PORT,
          actions: ["build.compile", "checker.verify"],
          reserveMs: CLEANUP_MS,
          child: child.objective,
          realmPolicy: GRANTS,
        },
      ],
    },
  };
}

function unit(
  home: string,
  child?: ReactionPlan,
  mode: "autonomous" | "service" = "autonomous",
): ReactionPlan {
  let timeoutMs = CHILD_MS;
  let name = "inner";
  if (child) {
    timeoutMs = ROOT_MS;
    name = "outer";
  }
  const caps = capabilities(home);
  const clusters = [
    {
      name: "build-unit",
      caps: ["build", "checker"],
      wires: [],
      drainOrder: ["checker", "build"],
      budget: { maxActions: 2, timeoutMs },
    },
  ];
  const objective: CheckObjective = {
    action: "build.compile",
    timeoutMs,
    caps,
    clusters,
    realmPolicy: GRANTS,
    mode,
    ...extension(child),
    contract: buildContract,
  };
  return compileProgram(
    program({
      name,
      caps,
      clusters,
      initial: {},
      reducers: [],
      rules: [
        on({ id: "build", when: "program.started" }, ({ request }) => request("build.compile", {})),
        on({ id: "inspect", when: "build.compiled" }, ({ request }) => request("checker.verify", {})),
        on({ id: "done", when: "checker.verified" }, ({ stop }) => stop("success")),
      ],
    }),
    objective,
  );
}

test(
  "nested managed clusters share one provider across writer recovery and release only their tickets",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    const child = unit(home);
    const parent = unit(home, child);
    const start = { action: "run", plan: parent, objective: parent.objective, subject: "revision" };
    const attach = { action: "attach", ...KEY, revision: 0, child };
    {
      using _first = writer(root);
      expect(await send(daemon, start)).toMatchObject({ ok: true, reply: { cut: { phase: "waiting" } } });
      expect(await send(daemon, attach)).toMatchObject({ ok: true, reply: { state: "attached" } });
    }
    using _second = writer(root);
    using db = new WorkflowStore(`${root}/workflows.sqlite`);
    const rows = new Endpoints(db);
    const provider = rows.readServiceEndpoint("compiler");
    expect(provider?.live.seat).toBeTruthy();
    const trigger = { action: "trigger", ...KEY, epoch: 1 };
    const result = await send(daemon, trigger);
    expect(result).toMatchObject({ ok: true, reply: { state: "returned" } });
    expect(await send(daemon, trigger)).toEqual(result);
    expect(await send(daemon, { action: "show" })).toMatchObject({
      reply: { cut: { disposition: "success" } },
    });
    expect(rows.listServiceTickets("compiler")).toEqual([]);
    expect(rows.readServiceEndpoint("compiler")).toEqual(provider);
    const service = unit(home, child, "service");
    expect(
      await send(daemon, { ...start, plan: service, objective: service.objective, id: "cancel-me" }),
    ).toMatchObject({ ok: true, reply: { status: "ready", cut: { deadline: Number.MAX_SAFE_INTEGER } } });
    expect(await send(daemon, { ...attach, id: "cancel-me" })).toMatchObject({ ok: true });
    expect(await send(daemon, { action: "cancel", id: "cancel-me" })).toMatchObject({ ok: true });
    expect(await send(daemon, { ...trigger, id: "cancel-me" })).toMatchObject({ ok: false });
    expect(rows.listServiceTickets("compiler")).toEqual([]);
    expect(rows.readServiceEndpoint("compiler")).toEqual(provider);
  },
  ROOT_MS,
);
