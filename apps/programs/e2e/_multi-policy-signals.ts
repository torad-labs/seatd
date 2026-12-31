import { type Controller, cap, on, program, reduce } from "@seatd/program";
import { compileProgram, type Policy, type ProgramPlan } from "@seatd/program/reactions";
import { MULTI_POLICY_PEER } from "./_multi-policy-peer.ts";

const MULTI_LIMIT = 8;
const MULTI_TIMEOUT_MS = 30_000;
const SERVICE_QUEUE = 4;

interface MultiPolicyFixture {
  readonly plan: ProgramPlan;
  stopHttpServer(): void;
}

function stopServerQuietly(server: ReturnType<typeof Bun.serve>): void {
  void server.stop(true).catch(reportError);
}

function makeMultiWorkerBinding(home: string): ReturnType<typeof cap.program> {
  return cap.program("worker", {
    cmd: [process.execPath, MULTI_POLICY_PEER, "worker"],
    cwd: home,
    io: "jsonl",
    actions: {
      prepare: { input: {}, outcomes: { prepared: { ready: "boolean", complexity: "string" } } },
      analyze: { input: { mode: "string" }, outcomes: { analyzed: { verified: "boolean", risk: "string" } } },
      executeFast: {
        input: {},
        outcomes: { executed: { shouldShip: "boolean", subject: "string", code: "string", suite: "string" } },
      },
      executeThorough: {
        input: {},
        outcomes: { executed: { shouldShip: "boolean", subject: "string", code: "string", suite: "string" } },
      },
      ship: {
        input: {},
        outcomes: {
          shipped: {
            subject: "string",
            code: "string",
            suite: "string",
            inputTokens: "number",
            outputTokens: "number",
          },
        },
      },
      hold: { input: {}, outcomes: { held: {} } },
    },
    signals: [
      {
        on: "executed",
        issuer: "worker",
        suite: "e2e@1",
        label: "exec@1",
        translate: { pass: "pass", fail: "fail" },
        values: { pass: 1, fail: 0 },
        credit: { via: "operation.decision", role: "router", policy: "isolated@1" },
      },
      {
        on: "shipped",
        issuer: "worker",
        suite: "e2e@1",
        label: "ship@1",
        translate: { pass: "pass", fail: "fail" },
        values: { pass: 1, fail: 0 },
        credit: { via: "operation.decision", role: "auditor", policy: "isolated@1" },
      },
    ],
  });
}

function makeMultiPolicies(home: string, httpPort: number): readonly Policy[] {
  return [
    {
      rule: "planStrategy",
      role: "planner",
      checkpoint: "planner-ckpt-1",
      visible: ["complexity"],
      limit: 1,
      mode: "model",
      runner: { kind: "capability", cap: "jevSvc" },
    },
    {
      rule: "routeExecution",
      role: "router",
      checkpoint: "router-ckpt-2",
      visible: ["risk"],
      limit: 1,
      mode: "model",
      runner: { kind: "http", url: `http://127.0.0.1:${httpPort}/decide` },
    },
    {
      rule: "shadowGate",
      role: "auditor",
      checkpoint: "auditor-shadow-1",
      visible: ["shouldShip"],
      limit: 1,
      mode: "shadow",
      runner: { kind: "jsonl", cmd: [process.execPath, MULTI_POLICY_PEER, "shadow-auditor"], cwd: home },
    },
  ];
}

function multiPolicyRules(): readonly Controller[] {
  return [
    on({ id: "begin", when: "program.started" }, ({ request }) => request("worker.prepare", {})),
    on({ id: "planStrategy", when: "prepared", chooses: ["strategy"] }, ({ chooseMenu, request }) =>
      chooseMenu("strategy", {
        context: ["complexity"],
        options: {
          quick: request("worker.analyze", { mode: "quickMode" }),
          deep: request("worker.analyze", { mode: "deepMode" }),
        },
      }),
    ),
    on({ id: "routeExecution", when: "analyzed", chooses: ["execRoute"] }, ({ chooseMenu, request }) =>
      chooseMenu("execRoute", {
        context: ["risk"],
        options: {
          fast: request("worker.executeFast", {}),
          thorough: request("worker.executeThorough", {}),
        },
      }),
    ),
    on({ id: "shadowGate", when: "executed" }, ({ choose, request }) =>
      choose("shouldShip", { yes: request("worker.ship", {}), no: request("worker.hold", {}) }),
    ),
    on({ id: "failedHold", when: "held" }, ({ stop }) => stop("failure")),
    on({ id: "done", when: "shipped" }, ({ stop }) => stop("success")),
  ];
}

function buildMultiPolicyRunnerFixture(home: string): MultiPolicyFixture {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const menu: { readonly options: readonly string[]; readonly checkpoint: string } = await req.json();
      let chosen = menu.options[0] ?? "fast";
      if (menu.options.includes("thorough")) {
        chosen = "thorough";
      }
      return Response.json({ option: chosen, servedCheckpoint: menu.checkpoint });
    },
  });
  const worker = makeMultiWorkerBinding(home);
  const jevService = cap.service("jevSvc", {
    access: "shared",
    cmd: [process.execPath, MULTI_POLICY_PEER, "jev-service"],
    cwd: home,
    io: "jsonl",
    revision: "jev-v1",
    capacity: 2,
    queue: SERVICE_QUEUE,
    actions: { decide: { input: {}, outcomes: { decided: { option: "string" } } } },
  });
  const plan = compileProgram(
    program({
      name: "multi-policy-pipeline",
      caps: [worker, jevService],
      limit: MULTI_LIMIT,
      timeoutMs: MULTI_TIMEOUT_MS,
      policies: makeMultiPolicies(home, server.port ?? 0),
      initial: { complexity: "", risk: "", shouldShip: true, deepMode: "deep", quickMode: "quick" },
      reducers: [
        reduce({ id: "onPrepared", when: "prepared" }, { complexity: "complexity" }),
        reduce({ id: "onAnalyzed", when: "analyzed" }, { risk: "risk" }),
        reduce({ id: "onExecuted", when: "executed" }, { shouldShip: "shouldShip" }),
      ],
      rules: multiPolicyRules(),
    }),
  );
  return {
    plan,
    stopHttpServer(): void {
      stopServerQuietly(server);
    },
  };
}

export { buildMultiPolicyRunnerFixture };
