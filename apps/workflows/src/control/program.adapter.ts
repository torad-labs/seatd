import { buildSource } from "@seatd/workflow/compiler";
import {
  type CheckObjective,
  compileProgram,
  type ReactionPlan,
  type Source,
  verifyReactions,
} from "@seatd/workflow/reactions";
import { publish } from "../adapters/host-files/workflow-files.adapter.ts";
import { type Command, programs, simulateProgram } from "../composition/programs.ts";
import { type History, replay } from "../run/reactions.policy.ts";
import { MAX_PLAN_BYTES, requireFit } from "./workflow-frames.policy.ts";

interface Options {
  root: string | undefined;
  spec: string | undefined;
  id: string | undefined;
  output: string | undefined;
}
function required(word: string | undefined): string {
  if (word === undefined || word === "") {
    throw new Error("Expected a program argument");
  }
  return word;
}
async function json<T>(path: string | undefined): Promise<T> {
  const file = Bun.file(required(path));
  if (file.size > MAX_PLAN_BYTES) {
    throw new Error("Program input too large");
  }
  return await file.json();
}

async function build(path: string, objective: CheckObjective): Promise<ReactionPlan> {
  const raw = await buildSource(path);
  const source: Source = JSON.parse(JSON.stringify(raw));
  const plan = compileProgram(source, objective);
  requireFit(plan);
  return plan;
}

async function local(words: string[], options: Options): Promise<unknown> {
  const [action, file, fixture] = words;
  const objective = await json<CheckObjective>(options.spec);
  if (action === "build") {
    const plan = await build(required(file), objective);
    if (options.output !== undefined) {
      publish(Bun.fileURLToPath(Bun.pathToFileURL(options.output)), `${JSON.stringify(plan)}\n`);
      return { built: options.output };
    }
    return plan;
  }
  const plan = verifyReactions(await json(file), objective);
  requireFit(plan);
  if (action === "check") {
    return { ok: true, subscriptions: plan.subscriptions, objective: plan.objective };
  }
  if (action === "run") {
    return await programs(required(options.root), {
      action,
      id: required(options.id),
      plan,
      subject: required(fixture),
    });
  }
  if (action === "test") {
    return await simulateProgram(plan, await json(fixture));
  }
  const history = await json<History>(fixture);
  if (JSON.stringify(history.admission.plan) !== JSON.stringify(plan)) {
    throw new Error("Replay plan mismatch");
  }
  return replay({ ...history, admission: { ...history.admission, plan, objective } });
}

async function command(words: string[]): Promise<Command> {
  const [action, id, argument] = words;
  if (action === "init" || action === "list" || action === "inventory") {
    return { action, id: "" };
  }
  const base = { action: required(action), id: required(id) };
  if (action === "answer" || (action === "recover" && argument !== undefined)) {
    return { ...base, receipt: await json(argument) };
  }
  if (action === "observe") {
    return { ...base, observation: await json(argument) };
  }
  if (!["recover", "show", "cancel", "archive", "replay", "drain-copy"].includes(base.action)) {
    throw new Error("Unsupported program command");
  }
  return base;
}

async function programClient(words: string[], options: Options): Promise<unknown> {
  const [action] = words;
  if (
    action === "build" ||
    action === "check" ||
    action === "test" ||
    action === "run" ||
    (action === "replay" && options.spec !== undefined)
  ) {
    return await local(words, options);
  }
  return await programs(required(options.root), await command(words));
}

export { programClient };
