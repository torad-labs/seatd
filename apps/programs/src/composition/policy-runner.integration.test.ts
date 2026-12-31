import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/program/program";
import { type CheckObjective, compileProgram, type Policy } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Choices } from "../adapters/sqlite/choices.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { client } from "../control/client.adapter.ts";
import type { Cut, Request as ProgramRequest } from "../run/reactions.types.ts";

const CONTRACT_LIMIT = 8;
const TIMEOUT_MS = 60_000;

const dualSource = program({
  name: "dual-choice",
  initial: { tier: "alpha", urgent: false, modeA: "a", modeB: "b" },
  reducers: [
    reduce({ id: "onScan", when: "scanned" }, { tier: "tier" }),
    reduce({ id: "onPrep", when: "prepared" }, { urgent: "urgent" }),
  ],
  rules: [
    on({ id: "begin", when: "program.started" }, ({ request }) => request("scan", {})),
    on({ id: "pickRoute", when: "scanned", chooses: ["routeMenu"] }, ({ chooseMenu, request }) =>
      chooseMenu("routeMenu", {
        context: ["tier"],
        options: {
          alpha: request("prepare", { kind: "modeA" }),
          beta: request("prepare", { kind: "modeB" }),
        },
      }),
    ),
    on({ id: "confirmShip", when: "prepared" }, ({ choose, request }) =>
      choose("urgent", { yes: request("ship", {}), no: request("scan", {}) }),
    ),
    on({ id: "done", when: "shipped" }, ({ stop }) => stop("success")),
  ],
});

const contract = {
  scope: "dual",
  proof: "shipped",
  limit: CONTRACT_LIMIT,
  effects: {
    scan: { input: {}, outcomes: { scanned: { tier: "string" } } },
    prepare: { input: { kind: "string" }, outcomes: { prepared: { urgent: "boolean" } } },
    ship: { input: {}, outcomes: { shipped: {} } },
  },
} as const;

function stopHttpQuietly(server: ReturnType<typeof Bun.serve>): void {
  void server.stop(true).catch(reportError);
}

function startChatModelServer(): Disposable & { readonly url: string } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const body: {
        readonly menu?: { readonly checkpoint?: string; readonly context?: { readonly tier?: string } };
      } = await req.json();
      let pick = "alpha";
      if (body.menu?.context?.tier === "beta") {
        pick = "beta";
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ option: pick }) } }],
        servedCheckpoint: body.menu?.checkpoint,
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port ?? 0}/v1/chat/completions`,
    [Symbol.dispose](): void {
      stopHttpQuietly(server);
    },
  };
}

function makeDualPolicies(httpUrl: string): readonly Policy[] {
  return [
    {
      rule: "pickRoute",
      role: "planner",
      checkpoint: "planner-v1",
      visible: ["tier"],
      limit: 2,
      mode: "model",
      runner: { kind: "http", url: httpUrl, model: "jev-mini" },
      overrides: [
        {
          fromChoice: 2,
          mode: "model",
          checkpoint: "planner-v2",
          runner: { kind: "http", url: httpUrl, model: "jev-mini" },
        },
      ],
    },
    {
      rule: "confirmShip",
      role: "operator",
      checkpoint: "operator-v1",
      visible: ["urgent"],
      limit: 1,
      mode: "control",
    },
  ];
}

async function sendReceipt(
  rootDir: string,
  runId: string,
  options: {
    readonly request: ProgramRequest;
    readonly outcome: string;
    readonly fields: Record<string, string | boolean>;
  },
): Promise<{ readonly cut: Cut; readonly dispatch?: ProgramRequest }> {
  const receiptPath = `${rootDir}/receipt-${crypto.randomUUID()}.json`;
  await Bun.write(
    receiptPath,
    JSON.stringify({
      request: options.request,
      application: `app-${crypto.randomUUID()}`,
      outcome: options.outcome,
      fields: options.fields,
    }),
  );
  const reply = await client(["--program-root", rootDir, "receipt", runId, receiptPath]);
  return JSON.parse(JSON.stringify(reply));
}

function submitOperatorChoice(
  rootDir: string,
  runId: string,
  options: { readonly actor: string; readonly option: string },
): void {
  using store = new WorkflowStore(`${rootDir}/workflows.sqlite`);
  const choices = new Choices(store);
  const menu = JSON.parse(JSON.stringify(choices.submit({ id: runId, action: "menu" }, "host").reply));
  choices.submit(
    {
      id: runId,
      action: "select",
      selection: {
        run: runId,
        decision: menu.decision,
        revision: menu.revision,
        checkpoint: menu.checkpoint,
        option: options.option,
      },
    },
    options.actor,
  );
}

async function startDualRun(
  rootDir: string,
  options: { readonly httpUrl: string; readonly runId: string },
): Promise<{ readonly cut: Cut; readonly dispatch: ProgramRequest }> {
  const policies = makeDualPolicies(options.httpUrl);
  const objective: CheckObjective = { action: "scan", timeoutMs: TIMEOUT_MS, contract, policies };
  const plan = compileProgram(dualSource, objective);
  const planPath = `${rootDir}/plan.json`;
  const specPath = `${rootDir}/spec.json`;
  await Bun.write(planPath, JSON.stringify(plan));
  await Bun.write(specPath, JSON.stringify(objective));
  const raw = await client([
    "--program-root",
    rootDir,
    "run",
    planPath,
    "lot-1",
    "--spec",
    specPath,
    "--id",
    options.runId,
  ]);
  return JSON.parse(JSON.stringify(raw));
}

test("drives multi-policy HTTP model overrides, role isolation, duplicate fence, and per-rule exhaustion", async () => {
  using dir = replayDirectory();
  using chatServer = startChatModelServer();
  const started = await startDualRun(dir.path, { httpUrl: chatServer.url, runId: "r1" });
  const afterFirstScan = await sendReceipt(dir.path, "r1", {
    request: started.dispatch,
    outcome: "scanned",
    fields: { tier: "beta" },
  });
  expect(afterFirstScan.cut.policyChoices).toEqual({ pickRoute: 1 });
  expect(afterFirstScan.cut.selection).toMatchObject({
    decision: "pickRoute",
    checkpoint: "planner-v1",
    option: "beta",
  });
  if (!afterFirstScan.dispatch) {
    throw new Error("Expected prepare dispatch after auto HTTP model selection");
  }

  const atOperatorMenu = await sendReceipt(dir.path, "r1", {
    request: afterFirstScan.dispatch,
    outcome: "prepared",
    fields: { urgent: false },
  });
  expect(atOperatorMenu.cut.phase).toBe("choosing");
  expect(atOperatorMenu.cut.policyChoices).toEqual({ pickRoute: 1, confirmShip: 1 });
  expect(() => submitOperatorChoice(dir.path, "r1", { actor: "planner", option: "no" })).toThrow(
    "Invalid policy selection",
  );
  submitOperatorChoice(dir.path, "r1", { actor: "operator", option: "no" });
  expect(() => submitOperatorChoice(dir.path, "r1", { actor: "operator", option: "yes" })).toThrow();

  const resumed: { readonly dispatch: ProgramRequest } = JSON.parse(
    JSON.stringify(await client(["--program-root", dir.path, "recover", "r1"])),
  );
  const afterSecondScan = await sendReceipt(dir.path, "r1", {
    request: resumed.dispatch,
    outcome: "scanned",
    fields: { tier: "alpha" },
  });
  expect(afterSecondScan.cut.selection).toMatchObject({
    decision: "pickRoute",
    checkpoint: "planner-v2",
    option: "alpha",
  });
  expect(afterSecondScan.cut.policyChoices).toEqual({ pickRoute: 2, confirmShip: 1 });
  if (!afterSecondScan.dispatch) {
    throw new Error("Expected second prepare dispatch");
  }

  const exhausted = await sendReceipt(dir.path, "r1", {
    request: afterSecondScan.dispatch,
    outcome: "prepared",
    fields: { urgent: true },
  });
  expect(exhausted.cut).toMatchObject({ phase: "closed", disposition: "exhausted" });
});
