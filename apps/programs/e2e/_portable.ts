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
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { client } from "../src/control/client.adapter.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { type Cut, type Receipt, replay } from "../src/run/reactions.policy.ts";
import { completed, send, writer } from "./_batch.ts";
import { limit } from "./_batch-peer.ts";

const EXAMPLES = Bun.fileURLToPath(new URL("../../../examples/workflows/portable/", import.meta.url));
const GYM_ENTRY = Bun.fileURLToPath(new URL("../../../packages/gym/src/gym.ts", import.meta.url));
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
  readonly planPath: string;
  readonly batchPath: string;
}

interface StrippedExecution {
  readonly slots: readonly {
    readonly id: string;
    readonly run: string;
    readonly cut: Cut;
    readonly replayed: Cut;
    readonly receipts: readonly Receipt[];
  }[];
  readonly sqliteTables: readonly string[];
  readonly dispatchCountBeforeReplay: number;
  readonly dispatchCountAfterReplay: number;
}

async function bundleGymModule(): Promise<AuthorModule> {
  const built = await Bun.build({
    entrypoints: [GYM_ENTRY],
    external: ["@seatd/program/program", "@seatd/program/fragments", "@seatd/program/expr"],
    format: "esm",
    target: "browser",
    throw: false,
  });
  const [output] = built.outputs;
  if (!built.success || output === undefined) {
    throw new Error("Failed to bundle @seatd/gym author module");
  }
  return { name: "@seatd/gym", source: await output.text(), abi: 1 };
}

async function author(home: string, name: Example): Promise<Authoring> {
  const flags: string[] = [];
  const modules: AuthorModule[] = [];
  if (name !== "direct") {
    modules.push(await bundleGymModule());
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

function place(
  cwd: string,
  objective: CheckObjective,
  workspace: "shared" | "isolated" = "shared",
): Endpoint {
  const adapter = "jsonl";
  const argv = [process.execPath, `${EXAMPLES}world.ts`];
  if (objective.endpoint?.template.argv.includes("--lesson")) {
    argv.push("--lesson");
  }
  return {
    template: { id: "bench", workspace, cwd, argv, adapter, io: "jsonl" },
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
  const history = reactions(store).history(slot.run);
  const receipts: Receipt[] = [];
  for (const { input } of history.entries) {
    if (input.kind === "receipt") {
      receipts.push(input.receipt);
    }
  }
  return { subject: history.admission.input, cut: replay(history), receipts };
}

/** Compile the multi-role @seatd/gym campaign and write standalone ProgramPlan + Batch JSON. */
async function compileCampaignBundle(
  home: string,
  options?: { readonly workspace?: "shared" | "isolated"; readonly concurrency?: number },
): Promise<StrippedBundle> {
  const modules: AuthorModule[] = [await bundleGymModule()];
  const modulesPath = `${home}/campaign.modules.json`;
  await Bun.write(modulesPath, JSON.stringify(modules));
  const raw = await buildSource(`${EXAMPLES}campaign.ts`, modules);
  const campaign: Submission = JSON.parse(JSON.stringify(raw));
  const endpoint = place(home, campaign.objective, options?.workspace ?? "shared");
  const caps = bindWorldEndpoint(campaign.objective.caps, endpoint);
  const objective: CheckObjective = { ...campaign.objective, endpoint, ...(caps && { caps }) };
  let { batch } = campaign;
  if (options?.concurrency !== undefined) {
    batch = { ...batch, capacity: options.concurrency };
  }
  const specPath = `${home}/campaign.spec.json`;
  await Bun.write(specPath, JSON.stringify(objective));
  const args = ["build", `${EXAMPLES}campaign-source.ts`, "--spec", specPath, "--modules", modulesPath];
  const verified = verifyReactions(await client(args), objective);
  verifyBatch(verified, batch);
  const planJson = JSON.stringify(verified);
  const batchJson = JSON.stringify(batch);
  const planPath = `${home}/stripped-plan.json`;
  const batchPath = `${home}/stripped-batch.json`;
  await Promise.all([Bun.write(planPath, planJson), Bun.write(batchPath, batchJson)]);
  return { planJson, batchJson, planPath, batchPath };
}

function countAllDispatches(root: string, settled: Awaited<ReturnType<typeof completed>>): number {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const journal = reactions(store);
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
  const sqliteTables = store.db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  const journal = reactions(store);
  const slots = settled.slots.map((slot) => {
    const history = journal.history(slot.run);
    const persisted = journal.read(slot.run).cut;
    const receipts: Receipt[] = [];
    for (const { input } of history.entries) {
      if (input.kind === "receipt") {
        receipts.push(input.receipt);
      }
    }
    const replayed = options.wireReplays.get(slot.id) ?? replay(history);
    return { id: slot.id, run: slot.run, cut: persisted, replayed, receipts };
  });
  return {
    slots,
    sqliteTables,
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
  const plan: ProgramPlan = JSON.parse(await Bun.file(bundle.planPath).text());
  const batch: Batch = JSON.parse(await Bun.file(bundle.batchPath).text());
  const verified = verifyReactions(plan, plan.objective);
  const verifiedBatch = verifyBatch(verified, batch);
  const command = {
    id: "proofs",
    action: "batch",
    plan: verified,
    objective: verified.objective,
    batch: verifiedBatch,
  };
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
