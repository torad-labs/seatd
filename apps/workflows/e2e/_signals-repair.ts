import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import type { SignalRule, TapDeltaSource } from "@seatd/signals/types";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import type { History, Receipt, Request } from "../src/run/reactions.policy.ts";
import { accepted, LIMIT_MS } from "./_observer.ts";

const REPAIR_PEER: string = import.meta.path;
const CLEANUP_MS = 5000;
const APP_ID_LEN = 8;
const EDITOR_ROLE = "clerk";

const toolSchema: PayloadSchema = {
  type: "object",
  required: ["id", "request"],
  properties: { id: { type: "string" }, request: { type: "object" } },
};

const repairCatalog: AdapterCatalog = {
  adapter: "git-repair",
  revision: "1",
  interfaces: ["example/git-repair@1"],
  evidenceKinds: ["protocol"],
  actions: { edit: toolSchema, check: toolSchema },
  facts: {
    application: {
      type: "object",
      required: ["id", "receipt"],
      properties: { id: { type: "string" }, receipt: { type: "object" } },
    },
  },
};

const REPAIR_PROFILE: TapProfile = {
  id: "git-repair-signals",
  revision: 1,
  reader: "analyst",
  retention: 64,
  fields: [
    "input.kind",
    "action",
    "operation",
    "receipt.version",
    "receipt.application",
    "annotation.fields.regressed",
    "annotation.fields.id",
    "annotation.fields.actor",
    "annotation.fields.role",
    "annotation.fields.checkpoint",
  ],
};

const REPAIR_SIGNALS: readonly SignalRule[] = [
  {
    id: "regression",
    source: "annotation",
    kind: "regression",
    action: "edit",
    field: "annotation.fields.regressed",
    units: "regressions",
    values: [
      { when: true, label: "regressed", value: -1 },
      { when: false, label: "clean", value: 1 },
    ],
    decision: { kind: "edit", role: EDITOR_ROLE, checkpoint: "editor-v1" },
  },
];

const repairSource = program({
  name: "git-repair",
  initial: { commit: "", tree: "t0" },
  reducers: [
    reduce({ id: "init", when: "program.started" }, { commit: "subject" }),
    reduce({ id: "edited", when: "patch.applied" }, { tree: "tree" }),
  ],
  rules: [
    on({ id: "start", when: "program.started" }, ({ request }) => request("edit", { commit: "commit" })),
    on({ id: "verify", when: "patch.applied" }, ({ request }) => request("check", { tree: "tree" })),
    on({ id: "retry", when: "suite.red" }, ({ request }) => request("edit", { commit: "commit" })),
    on({ id: "done", when: "suite.green" }, ({ stop }) => stop("success")),
  ],
});

function repairObjective(cwd: string): CheckObjective {
  return {
    action: "edit",
    timeoutMs: LIMIT_MS,
    contract: {
      scope: "git-repair",
      proof: "suite.green",
      limit: 4,
      effects: {
        edit: { input: { commit: "string" }, outcomes: { "patch.applied": { tree: "string" } } },
        check: { input: { tree: "string" }, outcomes: { "suite.red": {}, "suite.green": {} } },
      },
    },
    endpoint: {
      template: {
        id: "git-repair",
        workspace: "shared",
        cwd,
        argv: [process.execPath, REPAIR_PEER, "proc"],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, REPAIR_PEER, "adapter"] }),
      },
      catalog: { adapter: "git-repair", revision: "1" },
      actions: ["edit", "check"],
      cleanupMs: CLEANUP_MS,
    },
  };
}

async function runGitRepair(daemon: PlainDaemon, id: string): Promise<{ readonly history: History }> {
  const objective = repairObjective(daemon.place.home);
  const plan = compileProgram(repairSource, objective);
  await accepted(daemon, { action: "run", id, plan, objective, subject: "fix-regression" });
  return await accepted<{ readonly history: History }>(daemon, { action: "show", id });
}

function brokenTapSource(): TapDeltaSource {
  return {
    deltas: () => Promise.reject(new Error("Git repair subscriber fault")),
    ack: () => Promise.reject(new Error("Git repair subscriber ack fault")),
  };
}

async function runRepairAdapter(): Promise<void> {
  await Bun.stdout.write(`${JSON.stringify(repairCatalog)}\n`);
  let tail = "";
  for await (const line of console) {
    const frame: {
      readonly sequence: number;
      readonly generation: number;
      readonly kind: string;
      readonly action: { readonly payload: unknown };
      readonly chunk: string;
    } = JSON.parse(line);
    const input: string[] = [];
    if (frame.kind === "action") {
      input.push(`${JSON.stringify(frame.action.payload)}\n`);
    }
    const facts: unknown[] = [];
    if (frame.kind === "output") {
      const lines = (tail + frame.chunk).split("\n");
      tail = lines.pop() ?? "";
      for (const result of lines) {
        facts.push({
          id: `rep-${frame.sequence}-${facts.length}`,
          generation: frame.generation,
          revision: repairCatalog.revision,
          parents: [],
          evidence: "protocol",
          name: "application",
          payload: JSON.parse(result),
        });
      }
    }
    await Bun.stdout.write(
      `${JSON.stringify({ sequence: frame.sequence, input, facts, outcome: "accepted" })}\n`,
    );
  }
}

async function runRepairProc(): Promise<void> {
  let edits = 0;
  for await (const line of console) {
    const { id, request }: { readonly id: string; readonly request: Request } = JSON.parse(line);
    const application = `rep-${crypto.randomUUID().slice(0, APP_ID_LEN)}`;
    let receipt: Receipt;
    if (request.action === "edit") {
      edits += 1;
      receipt = { request, application, outcome: "patch.applied", fields: { tree: `T${edits}` } };
    } else {
      let outcome = "suite.green";
      if (edits === 1) {
        outcome = "suite.red";
      }
      receipt = { request, application, outcome, fields: {} };
    }
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

if (Bun.main === REPAIR_PEER) {
  const [, , mode] = process.argv;
  if (mode === "adapter") {
    await runRepairAdapter();
  } else if (mode === "proc") {
    await runRepairProc();
  }
}

export { brokenTapSource, EDITOR_ROLE, REPAIR_PROFILE, REPAIR_SIGNALS, runGitRepair };
