import { type AuthorModule, buildSource } from "@seatd/workflow/compiler";
import {
  type Batch,
  type CheckObjective,
  type Endpoint,
  type ReactionPlan,
  verifyReactions,
} from "@seatd/workflow/reactions";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { client } from "../src/control/client.adapter.ts";
import { type Cut, type Receipt, replay } from "../src/run/reactions.policy.ts";
import { send, writer } from "./_batch.ts";

const EXAMPLES = Bun.fileURLToPath(new URL("../../../examples/workflows/portable/", import.meta.url));
const GYM = new URL("../../../packages/gym/src/gym.ts", import.meta.url);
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

async function author(home: string, name: Example): Promise<Authoring> {
  const flags: string[] = [];
  const modules: AuthorModule[] = [];
  if (name !== "direct") {
    modules.push({ name: "@seatd/gym", source: await Bun.file(GYM).text(), abi: 1 });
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
  const adapter = JSON.stringify({ kind: "executable", argv: [process.execPath, `${EXAMPLES}adapter.ts`] });
  const argv = [process.execPath, `${EXAMPLES}world.ts`];
  return {
    template: { id: "bench", workspace: "shared", cwd, argv, adapter },
    catalog: { adapter: "lamp", revision: "1" },
    actions: objective.endpoint?.actions ?? [objective.action],
    cleanupMs: CLEANUP_MS,
  };
}

async function build(home: string, name: Example): Promise<{ plan: ReactionPlan; batch: Batch }> {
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

export { execute };
