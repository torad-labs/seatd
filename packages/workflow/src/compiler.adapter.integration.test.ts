import { expect, test } from "bun:test";
import { buildSource, buildWorkflow } from "./compiler.adapter.ts";
import type { Artifact, Invocation, WorkflowPlan } from "./plan.types.ts";
import { type CheckObjective, compileProgram, type Source, verifyReactions } from "./reactions.policy.ts";
import { verifyPlan } from "./verify.policy.ts";

const EXAMPLES = `${import.meta.dir}/../../../examples/workflows`;

async function withTree<T>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-workflow.XXXXXXXX"]);
  if (!made.success) {
    throw new Error(made.stderr.toString());
  }
  const directory = made.stdout.toString().trim();
  using _fixture = {
    [Symbol.dispose](): void {
      const removed = Bun.spawnSync(["rm", "-rf", "--", directory]);
      if (!removed.success) {
        throw new Error(removed.stderr.toString());
      }
    },
  };
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(`${directory}/${name}`, text)));
  return await run(directory);
}

function pinned(plan: WorkflowPlan, id: string): Artifact {
  const node = plan.nodes[id];
  if (node === undefined || !("artifact" in node)) {
    throw new Error(`Missing artifact: ${id}`);
  }
  return node.artifact;
}

function invoke(artifact: Artifact, input: Invocation): unknown {
  const child = Bun.spawnSync([process.execPath, "--no-install", "-e", artifact.code], {
    stdin: new TextEncoder().encode(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  return JSON.parse(child.stdout.toString());
}

test("the research plan carries its checks, exact waits, corrections, gate and success cases", async () => {
  const plan = await buildWorkflow(`${EXAMPLES}/research.ts`);
  const report = verifyPlan(JSON.parse(JSON.stringify(plan)));
  expect(report).toMatchObject({ ok: true, demand: { sessions: 2, slots: 2, escalations: 1 } });
  expect(plan.nodes.draft).toMatchObject({ deadlineMs: 1_800_000, attempts: 2 });
  expect(plan.nodes.lock).toMatchObject({ requires: ["approval"] });
  expect(plan.cases.map((record) => record.terminal)).toEqual(["end", "end", "abort"]);
  const receipt = await withTree({ "receipt.json": '{"ok":true}' }, (tree) =>
    Promise.resolve(invoke(pinned(plan, "receipt"), { id: "measure-1", inputs: [`${tree}/receipt.json`] })),
  );
  expect(receipt).toEqual({ outcome: "accepted", output: { ok: true } });
});

test("the closeout plan runs its pinned decision against both recorded cases", async () => {
  const plan = await buildWorkflow(`${EXAMPLES}/closeout.ts`);
  const questions = pinned(plan, "questions");
  const calls = plan.cases.slice(0, 2).map((record) => {
    const input = record.facts.find((fact) => fact.node === "wrapup")?.output.questions;
    if (input === undefined) {
      throw new Error("Missing recorded questions");
    }
    return invoke(questions, { id: record.name, inputs: [input] });
  });
  expect(calls).toEqual([
    { outcome: "open", output: {} },
    { outcome: "none", output: {} },
  ]);
  expect(plan.nodes.draft).toMatchObject({ reads: [{ node: "brainstorm" }, { fallback: { answers: [] } }] });
});

const ENTRY = `import { workflow, decision, implementation } from "@seatd/workflow";
export default workflow("portable",decision("run",{
  outcomes:["done"],run:implementation("./worker.ts","decide"),result:{revision:"string"}
}));`;
const WORKER = `import {revision} from "./value.ts";
export function decide({id,inputs}) {
  if (!Object.isFrozen(inputs[0])) throw Error("mutable");
  return {outcome:"done",output:{revision,id}};
}`;

test("a standalone project needs no installation; replacing an import changes only a new pin", async () => {
  const old = await withTree(
    { "flow.ts": ENTRY, "worker.ts": WORKER, "value.ts": 'export const revision="one"' },
    async (tree) => {
      const first = await buildWorkflow(`${tree}/flow.ts`);
      await Bun.write(`${tree}/value.ts`, 'export const revision="two"');
      const second = await buildWorkflow(`${tree}/flow.ts`);
      expect(pinned(first, "run").sha256).not.toBe(pinned(second, "run").sha256);
      return first;
    },
  );
  const artifact = pinned(old, "run");
  expect(invoke(artifact, { id: "once", inputs: [{}] })).toEqual({
    outcome: "done",
    output: { revision: "one", id: "once" },
  });
  expect(verifyPlan(old).ok).toBe(true);
  const run = {
    ...old.nodes.run,
    artifact: { ...artifact, code: `${artifact.code}throw Error("do not run");` },
  };
  expect(verifyPlan({ ...old, nodes: { ...old.nodes, run } })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "artifact" }],
  });
});

const PROGRAM = `import { on, program } from "@seatd/workflow/program";
export default program({
  name: "proofs", initial: {}, reducers: [],
  rules: [
    on({ id: "open", when: "program.started" }, ({ request }) => request("draft", {})),
    on({ id: "check", when: "written" }, ({ request }) => request("inspect", {})),
    on({ id: "close", when: "accepted" }, ({ stop }) => stop("success")),
  ],
});`;

test("a standalone SDK build pins the host route without changing the declared request", async () => {
  const raw = await withTree({ "plan.ts": PROGRAM }, (tree) => buildSource(`${tree}/plan.ts`));
  const source: Source = JSON.parse(JSON.stringify(raw));
  const objective: CheckObjective = {
    action: "draft",
    timeoutMs: 100,
    contract: {
      scope: "proof",
      proof: "accepted",
      limit: 2,
      effects: {
        draft: { input: {}, outcomes: { written: {} } },
        local: { input: {}, outcomes: { written: {} } },
        inspect: { input: {}, outcomes: { accepted: {} } },
      },
    },
    routes: [{ action: "draft", redirect: "local" }],
  };
  const plan = compileProgram(source, objective);
  const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective);
  expect(restored).toEqual(plan);
  expect(restored).toMatchObject({
    version: 2,
    bank: { "program.started": { intent: { action: "draft" } } },
    objective: { routes: objective.routes },
  });
  expect(() => verifyReactions({ ...plan, version: 5 }, objective)).toThrow("rebuild");
});

const CHECKED = `import { agent, all, session, workflow, activity, implementation, flow } from "@seatd/workflow";
const seat = name => session(name, {
  adapter: "acp", interfaces:["conversation@1"], actions:["input"], workspace:"isolated", cwd:".", argv:["agent"]
});
const run = implementation("./checker.ts", "verify");
const candidate = agent("candidate", {
  session: seat("producer"), deadline:"1h", result:{commit:"string"},
  verifier: {session: seat("reviewer"), deadline:"2h", prompt:"Review the candidate."},
  check: {run, effect:"read", deadline:"1m"},
});
export default workflow("verified",flow(
  all(candidate,agent("other",{session:seat("peer"),deadline:"1m"})),
  activity("write",{run,deadline:"1m",effect:"keyed",reads:[candidate.output.commit]}),
  activity("notify",{run,deadline:"10s"}),
));`;
/** Publishing the checked report is a step of ours, with no program of the author's to blame. */
const UNTOLD = /: candidate\.check, notify, write\.$/u;
const CHECKER = `export function verify({inputs:[report]}) {
  return {outcome:"accepted",output:{ok:report.commit==="tested"}};
}`;

test("a checked arm publishes the original report only after two positive verdicts", async () => {
  const plan = await withTree({ "flow.ts": CHECKED, "checker.ts": CHECKER }, (tree) =>
    buildWorkflow(`${tree}/flow.ts`),
  );
  expect(verifyPlan(plan)).toMatchObject({ ok: true, demand: { slots: 3 } });
  expect(plan.nodes["candidate.verifier"]).toMatchObject({ session: "reviewer" });
  expect(plan.nodes["candidate.check"]).toMatchObject({ effect: "read" });
  expect(plan.nodes.write).toMatchObject({ effect: "keyed" });
  expect(plan.nodes.notify).toMatchObject({ effect: "reconcile" });
  const report = { commit: "tested" };
  const untold = (value: WorkflowPlan): string[] => {
    const verdict = verifyPlan({ ...value, resolver: { pool: ["peer"], attempts: 1, deadlineMs: 1000 } });
    if (!verdict.ok) {
      throw new Error("the plan does not hold");
    }
    return verdict.assumptions.filter((line) => line.includes("no diagnostic"));
  };
  expect(untold(plan)).toEqual([expect.stringMatching(UNTOLD)]);
  const loud = CHECKED.replaceAll("{run,", '{run, diagnostic:"stderr",');
  const told = await withTree({ "flow.ts": loud, "checker.ts": CHECKER }, (tree) =>
    buildWorkflow(`${tree}/flow.ts`),
  );
  expect(untold(told)).toEqual([]);
  const receipt = invoke(pinned(plan, "candidate.check"), { id: "verify", inputs: [report] });
  expect(receipt).toEqual({ outcome: "accepted", output: { ok: true } });
  const task = pinned(plan, "candidate");
  const inputs = [report, { ok: true }, { ok: true }];
  expect(invoke(task, { id: "publish", inputs })).toEqual({ outcome: "accepted", output: report });
  expect(() => invoke(task, { id: "reject", inputs: [report, { ok: false }] })).toThrow("unverified report");
  const self = { ...plan.nodes["candidate.verifier"], session: "producer" };
  expect(verifyPlan({ ...plan, nodes: { ...plan.nodes, "candidate.verifier": self } })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "verification" }],
  });
  const gate = "candidate.check.passed";
  const bypass = { ...plan.nodes[gate], isNegated: true };
  expect(verifyPlan({ ...plan, nodes: { ...plan.nodes, [gate]: bypass } })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "verification" }],
  });
  const write = { ...plan.nodes.write, effect: "repeat" };
  expect(verifyPlan({ ...plan, nodes: { ...plan.nodes, write } })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "effect" }],
  });
});

test("a checker must exist and all its imports must be static", async () => {
  await withTree({ "flow.ts": ENTRY }, async (tree) => {
    const entry = `${tree}/flow.ts`;
    await expect(buildWorkflow(entry)).rejects.toThrow();
    const worker = `export function decide({ inputs }) {
      return import(inputs[0]);
    }`;
    await Bun.write(`${tree}/worker.ts`, worker);
    await expect(buildWorkflow(entry)).rejects.toThrow("static imports");
  });
});

const LIBRARY = {
  name: "@local/tiles",
  abi: 1,
  source: `export { workflow } from "@seatd/workflow";
    export { program } from "@seatd/workflow/program";
    export { fragment } from "@seatd/workflow/fragments";`,
} as const;

test("a supplied library shares all three embedded APIs without a package installation", async () => {
  const entry = `import { workflow } from "@seatd/workflow";
    import { program } from "@seatd/workflow/program";
    import { fragment } from "@seatd/workflow/fragments";
    import * as api from "@local/tiles";
    export default workflow === api.workflow && program === api.program && fragment === api.fragment;`;
  await withTree({ "flow.ts": entry }, async (tree) => {
    const path = `${tree}/flow.ts`;
    expect(await buildSource(path, [LIBRARY])).toBe(true);
    await expect(buildSource(path)).rejects.toThrow("@local/tiles");
  });
});

test("a named implementation pins transitive module source into a standalone plan", async () => {
  const entry = ENTRY.replace("./worker.ts", "worker");
  const worker = { name: "worker", source: WORKER.replace("./value.ts", "value"), abi: 1 } as const;
  const value = { name: "value", source: 'export const revision="red"', abi: 1 } as const;
  const plan = await withTree({ "flow.ts": entry }, (tree) =>
    buildWorkflow(`${tree}/flow.ts`, [worker, value]),
  );
  expect(invoke(pinned(plan, "run"), { id: "tile", inputs: [{}] })).toMatchObject({
    output: { revision: "red" },
  });
});

test("module names, ABI and transitive imports are checked before construction", async () => {
  const entry = 'import "@local/tiles"; export default true;';
  await withTree({ "flow.ts": entry, "other.ts": "export default true;" }, async (tree) => {
    const path = `${tree}/flow.ts`;
    const newer: typeof LIBRARY = JSON.parse(JSON.stringify({ ...LIBRARY, abi: 2 }));
    await expect(buildSource(path, [newer])).rejects.toThrow("ABI");
    await expect(buildSource(path, [LIBRARY, LIBRARY])).rejects.toThrow("Duplicate");
    for (const name of ["@seatd/workflow", "@seatd/workflow/program", "@seatd/workflow/fragments"]) {
      await expect(buildSource(path, [{ ...LIBRARY, name }])).rejects.toThrow("Reserved");
    }
    const load = (source: string): Promise<unknown> => buildSource(path, [{ ...LIBRARY, source }]);
    await expect(load('import "unlisted";')).rejects.toThrow("unlisted");
    await expect(load('import "../../other.ts";')).rejects.toThrow("other.ts");
    await expect(load('await import("@seatd/workflow");')).rejects.toThrow("static imports");
  });
});
