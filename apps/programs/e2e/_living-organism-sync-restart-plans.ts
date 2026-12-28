import { cap, on, program, reduce, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import {
  type Batch,
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
} from "@seatd/program/reactions";

const ROOT_TIMEOUT_MS = 60_000;
const CHILD_TIMEOUT_MS = 30_000;
const CLEANUP_MS = 5000;
const RESERVE_MS = 500;

async function writeGatedWorkerScript(home: string): Promise<string> {
  const script = `${home}/gated-subprogram-worker.js`;
  await Bun.write(
    script,
    [
      "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
      "const [gateDir, role = 'worker'] = process.argv.slice(2);",
      "if (role === 'slow-service') {",
      "  const hold = () => { setTimeout(() => process.exit(0), 1200); };",
      "  process.on('SIGTERM', hold);",
      "  process.on('SIGHUP', hold);",
      "}",
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  if (role === 'slow-service') {",
      "    appendFileSync(gateDir + '/invocations.log', 'svc\\n');",
      "    const fields = { answer: 'done:svc' };",
      "    const svcReply = { id: msg.id, served: 'v1', outcome: 'computed', fields };",
      "    await Bun.stdout.write(JSON.stringify(svcReply) + '\\n');",
      "    continue;",
      "  }",
      "  const tag = String(msg.arguments?.tag ?? 'default');",
      "  appendFileSync(gateDir + '/invocations.log', tag + '\\n');",
      "  writeFileSync(gateDir + '/started-' + tag + '.flag', '1');",
      "  while (!existsSync(gateDir + '/release.flag')) { await Bun.sleep(15); }",
      "  const reply = { id: msg.id, outcome: 'computed', fields: { answer: 'done:' + tag } };",
      "  await Bun.stdout.write(JSON.stringify(reply) + '\\n');",
      "}",
    ].join("\n"),
  );
  return script;
}

function buildGatedChildPlan(
  home: string,
  options: { readonly script: string; readonly gateDir: string },
): ProgramPlan {
  const worker = cap.program("worker", {
    cmd: [process.execPath, options.script, options.gateDir, "worker"],
    cwd: home,
    io: "jsonl",
    workspace: "isolated",
    actions: { compute: { input: { tag: "string" }, outcomes: { computed: { answer: "string" } } } },
  });
  return compileProgram(
    program({
      name: "gated-sync-child",
      caps: [worker],
      initial: { subjectTag: "" },
      reducers: [reduce({ id: "capture-subject", when: "program.started" }, { subjectTag: "subject" })],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) =>
          request("worker.compute", { tag: "subjectTag" }),
        ),
        on({ id: "done", when: "computed" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "worker.compute",
      timeoutMs: CHILD_TIMEOUT_MS,
      caps: [worker.declaration],
      contract: spec({
        scope: "gated-sync-child",
        limit: 2,
        proof: "computed",
        effects: {
          "worker.compute": {
            cap: "worker",
            input: { tag: "string" },
            outcomes: { computed: { answer: "string" } },
          },
        },
      }),
    },
  );
}

function buildSlowServiceChildPlan(
  home: string,
  options: { readonly script: string; readonly gateDir: string },
): ProgramPlan {
  const slowSvc = cap.service("slow-finish-svc", {
    access: "shared",
    revision: "v1",
    capacity: 2,
    queue: 4,
    cleanupMs: CLEANUP_MS,
    cmd: [process.execPath, options.script, options.gateDir, "slow-service"],
    cwd: home,
    io: "jsonl",
    actions: { compute: { input: {}, outcomes: { computed: { answer: "string" } } } },
  });
  const svcClient = slowSvc.client("svc", { use: ["compute"], namespace: "s", snapshot: "v1" });
  return compileProgram(
    program({
      name: "finished-sync-child",
      caps: [svcClient],
      initial: {},
      reducers: [],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) => request("svc.compute", {})),
        on({ id: "done", when: "computed" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "svc.compute",
      timeoutMs: CHILD_TIMEOUT_MS,
      caps: [svcClient.declaration],
      contract: spec({
        scope: "finished-sync-child",
        limit: 2,
        proof: "computed",
        effects: {
          "svc.compute": { cap: "svc", input: {}, outcomes: { computed: { answer: "string" } } },
        },
      }),
    },
  );
}

interface SyncParentOptions {
  readonly childPlan: ProgramPlan;
  readonly allowedAction: string;
  readonly subRunId: string;
  readonly batch?: Batch;
  readonly maxChildren: number;
  readonly maxActions: number;
}

function buildSyncParentObjective(
  sub: ReturnType<typeof cap.subprogram>,
  options: SyncParentOptions,
): CheckObjective {
  const subPort: ExtensionPort = {
    id: "sub",
    isOpenTopology: true,
    actions: [options.allowedAction],
    reserveMs: RESERVE_MS,
    child: options.childPlan.objective,
  };
  return {
    action: "sub.run",
    timeoutMs: ROOT_TIMEOUT_MS,
    caps: [sub.declaration],
    extension: {
      maxProposals: 1,
      maxChildren: options.maxChildren,
      maxActions: options.maxActions,
      maxDepth: 1,
      ports: [subPort],
    },
    contract: spec({
      scope: "sync-restart-parent",
      limit: 2,
      proof: "subprogramCompleted",
      effects: {
        "sub.run": {
          cap: "sub",
          input: SUBPROGRAM_OPERATIONS.run.input,
          outcomes: SUBPROGRAM_OPERATIONS.run.outcomes,
        },
      },
    }),
  };
}

function buildSyncParentPlan(home: string, options: SyncParentOptions): ProgramPlan {
  const sub = cap.subprogram("sub", { cwd: home });
  let rawBatch = "";
  if (options.batch !== undefined) {
    rawBatch = JSON.stringify(options.batch);
  }
  const runPayload = {
    subRunId: expr.lit(options.subRunId),
    subject: expr.lit("single-item"),
    proposal: expr.lit(JSON.stringify(options.childPlan)),
    batch: expr.lit(rawBatch),
  };
  return compileProgram(
    program({
      name: "sync-restart-parent",
      caps: [sub],
      initial: { childDisposition: "", successCount: 0, failReason: "" },
      reducers: [
        reduce(
          { id: "save-completed", when: "subprogramCompleted" },
          { childDisposition: "disposition", successCount: "success" },
        ),
        reduce({ id: "save-fail", when: "subprogramFailed" }, { failReason: "reason" }),
      ],
      rules: [
        on({ id: "call-sub", when: "program.started" }, ({ request }) =>
          request("sub.run", {}, { payload: runPayload }),
        ),
        on({ id: "ok", when: "subprogramCompleted" }, ({ stop }) => stop("success")),
        on({ id: "bad", when: "subprogramFailed" }, ({ stop }) => stop("failure")),
      ],
    }),
    buildSyncParentObjective(sub, options),
  );
}

export { buildGatedChildPlan, buildSlowServiceChildPlan, buildSyncParentPlan, writeGatedWorkerScript };
