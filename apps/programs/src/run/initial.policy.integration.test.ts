import { expect, test } from "bun:test";
import { buildProgram, buildSource } from "@seatd/program/compiler";
import { deriveObjective, type ExtensionPort, type ProgramPlan, type Source } from "@seatd/program/reactions";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { type Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { claimChildAsync, returnChild } from "../composition/attachment-continuation.ts";
import { compileSubprogramProposal } from "../composition/spawned-loop-proposal.ts";
import { standIn } from "./_daemon-stand-in.ts";
import type { Binding, Request } from "./reactions.policy.ts";

const REV_THREE = 3;

const CHILD_WORKER_TS = `import { cap, on, program, stop } from "@seatd/program";
const tool = cap.program("tool", {
  cmd: ["/bin/echo"],
  cwd: "/tmp",
  io: "stdio",
  actions: {
    exec: {
      input: { subject: "string" },
      outcomes: { execDone: { stdout: "string" }, execErr: {} },
    },
  },
});
export default program({
  name: "batch-slot-worker",
  caps: [tool],
  limit: 1,
  timeoutMs: 10_000,
  rules: [
    on({ when: "program.started", requests: [tool.actions.exec] }, (ev) =>
      tool.actions.exec({ subject: ev.subject }),
    ),
    on({ when: "execDone", stops: ["success"] }, () => stop("success")),
    on({ when: "execErr", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const DYNAMIC_BATCH_PARENT_TS = `import { attach, batchFrom, cap, instantiate, on, program, stop } from "@seatd/program";
import slotWorker from "./child.ts";
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
export default program({
  name: "dynamic-batch-host",
  input: { cases: { kind: "array", element: "string", maxLength: 16 }, concurrency: "number" },
  caps: [loops],
  effects: {
    attachWave: {
      input: { proposal: "string", batch: "string" },
      outcomes: { waveDone: { status: "string" }, waveFailed: { reason: "string" } },
    },
  },
  limit: 4,
  timeoutMs: 60_000,
  rules: [
    on({ when: "program.started", attaches: ["attachWave"] }, (ev) =>
      attach("attachWave", {
        proposal: instantiate(slotWorker),
        batch: batchFrom(ev.cases, { capacity: ev.concurrency, idPrefix: "wave" }),
      }),
    ),
    on({ when: "waveDone", requests: [loops.actions.run] }, () =>
      loops.actions.run({
        subRunId: "sub-wave",
        subject: "wave-2",
        proposal: instantiate(slotWorker),
        batch: batchFrom(
          [
            { id: "slot-x", subject: "case-x" },
            { id: "slot-y", subject: "case-y" },
          ],
          { capacity: 2, completion: { minimumSuccesses: 2 } },
        ),
      }),
    ),
    on({ when: "waveFailed", stops: ["failure"] }, () => stop("failure")),
    on({ when: "subprogramCompleted", stops: ["success"] }, () => stop("success")),
    on({ when: "subprogramFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

async function buildDynamicBatchParentPlan(dirPath: string): Promise<ProgramPlan> {
  await Bun.write(`${dirPath}/child.ts`, CHILD_WORKER_TS);
  await Bun.write(`${dirPath}/parent.ts`, DYNAMIC_BATCH_PARENT_TS);
  const childPlan = await buildProgram(`${dirPath}/child.ts`);
  const grant: ExtensionPort = {
    id: "attachWave",
    isOpenTopology: true,
    actions: ["tool.exec"],
    reserveMs: 500,
    child: childPlan.objective,
  };
  const rawParent: Source = JSON.parse(JSON.stringify(await buildSource(`${dirPath}/parent.ts`)));
  const parentBaseObj = deriveObjective(rawParent);
  return await buildProgram(`${dirPath}/parent.ts`, {
    ...parentBaseObj,
    extension: {
      maxProposals: 4,
      maxChildren: 8,
      maxActions: 16,
      maxDepth: 1,
      ports: [grant, { ...grant, id: "loops" }],
    },
  });
}

function seedParentRunAndDispatchAttach(
  rows: Endpoints,
  journal: ReactionStore,
  options: { readonly parentRun: string; readonly parentPlan: ProgramPlan; readonly binding: Binding },
): Request {
  const { parentRun, parentPlan, binding } = options;
  const startAt = Date.now();
  const row = {
    run: parentRun,
    key: "key-parent",
    plan: parentPlan,
    subject: "suite-run",
    input: { cases: ["alpha", "beta", "gamma"], concurrency: 2 },
    started: startAt,
  };
  rows.save(row);
  rows.bind(
    row,
    { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "hostseat" },
    journal,
  );
  journal.commit(parentRun, 0, { input: { kind: "reduce" }, at: startAt + 1 });
  const dispatched = journal.commit(parentRun, 1, { input: { kind: "dispatch", binding }, at: startAt + 2 });
  if (!dispatched?.request) {
    throw new Error("Expected dispatched attachWave request");
  }
  return dispatched.request;
}

function completeWaveAndCompileSubprogram(
  ctx: {
    readonly root: string;
    readonly store: WorkflowStore;
    readonly rows: Endpoints;
    readonly journal: ReactionStore;
    readonly links: Links;
  },
  parentPlan: ProgramPlan,
  options: { readonly parentRun: string; readonly claimedLink: Link },
): ReturnType<typeof compileSubprogramProposal> {
  const settled = returnChild(ctx, options.claimedLink, {
    status: "success",
    reference: "batch:1",
    values: { status: "completed" },
  });
  if (!settled) {
    throw new Error("Expected settled batch attachment link");
  }
  const subCut = ctx.journal.commit(options.parentRun, REV_THREE, {
    input: { kind: "reduce" },
    at: Date.now(),
  });
  if (!subCut?.request) {
    throw new Error("Expected loops.run request");
  }
  const subArgs = JSON.parse(subCut.request.payload).arguments;
  return compileSubprogramProposal(parentPlan, {
    request: subCut.request,
    rawProposal: String(subArgs.proposal),
    rawBatch: String(subArgs.batch),
  });
}

test("runtime attach and cap.subprogram claim and compile batchFrom envelopes directly from typed program.started input", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {});
  const parentPlan = await buildDynamicBatchParentPlan(dir.path);

  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const ctx = { root: dir.path, store, rows, journal, links };

  const parentRun = "parent-batch-from";
  const binding: Binding = {
    launch: "launch-parent",
    realm: { run: parentRun, id: "host", revision: 1 },
    child: "attachWave",
    generation: 1,
  };
  seedParentRunAndDispatchAttach(rows, journal, { parentRun, parentPlan, binding });
  const { cut } = journal.read(parentRun);
  if (!cut.request) {
    throw new Error("Expected pending attachWave request");
  }

  const claimedLink = await claimChildAsync(ctx, cut.request, {
    signal: new AbortController().signal,
  });
  if (!claimedLink) {
    throw new Error("Expected claimed batch attachment link");
  }
  expect(claimedLink.batch).toEqual({
    version: 1,
    capacity: 2,
    maxActions: 3,
    slots: [
      { id: "wave-0", subject: "alpha" },
      { id: "wave-1", subject: "beta" },
      { id: "wave-2", subject: "gamma" },
    ],
    completion: {},
  });

  const compiledSub = completeWaveAndCompileSubprogram(ctx, parentPlan, {
    parentRun,
    claimedLink,
  });
  expect(compiledSub.batch).toEqual({
    version: 1,
    capacity: 2,
    maxActions: 2,
    slots: [
      { id: "slot-x", subject: "case-x" },
      { id: "slot-y", subject: "case-y" },
    ],
    completion: { minimumSuccesses: 2 },
  });
});
