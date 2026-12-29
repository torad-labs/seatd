import { on, program } from "@seatd/program/program";
import { compileProgram, compileReactions, type ProgramPlan } from "@seatd/program/reactions";
import type { Request } from "../../run/reactions.types.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const objective = { action: "inspect", timeoutMs: 100 };
const plan = compileReactions(
  "inspection",
  [
    { id: "begin", when: "program.started", intent: "inspect" },
    { id: "accept", when: "check.passed", intent: "success" },
    { id: "reject", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ],
  { objective },
);
const auditPlan = compileProgram(
  program({
    name: "audit",
    initial: {},
    rules: [
      on({ id: "inspect", when: "program.started" }, ({ request }) => request("inspect", {})),
      on({ id: "done", when: "inspected" }, ({ stop }) => stop("success")),
    ],
  }),
  {
    ...objective,
    contract: {
      scope: "audit",
      limit: 1,
      proof: "inspected",
      effects: {
        inspect: {
          input: {},
          outcomes: { inspected: { subject: "string", code: "string", split: "string" } },
        },
      },
    },
  },
);

function admitHost(db: WorkflowStore, run: string, admitted: ProgramPlan): ReactionStore {
  const journal = new ReactionStore(db);
  journal.admit(
    {
      principal: "host",
      launchKey: run,
      binding: { launch: run, realm: { run, id: run, revision: 1 }, child: run, generation: 1 },
      input: "private",
      version: 1,
      plan: admitted,
      objective: admitted.objective,
    },
    0,
  );
  return journal;
}

function dispatchFirst(journal: ReactionStore, run: string): Request {
  const request = journal.commit(run, 0, { input: { kind: "reduce" }, at: 1 })?.request;
  if (!request) {
    throw new Error("Missing committed request");
  }
  const { binding } = journal.admission(run);
  journal.commit(run, 1, { input: { kind: "dispatch", binding }, at: 2 });
  return request;
}

function start(db: WorkflowStore, run: string, split?: string): string {
  let admitted = plan;
  let outcome = "check.passed";
  if (split !== undefined) {
    admitted = auditPlan;
    outcome = "inspected";
  }
  const journal = admitHost(db, run, admitted);
  const request = dispatchFirst(journal, run);
  const receipt = {
    request,
    application: "private",
    outcome,
    ...(split !== undefined && { fields: { subject: "private", code: "held-out", split } }),
  };
  journal.commit(run, 2, { input: { kind: "receipt", receipt }, at: 3 });
  return request.operation;
}

function storeDirectory(): Disposable & { path: string } {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-taps.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing observation database directory");
  }
  return {
    path: directory,
    [Symbol.dispose](): void {
      const cleanup = Bun.spawnSync(["rm", "-rf", "--", directory]);
      if (!cleanup.success) {
        throw new Error(cleanup.stderr.toString());
      }
    },
  };
}

function withTapStore(run: (path: string) => void): void {
  using directory = storeDirectory();
  run(`${directory.path}/workflows.sqlite`);
}

export { admitHost, dispatchFirst, start, storeDirectory, withTapStore };
