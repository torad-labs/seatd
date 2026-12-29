import { type AuthorModule, buildSource } from "@seatd/program/compiler";
import {
  type Batch,
  type Capability,
  type CheckObjective,
  type Endpoint,
  type ProgramPlan,
  verifyBatch,
  verifyReactions,
} from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { client } from "../src/control/client.adapter.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { type Cut, type Receipt, replay } from "../src/run/reactions.policy.ts";
import { completed, send, writer } from "./_batch.ts";
import { limit } from "./_batch-peer.ts";
import { receiptsOf } from "./_program-session.ts";
import { gymModule } from "./_review-campaign.ts";

const EXAMPLES = Bun.fileURLToPath(new URL("../../../examples/workflows/portable/", import.meta.url));
const CLEANUP_MS = 5000;

interface Submission {
  readonly objective: CheckObjective;
  readonly batch: Batch;
}

type Trial = "interactive" | "native";
type Example = "direct" | "wrapped" | "nested" | Trial;

interface Recordings {
  readonly subject: string;
  readonly cut: Cut;
  readonly receipts: readonly Receipt[];
}

interface Authoring {
  readonly flags: string[];
  readonly submission: Submission;
}

interface StrippedBundle {
  readonly planJson: string;
  readonly batchJson: string;
}

interface StrippedExecution {
  readonly slots: readonly {
    readonly id: string;
    readonly run: string;
    readonly cut: Cut;
    readonly replayed: Cut | undefined;
    readonly receipts: readonly Receipt[];
  }[];
  readonly dispatchCountBeforeReplay: number;
  readonly dispatchCountAfterReplay: number;
}

async function author(home: string, name: Example): Promise<Authoring> {
  const flags: string[] = [];
  const modules: AuthorModule[] = [];
  if (name !== "direct") {
    modules.push(await gymModule());
    const path = `${home}/${name}.modules.json`;
    await Bun.write(path, JSON.stringify(modules));
    flags.push("--modules", path);
  }
  if (name === "interactive" || name === "native") {
    const raw = await buildSource(`${EXAMPLES}trials.ts`, modules);
    const trials: Record<Trial, Submission> = JSON.parse(JSON.stringify(raw));
    return { flags, submission: trials[name] };
  }
  const objective: CheckObjective = await Bun.file(`${EXAMPLES}inspection.json`).json();
  const slots = [{ id: "sample", subject: "desk" }];
  const batch = { version: 1, capacity: 1, maxActions: 1, slots } as const;
  return { flags, submission: { objective, batch } };
}

function place(cwd: string, objective: CheckObjective): Endpoint {
  const adapter = "jsonl";
  const argv = [process.execPath, `${EXAMPLES}world.ts`];
  return {
    template: { id: "bench", workspace: "shared", cwd, argv, adapter, io: "jsonl" },
    catalog: { adapter: "seatd:jsonl", revision: "1" },
    actions: objective.endpoint?.actions ?? [objective.action],
    cleanupMs: CLEANUP_MS,
  };
}

function bindWorldEndpoint(
  caps: readonly Capability[] | undefined,
  endpoint: Endpoint,
): Capability[] | undefined {
  return caps?.map((capEntry) => {
    if (capEntry.kind === "pipe-tool") {
      return { ...capEntry, endpoint };
    }
    if (capEntry.kind === "service") {
      const template = { ...endpoint.template, id: capEntry.id };
      return { ...capEntry, endpoint: { ...endpoint, template, actions: [...capEntry.actions] } };
    }
    return capEntry;
  });
}

async function build(home: string, name: Example): Promise<{ plan: ProgramPlan; batch: Batch }> {
  const { submission, flags } = await author(home, name);
  const { batch, objective } = submission;
  const spec = { ...objective, endpoint: place(home, objective) };
  const path = `${home}/${name}.spec.json`;
  await Bun.write(path, JSON.stringify(spec));
  const compiled = await client(["build", `${EXAMPLES}${name}.ts`, "--spec", path, ...flags]);
  return { plan: verifyReactions(compiled, spec), batch };
}

type Answer =
  | { ok: true; reply: { slots: { run: string; state: string }[] } }
  | { ok: false; message: string };

async function execute(daemon: PlainDaemon, name: Example): Promise<Recordings> {
  const { root, home } = daemon.place;
  const { plan, batch } = await build(home, name);
  const command = { id: name, action: "batch", plan, objective: plan.objective, batch };
  let answer: Answer;
  {
    using _writer = writer(root);
    answer = JSON.parse(JSON.stringify(await send(daemon, command)));
  }
  if (!answer.ok) {
    throw new Error(answer.message);
  }
  const [slot] = answer.reply.slots;
  if (slot?.state !== "settled") {
    throw new Error(`Unsettled lamp: ${name}`);
  }
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const history = new ReactionStore(store).history(slot.run);
  return { subject: history.admission.input, cut: replay(history), receipts: receiptsOf(history) };
}

/** Compile the multi-role @seatd/gym campaign to standalone ProgramPlan + Batch JSON. */
async function compileCampaignBundle(home: string): Promise<StrippedBundle> {
  const modules: AuthorModule[] = [await gymModule()];
  const modulesPath = `${home}/campaign.modules.json`;
  await Bun.write(modulesPath, JSON.stringify(modules));
  const raw = await buildSource(`${EXAMPLES}campaign.ts`, modules);
  const campaign: Submission = JSON.parse(JSON.stringify(raw));
  const endpoint = place(home, campaign.objective);
  const caps = bindWorldEndpoint(campaign.objective.caps, endpoint);
  const objective: CheckObjective = { ...campaign.objective, endpoint, ...(caps && { caps }) };
  const specPath = `${home}/campaign.spec.json`;
  await Bun.write(specPath, JSON.stringify(objective));
  const args = ["build", `${EXAMPLES}campaign-source.ts`, "--spec", specPath, "--modules", modulesPath];
  const verified = verifyReactions(await client(args), objective);
  verifyBatch(verified, campaign.batch);
  return { planJson: JSON.stringify(verified), batchJson: JSON.stringify(campaign.batch) };
}

function countAllDispatches(root: string, settled: Awaited<ReturnType<typeof completed>>): number {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const journal = new ReactionStore(store);
  return settled.slots.reduce(
    (total, slot) =>
      total + journal.history(slot.run).entries.filter((entry) => entry.input.kind === "dispatch").length,
    0,
  );
}

function collectStrippedReport(
  root: string,
  settled: Awaited<ReturnType<typeof completed>>,
  options: { readonly wireReplays: ReadonlyMap<string, Cut>; readonly dispatchCountBeforeReplay: number },
): StrippedExecution {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const journal = new ReactionStore(store);
  const slots = settled.slots.map((slot) => {
    const history = journal.history(slot.run);
    return {
      id: slot.id,
      run: slot.run,
      cut: journal.read(slot.run).cut,
      replayed: options.wireReplays.get(slot.id),
      receipts: receiptsOf(history),
    };
  });
  return {
    slots,
    dispatchCountBeforeReplay: options.dispatchCountBeforeReplay,
    dispatchCountAfterReplay: countAllDispatches(root, settled),
  };
}

async function waitForBatchStarted(daemon: PlainDaemon): Promise<void> {
  await changed(daemon.place.root, limit(), async () => {
    const reply: Answer = JSON.parse(JSON.stringify(await send(daemon, { action: "show" })));
    if (reply.ok && reply.reply.slots.length > 0) {
      return true;
    }
  });
}

type ReplayAnswer = { ok: true; reply: Cut } | { ok: false; message: string };

/** Execute a compiled ProgramPlan JSON on an isolated SEATD_ROOT with mid-flight recovery and replay. */
async function executeStrippedCampaign(
  daemon: PlainDaemon,
  bundle: StrippedBundle,
): Promise<StrippedExecution> {
  const { root } = daemon.place;
  const plan: ProgramPlan = JSON.parse(bundle.planJson);
  const batch: Batch = JSON.parse(bundle.batchJson);
  const command = { id: "proofs", action: "batch", plan, objective: plan.objective, batch };
  let pending: Promise<unknown>;
  {
    using _firstWriter = writer(root);
    pending = send(daemon, command);
    await waitForBatchStarted(daemon);
  }
  await Promise.allSettled([pending]);
  let settled: Awaited<ReturnType<typeof completed>>;
  let dispatchCountBeforeReplay = 0;
  const wireReplays = new Map<string, Cut>();
  {
    using _recoveredWriter = writer(root);
    settled = await completed(daemon);
    dispatchCountBeforeReplay = countAllDispatches(root, settled);
    for (const slot of settled.slots) {
      const reply: ReplayAnswer = JSON.parse(
        JSON.stringify(await send(daemon, { action: "replay", slotId: slot.id })),
      );
      if (!reply.ok) {
        throw new Error(reply.message);
      }
      wireReplays.set(slot.id, reply.reply);
    }
  }
  return collectStrippedReport(root, settled, { wireReplays, dispatchCountBeforeReplay });
}

export { compileCampaignBundle, execute, executeStrippedCampaign };
