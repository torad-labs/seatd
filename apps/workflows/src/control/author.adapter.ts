import { MAX_WORKFLOW_PLAN_BYTES as MAX_PLAN_BYTES } from "@seatd/client/workflow-frames";
import { type AuthorModule, buildProgram } from "@seatd/program/compiler";
import type { CheckObjective, ReactionPlan } from "@seatd/program/reactions";
import { publish } from "../adapters/host-files/workflow-files.adapter.ts";
import { requireFit } from "./workflow-frames.policy.ts";

interface Options {
  modules: string | undefined;
  map: string | undefined;
  spec: string | undefined;
  output: string | undefined;
}

function hash(source: string): string {
  return Bun.CryptoHasher.hash("sha256", source, "hex");
}

async function read<T>(path: string): Promise<T> {
  const file = Bun.file(path);
  if (file.size > MAX_PLAN_BYTES) {
    throw new Error("Authoring input too large");
  }
  return await file.json();
}
async function libraries(path: string | undefined): Promise<readonly AuthorModule[]> {
  if (path === undefined) {
    return [];
  }
  const sources = await read<AuthorModule[]>(path);
  if (!Array.isArray(sources)) {
    throw new Error("Expected a list of author modules");
  }
  return sources;
}

function lowering(plan: ReactionPlan): unknown {
  const rules = Object.values(plan.bank).map(({ id, when, intent }) => {
    const names = id.split(".");
    const local = names.pop();
    const rule = plan.bank[when];
    return {
      id,
      instance: names.join("."),
      local,
      when,
      intent,
      reducer: plan.reducers?.[when],
      reads: (rule && "reads" in rule && rule.reads) || [],
      requests: (rule && "requests" in rule && rule.requests) || [],
    };
  });
  return {
    rules,
    actions: plan.endpoint?.actions ?? Object.keys(plan.objective.contract?.effects ?? {}),
    catalog: plan.endpoint?.catalog,
    capabilities: plan.caps?.map(({ id, kind, mode }) => ({ id, kind, mode })),
    assumptions: {
      actions: Object.keys(plan.objective.contract?.effects ?? {}),
      evidence: plan.objective.requires ?? [],
    },
    requires: plan.objective.requires,
    timeoutMs: plan.objective.timeoutMs,
  };
}

function pathOf(path: string): string {
  return Bun.fileURLToPath(Bun.pathToFileURL(path));
}

async function compile(
  path: string,
  objective?: CheckObjective,
  modules: readonly AuthorModule[] = [],
): Promise<ReactionPlan> {
  const plan = await buildProgram(path, objective, { modules });
  requireFit(plan);
  return plan;
}

async function author(path: string, options: Options): Promise<unknown> {
  const { spec, output, map } = options;
  const modules = await libraries(options.modules);
  let objective: CheckObjective | undefined;
  if (spec !== undefined) {
    objective = await read<CheckObjective>(spec);
  }
  const plan = await compile(path, objective, modules);
  const bytes = JSON.stringify(plan);
  if (map !== undefined) {
    if (output !== undefined && pathOf(output) === pathOf(map)) {
      throw new Error("Choose separate map and plan files");
    }
    const manifest = {
      name: plan.name,
      version: plan.version,
      digest: hash(bytes),
      entry: hash(await Bun.file(path).text()),
      modules: modules.map(({ name, abi, source: code }) => ({ name, abi, digest: hash(code) })),
      lowering: lowering(plan),
    };
    publish(pathOf(map), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  if (output === undefined) {
    return plan;
  }
  publish(pathOf(output), `${bytes}\n`);
  return { built: output };
}

export { author, compile };
