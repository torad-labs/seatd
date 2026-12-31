import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program, reduce, spec } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { drainFinalizerStack } from "./finalizer-drain.service.ts";
import { replay } from "./reactions.policy.ts";
import type { Binding, Cut, Input, Receipt, Request } from "./reactions.types.ts";

const CLEANUP_TIMEOUT_MS = 1000;
const OBJECTIVE_TIMEOUT_MS = 5000;
const OBJECTIVE_LIMIT = 4;
const GPU_RUN = "gpu-late-reads-run";

function buildLateReadsPlan(cwd: string): ProgramPlan {
  const leaseEndpoint = {
    template: { id: "gpu", cwd, workspace: "isolated" as const, argv: ["gpu"], adapter: "jsonl" },
    catalog: { adapter: "jsonl", revision: "1" },
    actions: ["acquire", "train", "release"],
    cleanupMs: CLEANUP_TIMEOUT_MS,
  };
  const gpu = cap.endpoint("gpu", { kind: "pipe-tool", mode: "exclusive", endpoint: leaseEndpoint });
  const source = program({
    name: "late-reads-cleanup",
    caps: [gpu],
    initial: { pool: "a100", leaseId: "none", checkpointPath: "/ckpt/init" },
    reducers: [
      reduce({ id: "saveLease", when: "lease.acquired" }, { pool: "nextPool", leaseId: "leaseId" }),
      reduce({ id: "saveCkpt", when: "train.failed" }, { checkpointPath: "checkpointPath" }),
    ],
    rules: [
      on({ id: "acquire", when: "program.started" }, ({ request, onExit }) =>
        request(
          "gpu.acquire",
          {},
          {
            onExit: [
              onExit("gpu.release", {
                cap: "gpu",
                reads: { initialPool: "pool", leaseId: "leaseId" },
                lateReads: { leaseId: "leaseId", checkpointPath: "checkpointPath" },
              }),
            ],
          },
        ),
      ),
      on({ id: "train", when: "lease.acquired" }, ({ request }) => request("gpu.train", {})),
      on({ id: "done", when: "train.ok" }, ({ stop }) => stop("success")),
      on({ id: "abort", when: "train.failed" }, ({ stop }) => stop("failure")),
    ],
  });
  return verifiedPlan(
    compileProgram(source, {
      action: "gpu.acquire",
      timeoutMs: OBJECTIVE_TIMEOUT_MS,
      caps: [gpu],
      contract: spec({
        scope: "late-reads-cleanup",
        limit: OBJECTIVE_LIMIT,
        proof: "train.ok",
        effects: {
          "gpu.acquire": {
            input: {},
            outcomes: { "lease.acquired": { leaseId: "string", nextPool: "string" } },
          },
          "gpu.train": {
            input: {},
            outcomes: { "train.ok": {}, "train.failed": { checkpointPath: "string" } },
          },
        },
      }),
    }),
  );
}

function commitNext(journal: ReactionStore, input: Input): Cut {
  const { revision } = journal.read(GPU_RUN);
  const next = journal.commit(GPU_RUN, revision, { at: revision + 1, input });
  if (!next) {
    throw new Error(`Missing commit output for ${input.kind}`);
  }
  return next;
}

const gpuBinding: Binding = {
  launch: "worker",
  realm: { run: GPU_RUN, id: "gpu", revision: 1 },
  child: "pipe-tool",
  generation: 1,
};

function runToFailedClose(journal: ReactionStore, plan: ProgramPlan): Cut {
  journal.admit(
    {
      run: GPU_RUN,
      principal: "host",
      launchKey: gpuBinding.launch,
      binding: gpuBinding,
      input: "job-7",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
  const step1 = commitNext(journal, { kind: "reduce" });
  if (!step1.request) {
    throw new Error("Expected initial acquire request");
  }
  commitNext(journal, { kind: "dispatch", binding: gpuBinding });
  commitNext(journal, {
    kind: "receipt",
    receipt: {
      request: step1.request,
      application: "app-1",
      outcome: "lease.acquired",
      fields: { leaseId: "lease-xyz-99", nextPool: "h100-mutated" },
    },
  });
  const step2 = commitNext(journal, { kind: "reduce" });
  if (!step2.request) {
    throw new Error("Expected train request");
  }
  commitNext(journal, { kind: "dispatch", binding: gpuBinding });
  commitNext(journal, {
    kind: "receipt",
    receipt: {
      request: step2.request,
      application: "app-2",
      outcome: "train.failed",
      fields: { checkpointPath: "/ckpt/step-42" },
    },
  });
  commitNext(journal, { kind: "reduce" });
  return step1;
}

test("onExit lateReads evaluate terminal cut.values at drain time, merge with registration reads, and replay deterministically", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const journal = new ReactionStore(store);
  const step1 = runToFailedClose(journal, buildLateReadsPlan(dir.path));
  expect(step1.finalizers?.[0]).toMatchObject({
    action: "gpu.release",
    arguments: { initialPool: "a100", leaseId: "none" },
    lateReads: { leaseId: "leaseId", checkpointPath: "checkpointPath" },
    status: "armed",
  });
  expect(journal.read(GPU_RUN).cut).toMatchObject({
    phase: "closed",
    disposition: "failure",
    cleanup: "pending",
  });

  const expectedPayload = {
    subject: "job-7",
    arguments: {
      initialPool: "a100",
      leaseId: "lease-xyz-99",
      checkpointPath: "/ckpt/step-42",
    },
  };
  const sentPayloads: string[] = [];
  await drainFinalizerStack({
    run: GPU_RUN,
    journal,
    bindingFor: (): Binding => gpuBinding,
    checker: {
      current: (): Binding => gpuBinding,
      beforeClaim: (candidate: Request): Promise<Record<string, never>> => {
        expect(JSON.parse(candidate.payload)).toEqual(expectedPayload);
        return Promise.resolve({});
      },
      send: (request: Request): Promise<Receipt> => {
        sentPayloads.push(request.payload);
        return Promise.resolve({ request, application: "released-99", outcome: "release.ok" });
      },
      lookup: (): Promise<Receipt | undefined> => Promise.resolve(undefined),
    },
  });
  expect(sentPayloads.map((raw) => JSON.parse(raw))).toEqual([expectedPayload]);
  expect(commitNext(journal, { kind: "settleCleanup", result: "proven" })).toMatchObject({
    phase: "closed",
    disposition: "failure",
    cleanup: "proven",
    finalizers: [{ status: "drained" }],
  });
  expect(replay(journal.history(GPU_RUN))).toEqual(journal.read(GPU_RUN).cut);
});
