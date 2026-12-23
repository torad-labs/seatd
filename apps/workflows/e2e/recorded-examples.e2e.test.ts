import { expect, test } from "bun:test";
import { buildWorkflow } from "@seatd/workflow/compiler";
import type { WorkflowCase, WorkflowFact, WorkflowPlan } from "@seatd/workflow/plan";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import type { Effect, Graph } from "../src/run/graph.types.ts";
import { brief } from "../src/run/managed.adapter.ts";
import { compareDecisions } from "../src/run/replay.service.ts";
import { simulate, start, supply } from "../src/run/simulation.service.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PEER = `${import.meta.dir}/_journal-peer.ts`;
const EXAMPLES = `${import.meta.dir}/../../../examples/workflows`;
const LIMIT_MS = 60_000;

async function capture(run: Graph, effect: Effect, fact: WorkflowFact): Promise<WorkflowFact> {
  using dir = replayDirectory();
  const path = `${dir.path}/pipe`;
  const actionId = "acp-input:1:1";
  const text = brief(run, { ...effect, id: actionId });
  const params = { prompt: [{ type: "text", text }] };
  const request = { jsonrpc: "2.0", id: 1, method: "session/prompt", params };
  const cmd = [
    process.execPath,
    PIPE,
    "--check",
    "--v2",
    path,
    "--adapter",
    "acp",
    "--translator",
    "acp",
    "--",
    process.execPath,
    PEER,
    JSON.stringify(fact.output),
  ];
  const env: Record<string, string> = {};
  env.PATH = "/bin:/usr/bin";
  env.HOME = dir.path;
  const child = Bun.spawnSync(cmd, {
    env,
    stdin: new TextEncoder().encode(`${JSON.stringify(request)}\n`),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  const { source } = await Bun.file(`${path}/identity.json`).json();
  const ndjson = await Bun.file(`${path}/journal.ndjson`).text();
  const journal = { ndjson, source, sender: "host", generation: 1, actionId };
  return { ...fact, journal };
}

async function record(plan: WorkflowPlan, scenario: WorkflowCase): Promise<WorkflowCase> {
  const run = start(plan, scenario);
  const jobs: Promise<WorkflowFact>[] = [];
  for (const [index, fact] of scenario.facts.entries()) {
    const effect = run.effects.find((e) => e.node === fact.node && e.state === "intended");
    if (effect?.session === undefined) {
      jobs.push(Promise.resolve(fact));
    } else {
      jobs.push(capture(run, effect, fact));
    }
    if (supply(run, fact, { at: index + 1, expected: undefined }) === undefined) {
      throw new Error(`unreachable fact: ${fact.node}`);
    }
  }
  return { ...scenario, facts: await Promise.all(jobs) };
}

test("fresh lock and measure workers receive the approved revision, not the rejected draft", async () => {
  const plan = await buildWorkflow(`${EXAMPLES}/research.ts`);
  const scenario = plan.cases.find((example) => example.name === "revise after a finding and a rejection");
  if (scenario === undefined) {
    throw new Error("missing revised draft scenario");
  }
  const run = start(plan, scenario);
  for (const [index, fact] of scenario.facts.entries()) {
    supply(run, fact, { at: index + 1, expected: undefined });
  }
  const inputs = run.effects
    .filter((effect) => effect.node === "lock" || effect.node === "measure")
    .map((effect) => JSON.parse(brief(run, effect)).inputs);
  expect(inputs).toEqual([[{ text: "V3" }], [{ text: "V3" }]]);
});

test.each(["research", "closeout"])(
  "the %s workflow simulates all sealed ACP recordings and replays the pinned pure decisions",
  async (name) => {
    const plan = await buildWorkflow(`${EXAMPLES}/${name}.ts`);
    expect(plan.cases.length).toBeGreaterThan(0);
    await Promise.all(
      plan.cases.map(async (scenario) => {
        const fixture = await record(plan, scenario);
        expect(simulate(plan, fixture).status).toBe(scenario.terminal);
        expect(await compareDecisions(plan, fixture, plan)).toMatchObject({
          status: scenario.terminal,
          changes: [],
        });
      }),
    );
  },
  LIMIT_MS,
);
