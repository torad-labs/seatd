import { cap, on, program, reduce, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { cli, snapshot } from "./_program-session.ts";

const DIRECT_TIMEOUT_MS = 20_000;
const DIRECT_CLEANUP_MS = 250;
const POLL_MS = 20;
const WAIT_DEADLINE_MS = 20_000;
const STILL_WAITING_CHECK_MS = 120;

async function writeDirectGatedToolScript(home: string): Promise<string> {
  const script = `${home}/direct-gated-tool.js`;
  await Bun.write(
    script,
    [
      "let isClosing = false;",
      "const gateFile = process.argv[2];",
      "const onStop = async () => {",
      "  if (isClosing) return;",
      "  isClosing = true;",
      "  while (!(await Bun.file(gateFile).exists())) { await Bun.sleep(15); }",
      "  process.exit(0);",
      "};",
      "process.on('SIGTERM', () => { void onStop(); });",
      "process.on('SIGHUP', () => { void onStop(); });",
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  const out = { id: msg.id, outcome: 'worked', fields: { answer: 42 } };",
      "  await Bun.stdout.write(JSON.stringify(out) + '\\n');",
      "}",
    ].join("\n"),
  );
  return script;
}

async function buildDirectDeferredPlanFile(home: string, gateFile: string): Promise<string> {
  const script = await writeDirectGatedToolScript(home);
  const tool = cap.program("tool", {
    cmd: [process.execPath, script, gateFile],
    cwd: home,
    io: "jsonl",
    workspace: "isolated",
    cleanupMs: DIRECT_CLEANUP_MS,
    actions: { work: { input: { tag: "string" }, outcomes: { worked: { answer: "number" } } } },
  });
  const plan: ProgramPlan = compileProgram(
    program({
      name: "direct-deferred-cleanup",
      caps: [tool],
      initial: { answer: 0 },
      reducers: [reduce({ id: "save", when: "worked" }, { answer: "answer" })],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) =>
          request("tool.work", {}, { payload: { tag: expr.lit("direct") } }),
        ),
        on({ id: "done", when: "worked" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "tool.work",
      timeoutMs: DIRECT_TIMEOUT_MS,
      caps: [tool.declaration],
      contract: spec({
        scope: "direct-deferred-cleanup",
        limit: 2,
        proof: "worked",
        effects: {
          "tool.work": { cap: "tool", input: { tag: "string" }, outcomes: { worked: { answer: "number" } } },
        },
      }),
    },
  );
  const planPath = `${home}/direct-deferred.plan.json`;
  await Bun.write(planPath, JSON.stringify(plan));
  return planPath;
}

async function waitForDeferredSettlingStatus(daemon: PlainDaemon, runId: string): Promise<unknown> {
  const { root } = daemon.place;
  const deadline = Date.now() + WAIT_DEADLINE_MS;
  async function poll(): Promise<unknown> {
    let isDeferredNow = false;
    {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const row = new Endpoints(store).read(runId);
      isDeferredNow = row?.settled === true && row.isRetiring === true;
    }
    if (isDeferredNow) {
      return await cli(daemon.place, "inspect", runId);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${runId} to enter deferred retirement`);
    }
    await Bun.sleep(POLL_MS);
    return await poll();
  }
  return await poll();
}

function hasPendingDispositionField(result: unknown): boolean {
  if (typeof result !== "object" || result === null || !("cut" in result)) {
    return false;
  }
  const { cut } = result;
  return (
    typeof cut === "object" &&
    cut !== null &&
    "pendingDisposition" in cut &&
    cut.pendingDisposition !== undefined
  );
}

interface DirectDeferredCallerVerdict {
  readonly inspectWhileRetiring: unknown;
  readonly isCliResolvedWhileSettling: boolean;
  readonly isReconcileResolvedWhileSettling: boolean;
  readonly cliResult: unknown;
  readonly reconcileResult: unknown;
  readonly hasCliPendingDisposition: boolean;
  readonly finalInspect: unknown;
  readonly isFinalEndpointRetired: boolean;
}

async function runDirectCallerDeferredRetirementProbe(
  daemon: PlainDaemon,
): Promise<DirectDeferredCallerVerdict> {
  const { home } = daemon.place;
  const gateFile = `${home}/allow-direct-exit`;
  const planPath = await buildDirectDeferredPlanFile(home, gateFile);
  const runId = "direct-deferred";

  let isCliDone = false;
  const cliPromise = cli(daemon.place, "run", planPath, "direct-subject", "--id", runId).finally(() => {
    isCliDone = true;
  });

  const inspectWhileRetiring = await waitForDeferredSettlingStatus(daemon, runId);
  let isReconcileDone = false;
  const reconcilePromise = daemon.host.programs.reconcile({ id: runId }).finally(() => {
    isReconcileDone = true;
  });

  await Bun.sleep(STILL_WAITING_CHECK_MS);
  const isCliResolvedWhileSettling = isCliDone;
  const isReconcileResolvedWhileSettling = isReconcileDone;

  await Bun.write(gateFile, "exit");
  const [cliResult, reconcileResult] = await Promise.all([cliPromise, reconcilePromise]);
  const finalSnap = await snapshot(daemon, runId);

  return {
    inspectWhileRetiring,
    isCliResolvedWhileSettling,
    isReconcileResolvedWhileSettling,
    cliResult,
    reconcileResult,
    hasCliPendingDisposition: hasPendingDispositionField(cliResult),
    finalInspect: await cli(daemon.place, "inspect", runId),
    isFinalEndpointRetired:
      finalSnap.endpoint.isRetired === true && finalSnap.endpoint.isRetiring === undefined,
  };
}

export { runDirectCallerDeferredRetirementProbe };
