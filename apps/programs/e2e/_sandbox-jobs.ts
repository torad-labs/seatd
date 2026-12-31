import { cap, on, program, reduce, scope, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { compileProgram, type ProgramPlan, type Source } from "@seatd/program/reactions";
import { probeSnippet, type SealedSandboxWorld, TIMEOUT_MS } from "./_sandbox-world.ts";

const TARGET_JOBS = 3;
const JOB_LIMIT = 8;
async function buildRejectDuplicateQueuePlan(world: SealedSandboxWorld): Promise<{
  readonly plan: ProgramPlan;
  readonly releaseJobOnePath: string;
  readonly ledgerPath: string;
}> {
  const home = world.workDir;
  const releaseJobOnePath = `${home}/release-job-1.txt`;
  const ledgerPath = `${home}/processed-jobs.jsonl`;
  const workerPath = `${home}/reject-dup-worker.mjs`;
  await Bun.write(
    workerPath,
    [
      probeSnippet(world, world.sealedFilePath),
      "const probe = await probeBoundaries();",
      "if (!probe.isSealedBlocked || probe.networkHint !== 'live-http-ok') process.exit(1);",
      "const raw = await Bun.stdin.text();",
      "const body = JSON.parse(raw || '{}');",
      "const jobId = String(body.jobId ?? '');",
      "if (jobId === 'job-1') {",
      `  while (!(await Bun.file(${JSON.stringify(releaseJobOnePath)}).exists())) {`,
      "    await Bun.sleep(20);",
      "  }",
      "}",
      `let existing = ''; try { existing = await Bun.file(${JSON.stringify(ledgerPath)}).text(); } catch {}`,
      `await Bun.write(${JSON.stringify(ledgerPath)}, existing + jobId + '\\n');`,
      "const count = (existing + jobId + '\\n').trim().split('\\n').filter(Boolean).length;",
      "process.stdout.write(JSON.stringify({ processedCount: count, lastJob: jobId }) + '\\n');",
    ].join("\n"),
  );
  const worker = jobWorker(world, workerPath);
  const plan = jobsPlan(worker);
  return { plan, releaseJobOnePath, ledgerPath };
}
function jobWorker(world: SealedSandboxWorld, workerPath: string): ReturnType<typeof cap.program> {
  return cap.program("worker", {
    cmd: [process.execPath, workerPath],
    cwd: world.workDir,
    io: "stdio",
    workspace: "shared",
    sandbox: {
      network: "inherit",
      deniedPaths: [world.sealedDir, world.sealedFilePath, world.inWorkSealedDir],
    },
    actions: {
      processJob: {
        input: { jobId: "string" },
        stdio: { stdin: "json" },
        outcomes: { jobDone: { processedCount: "number", lastJob: "string" }, jobFailed: {} },
      },
    },
  });
}
const jobsScope = scope.keyed("jobs", {
  keyField: "jobId",
  policy: "reject-duplicate",
  events: ["jobQueued"],
});
function jobsSource(worker: ReturnType<typeof cap.program>): Source {
  return program({
    name: "reject-duplicate-queue",
    caps: [worker],
    scopes: [jobsScope],
    emits: { jobQueued: { jobId: "string" } },
    awakeables: { waitNext: {} },
    initial: { processedCount: 0, lastJob: "" },
    reducers: [
      reduce({ id: "rec-job", when: "jobDone" }, { processedCount: "processedCount", lastJob: "lastJob" }),
    ],
    rules: [
      on({ id: "boot", when: "program.started" }, ({ awakeable, stop }) =>
        awakeable("waitNext", { deadlineMs: TIMEOUT_MS, onExpire: stop("failure") }),
      ),
      on({ id: "on-wait", when: "waitNext" }, ({ stop }) => stop("failure")),
      on({ id: "on-job", when: "jobQueued" }, ({ request }) =>
        request("worker.processJob", {}, { payload: { jobId: expr.event("jobId") } }),
      ),
      on({ id: "after-job", when: "jobDone", reads: ["processedCount"] }, ({ match, awakeable, stop }) =>
        match([
          {
            guard: expr.gte(expr.state("processedCount"), expr.lit(TARGET_JOBS)),
            intent: stop("success"),
          },
          {
            intent: awakeable("waitNext", { deadlineMs: TIMEOUT_MS, onExpire: stop("failure") }),
          },
        ]),
      ),
      on({ id: "on-fail", when: "jobFailed" }, ({ stop }) => stop("failure")),
    ],
  });
}
function jobsPlan(worker: ReturnType<typeof cap.program>): ProgramPlan {
  return compileProgram(jobsSource(worker), {
    action: "worker.processJob",
    timeoutMs: TIMEOUT_MS,
    caps: [worker.declaration],
    scopes: [jobsScope],
    contract: spec({
      scope: "reject-duplicate-queue",
      limit: JOB_LIMIT,
      proof: "jobDone",
      emits: { jobQueued: { jobId: "string" } },
      awakeables: { waitNext: {} },
      effects: {
        "worker.processJob": {
          cap: "worker",
          input: { jobId: "string" },
          outcomes: { jobDone: { processedCount: "number", lastJob: "string" }, jobFailed: {} },
        },
      },
    }),
  });
}

export { buildRejectDuplicateQueuePlan };
