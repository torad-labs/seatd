import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { evalExpr } from "./expr-eval.policy.ts";
import {
  type CheckObjective,
  compileProgram,
  type Source,
  verifyProgramPlan,
  verifyReactions,
} from "./reactions.policy.ts";

const PROGRAM = `import { on, program } from "@seatd/program";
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

test("buildProgram compiles source with capabilities, cluster, and expr directly", async () => {
  const entry = `
    import { on, program, reduce, spec } from "@seatd/program";
    import { cap } from "@seatd/program/capabilities";
    import { cluster } from "@seatd/program/cluster";
    import { expr } from "@seatd/program/expr";
    const group = cluster("desk", {
      caps: [cap.service("checker", { mode: "shared-service", revision: "1", capacity: 1, queue: 2, actions: ["verify"] })],
      wires: [],
      budget: { maxActions: 2, timeoutMs: 1000 },
    });
    export default program({
      name: "unified",
      caps: group.caps,
      clusters: [group.spec],
      specs: [spec("gate", {
        observes: ["program.started", "verified"],
        state: {},
        initial: "idle",
        successStates: ["passed"],
        states: {
          idle: { kind: "cold", on: { "program.started": "checking" } },
          checking: { kind: "hot", on: { verified: [{ to: "passed", guard: expr.eq(expr.event("ok"), expr.lit(true)) }, { to: "failed" }] } },
          passed: { kind: "cold" },
          failed: { kind: "cold" },
        },
      })],
      initial: { target: "" },
      reducers: [reduce({ id: "load", when: "program.started" }, { target: "subject" })],
      rules: [
        on({ id: "open", when: "program.started" }, ({ request }) => request("verify", { target: "target" })),
        on({ id: "close", when: "verified" }, ({ match, stop }) => match([
          { guard: expr.eq(expr.event("ok"), expr.lit(true)), intent: stop("success") },
          { intent: stop("failure") },
        ])),
      ],
    });`;
  const objective: CheckObjective = {
    action: "verify",
    timeoutMs: 1000,
    caps: [
      {
        id: "checker",
        kind: "service",
        mode: "shared-service",
        revision: "1",
        capacity: 1,
        queue: 2,
        actions: ["verify"],
      },
    ],
    contract: {
      scope: "desk",
      limit: 2,
      proof: "verified",
      effects: {
        verify: { input: { target: "string" }, outcomes: { verified: { ok: "boolean" } } },
      },
    },
  };
  const plan = await withTree({ "plan.ts": entry }, (tree) => buildProgram(`${tree}/plan.ts`, objective));
  expect(plan).toMatchObject({ version: 2, name: "unified" });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
});

test("buildProgram lowers monitor() and verifies against ProgramObjective via verifyProgramPlan", async () => {
  const entry = `
    import { monitor, on, port, program, stop } from "@seatd/program";
    import { cap } from "@seatd/program";
    const Checked = port<{ ok: boolean }>("Checked", { ok: "boolean" });
    const Checker = cap.program("checker", {
      cmd: ["true"], io:"jsonl",
      actions: { verify: { input: { subject: "string" }, outcomes: { Checked: Checked.schema } } },
    });
    const Gate = monitor("gate", {
      observes: ["program.started", Checked],
      state: {},
      initial: "idle",
      successStates: ["passed"],
      states: {
        idle: { kind: "cold", on: { "program.started": "checking" } },
        checking: {
          kind: "hot",
          on: { Checked: (ev) => (ev.ok ? "passed" : "failed") },
        },
        passed: { kind: "cold" },
        failed: { kind: "cold" },
      },
    });
    export default program({
      name: "monitored",
      caps: [Checker],
      specs: [Gate],
      initial: {},
      rules: [
        on({ when: "program.started", requests: [Checker.actions.verify] }, start =>
          Checker.actions.verify({ subject: start.subject }),
        ),
        on({ when: Checked, stops: ["success", "failure"] }, (ev) =>
          ev.ok ? stop("success") : stop("failure"),
        ),
      ],
    });`;
  const plan = await withTree({ "plan.ts": entry }, (tree) => buildProgram(`${tree}/plan.ts`));
  expect(plan.specs).toHaveLength(1);
  expect(plan.specs?.[0]?.name).toBe("gate");
  const invalid = entry.replace('initial: "idle"', 'initial: "Checked"');
  await withTree({ "plan.ts": invalid }, async (tree) => {
    await expect(buildProgram(`${tree}/plan.ts`)).rejects.toThrow(
      "plan.ts:9:18: gate: unknown initial state Checked",
    );
  });
  expect(verifyProgramPlan(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
});

test("a payload field named length is read as that field, and an array's length is counted", async () => {
  const entry = `import { on, port, program, reduce, stop } from "@seatd/program";
    const Measured = port("Measured", { length: "number", parts: { kind: "array", element: "string", maxLength: 8 } });
    const lengthOf = (sample: { length: number }) => sample.length;
    export default program({
      name: "measure",
      effects: { measure: { input: {}, outcomes: { Measured: Measured.schema } } },
      initial: { whole: 0, helped: 0, taken: 0, parts: 0 },
      reducers: [
        reduce(Measured, (state, event) => {
          const { length } = event;
          return { whole: event.length, helped: lengthOf(event), taken: length, parts: event.parts.length };
        }),
      ],
      rules: [
        on({ id: "open", when: "program.started" }, ({ request }) => request("measure", {})),
        on({ id: "close", when: Measured, stops: ["success"] }, () => stop("success")),
      ],
    });`;
  const plan = await withTree({ "plan.ts": entry }, (tree) => buildProgram(`${tree}/plan.ts`));
  const sample = { length: 40, parts: ["left", "right"] };
  const computed = Object.entries(plan.reducers?.Measured?.compute ?? {}).map(([key, expression]) => [
    key,
    evalExpr(expression, { state: {}, event: sample }),
  ]);
  expect(Object.fromEntries(computed)).toEqual({
    whole: sample.length,
    helped: sample.length,
    taken: sample.length,
    parts: sample.parts.length,
  });
});

const LIBRARY = {
  name: "@local/tiles",
  abi: 1,
  source: `export { program, on } from "@seatd/program";
    export { program as programV2 } from "@seatd/program/program";
    export { fragment } from "@seatd/program/fragments";
    export { cap } from "@seatd/program/capabilities";
    export { cluster } from "@seatd/program/cluster";
    export { expr } from "@seatd/program/expr";`,
} as const;

test("a supplied library shares the embedded program APIs without a package installation", async () => {
  const entry = `import { program } from "@seatd/program";
    import { program as programV2 } from "@seatd/program/program";
    import { fragment } from "@seatd/program/fragments";
    import { cap } from "@seatd/program/capabilities";
    import { cluster } from "@seatd/program/cluster";
    import { expr } from "@seatd/program/expr";
    import * as api from "@local/tiles";
    export default program === api.program && programV2 === api.programV2 && fragment === api.fragment && cap === api.cap && cluster === api.cluster && expr === api.expr;`;
  await withTree({ "flow.ts": entry }, async (tree) => {
    const path = `${tree}/flow.ts`;
    expect(await buildSource(path, [LIBRARY])).toBe(true);
    await expect(buildSource(path)).rejects.toThrow("@local/tiles");
  });
});

test("a supplied bundle keeps its own callback implementations", async () => {
  const library = {
    ...LIBRARY,
    source: `function on(signature, handler) { return handler({ value: signature.id }); }
 export const result = on({id:"bundled"}, ({ value }) => {
   if (value !== undefined) { return value; }
   return "empty";
 });`,
  };
  const entry = 'import { result } from "@local/tiles"; export default result;';
  const result = await withTree({ "flow.ts": entry }, (tree) => buildSource(`${tree}/flow.ts`, [library]));
  expect(result).toBe("bundled");
});

test("supplied modules can construct rules through a re-exported SDK alias", async () => {
  const library = {
    ...LIBRARY,
    source: `import { on as make } from "@seatd/program/program";
      export { make as on };
      export function finish(label) {
        return make({ id: "finish", when: "closed" }, ({ stop: end }) => {
          if (label !== undefined) { return end(label); }
          return end("failure");
        });
      }`,
  };
  const entry = 'import { finish } from "@local/tiles"; export default finish("success");';
  const result = await withTree({ "flow.ts": entry }, (tree) => buildSource(`${tree}/flow.ts`, [library]));
  const impure = entry.replace('finish("success")', "finish(Math.random())");
  await withTree({ "flow.ts": impure }, async (tree) => {
    await expect(buildSource(`${tree}/flow.ts`, [library])).rejects.toThrow("impure");
  });
  expect(result).toEqual({
    id: "finish",
    when: "closed",
    intent: { kind: "stop", disposition: "success" },
  });
});

test("bundled constructor guards can use a renamed SDK expression import", async () => {
  const library = {
    ...LIBRARY,
    source: `import { on } from "@seatd/program/program";
      import { expr as expr4 } from "@seatd/program/expr";
      export const rule = on({ id: "finish", when: "closed" }, ({ match, stop }) => match([
        { guard: expr4.state("validObservation"), intent: stop("success") },
        { intent: stop("failure") }
      ]));`,
  };
  const entry = 'import { rule } from "@local/tiles"; export default rule.intent.branches[0].guard;';
  const guard = await withTree({ "flow.ts": entry }, (tree) => buildSource(`${tree}/flow.ts`, [library]));
  expect(guard).toEqual({ op: "state", path: ["validObservation"] });
});

test("module names, ABI and transitive imports are checked before construction", async () => {
  const entry = 'import "@local/tiles"; export default true;';
  await withTree({ "flow.ts": entry, "other.ts": "export default true;" }, async (tree) => {
    const path = `${tree}/flow.ts`;
    const newer: typeof LIBRARY = JSON.parse(JSON.stringify({ ...LIBRARY, abi: 2 }));
    await expect(buildSource(path, [newer])).rejects.toThrow("ABI");
    await expect(buildSource(path, [LIBRARY, LIBRARY])).rejects.toThrow("Duplicate");
    for (const name of [
      "@seatd/program",
      "@seatd/program/program",
      "@seatd/program/fragments",
      "@seatd/program/capabilities",
      "@seatd/program/cluster",
      "@seatd/program/expr",
    ]) {
      await expect(buildSource(path, [{ ...LIBRARY, name }])).rejects.toThrow("Reserved");
    }
    const load = (source: string): Promise<unknown> => buildSource(path, [{ ...LIBRARY, source }]);
    await expect(load('import "unlisted";')).rejects.toThrow("unlisted");
    await expect(load('import "../../other.ts";')).rejects.toThrow("other.ts");
    await expect(load('await import("@seatd/program");')).rejects.toThrow("static imports");
  });
});

test("composition diagnostics point to the actual rule in its declaring module, not the host or the port", async () => {
  const files = {
    "entry.ts": `import {compose,fragment} from "@seatd/program/fragments";
import {work} from "./rules.ts";
export default compose("desk",[fragment("stage",work)],{terminals:["stage"]});`,
    "rules.ts": `import {on,port,program,stop} from "@seatd/program";
const End=port("Finished",{});
const start=on({id:"prepare",when:"program.started"},({request})=>request("inspect",{}));
const finish=on({id:"complete",when:End,reads:["missing"],stops:["success"]},()=>stop("success"));
export const work=program({name:"inner",effects:{inspect:{input:{},outcomes:{Finished:{}}}},rules:[start,finish]});`,
  };
  await withTree(files, async (dir) => {
    await expect(buildProgram(`${dir}/entry.ts`)).rejects.toThrow("rules.ts:4:14:");
    await Bun.write(`${dir}/rules.ts`, files["rules.ts"].replace('reads:["missing"],', ""));
    const plan = await buildProgram(`${dir}/entry.ts`);
    expect(plan.bank.Finished?.id).toBe("stage.complete");
    expect(JSON.stringify(plan)).not.toContain(dir);
  });
});

test("semantic checks resolve imported port values and qualified IDs without persisting build positions", async () => {
  const files = {
    "ports.ts": 'import {port} from "@seatd/program"; export const Reply=port("response.accepted",{});',
    "parts.ts": `import {on,program} from "@seatd/program";
import {Reply as Answer} from "./ports.ts";
const send=on({id:"load",when:"program.started"},({request})=>request("read",{}));
const action=on({id:"publish",when:Answer.name},({request})=>request("missing",{}));
const done=on({id:"answer",when:"saved"},({stop})=>stop("success"));
export const work=program({name:"inner",effects:{read:{input:{},outcomes:{[Answer.name]:{}}},save:{input:{},outcomes:{saved:{}}}},rules:[send,action,done]});`,
    "entry.ts": `import {compose,fragment} from "@seatd/program/fragments";
import {work} from "./parts.ts";
export default compose("outer",[fragment("writer",work)],{terminals:["writer"]});`,
  };
  await withTree(files, async (directory) => {
    await expect(buildProgram(`${directory}/entry.ts`)).rejects.toThrow(
      "parts.ts:4:14: writer.publish: response.accepted: undeclared effect",
    );
  });
});

function variableSignature(handler: string): string {
  return `
import { on, program, stop } from "@seatd/program";
const start = { id: "begin", when: "program.started" } as const;
const labels = ["success","failure"] as const;
const sig = { id:"judge", when:"reported", stops:labels } as const;
const rules=[
  on(start,({request})=>request("inspect",{})),
  on(sig,${handler}),
];
export default program({name:"clock",rules,effects:{
  inspect:{input:{},outcomes:{reported:{expiresAt:"string",now:"string"}}}
}});
`;
}
const judgment = `row => row.expiresAt < row.now
  ? stop("failure")
  : stop("success")`;
const variablePosition = /plan\.ts:\d+:\d+:/u;

test("local constant signatures are lowered, and constructor callbacks are inspected before invocation", async () => {
  const plan = await withTree({ "plan.ts": variableSignature(judgment) }, (dir) =>
    buildProgram(`${dir}/plan.ts`),
  );
  expect(plan.bank.reported?.intent).toMatchObject({ kind: "match" });
  for (const body of [
    "({ stop }) => Math.random() > 0.5 ? stop( 'success' ) : stop( 'failure' )",
    '({ stop }) => stop(Date.now() ? "success" : "failure")',
    '({stop})=>{ globalThis.sideEffect=1;return stop("success") }',
    "row=>globalThis.fetch(row.now)",
    '({ [Date.now()]: stop }) => stop("success")',
    '({ stop }) => stop(delete start.id ? "success" : "failure")',
  ]) {
    const text = variableSignature(body);
    await withTree({ "plan.ts": text }, async (dir) => {
      await expect(buildProgram(`${dir}/plan.ts`)).rejects.toThrow(variablePosition);
    });
  }
});

test("indirect SDK invocation cannot execute callbacks missed by syntax lowering", async () => {
  const text = variableSignature(`({ stop }) => {
    throw Error("must not execute");
  }`)
    .replace("const rules=", "const indirect = on; const rules=")
    .replace("on(sig,", "indirect(sig,");
  await withTree({ "plan.ts": text }, async (dir) => {
    await expect(buildProgram(`${dir}/plan.ts`)).rejects.toThrow("Unchecked program handler");
  });
});

test("module constructor callbacks get the same purity rules as local declarations", async () => {
  const code = variableSignature(`({ stop }) =>
    stop(Math.random() ? "success" : "failure")`);
  const lib = { ...LIBRARY, source: code };
  const entry = 'export {default} from "@local/tiles";';
  await withTree({ "plan.ts": entry }, async (dir) => {
    await expect(buildProgram(`${dir}/plan.ts`, undefined, { modules: [lib] })).rejects.toThrow("impure");
  });
});

test("a required receipt counterexample cites the branching rule, not the successful terminal", async () => {
  const source = `import {on,emit,program,stop,port} from "@seatd/program";
const Finish=port("Finish");
const save={id:"store",when:"Ready"};
export default program({name:"collection",requiredReceipts:[{action:"save",outcome:"Saved"}],
effects:{read:{input:{},outcomes:{Ready:{optional:"boolean"}}},save:{input:{},outcomes:{Saved:{}}}},emits:{Finish:{}},
rules:[
  on({id:"open",when:"program.started"},({request})=>request("read",{})),
  on(save,({request,emit,match})=>match([{guard:{op:"event",path:["optional"]},intent:emit("Finish")},{intent:request("save",{})}])),
  on({when:"Saved",emits:[Finish]},()=>emit(Finish,{})),
  on({when:Finish,stops:["success"]},()=>stop("success")),
]});`;
  await withTree({ "plan.ts": source }, async (dir) => {
    await expect(buildProgram(`${dir}/plan.ts`)).rejects.toThrow("plan.ts:8:3: MISSING_RECEIPT:");
  });
});

test("constructor captures must be pure and expression builders must be SDK imports", async () => {
  const prefix = 'import {on} from "@seatd/program";';
  const signature = '{ id: "finish", when: "Ready" }';
  const finish = `export default on(${signature}, ({ stop }) => stop(choice ? "success" : "failure"));`;
  for (const definition of [
    "const lucky=Math.random()>0.5; const choice=lucky;",
    "const choice=Date.now();",
    "let choice=true;",
  ]) {
    await withTree({ "plan.ts": prefix + definition + finish }, async (dir) => {
      await expect(buildSource(`${dir}/plan.ts`)).rejects.toThrow("impure");
    });
  }
  const expression = `on(${signature}, ({ stop }) => stop("success", expr.lit(true)))`;
  for (const code of [
    `function make(choice){return ${finish.slice("export default ".length)}} export default make(Math.random()>0.5);`,
    `function make(choice=true){return ${finish.slice("export default ".length)}} export default make(Date.now());`,
    `const expr={lit:()=>Math.random()}; export default ${expression};`,
    `import {expr} from "@seatd/program/expr"; function make(expr){return ${expression}} export default make({lit:()=>Date.now()});`,
  ]) {
    await withTree({ "plan.ts": prefix + code }, async (dir) => {
      await expect(buildSource(`${dir}/plan.ts`)).rejects.toThrow("impure");
    });
  }
  const safe = `${prefix}
    import { expr as data } from "@seatd/program/expr";
    const chosen = true;
    const choice = chosen;
    export default on(${signature}, ({ stop }) => stop("success", data.lit(choice)));`;
  const result = await withTree({ "plan.ts": safe }, (dir) => buildSource(`${dir}/plan.ts`));
  expect(result).toMatchObject({ intent: { disposition: "success", evidence: { op: "lit", value: true } } });
});

test("constructor declarations retain imported and parameter permission lists", async () => {
  const entry = `import {on} from "@seatd/program";
import {fields} from "./fields.ts";
function make(operations){
  return on({id:"begin",when:"program.started",reads:fields,requests:operations},({request})=>request("read",{key:"key"}));
}
export default make(["read"]);`;
  const files = { "fields.ts": 'export const fields=["key"];', "plan.ts": entry };
  const rule = await withTree(files, (dir) => buildSource(`${dir}/plan.ts`));
  expect(rule).toMatchObject({ reads: ["key"], requests: ["read"], intent: { action: "read" } });
  const invalid = entry.replace(
    "reads:fields,requests:operations",
    'stops:["done"],successStops:["failure"]',
  );
  await withTree({ ...files, "plan.ts": invalid }, async (dir) => {
    await expect(buildSource(`${dir}/plan.ts`)).rejects.toThrow("invalid successful terminal");
  });
});

test("a failed receipt points at the handler accepting the loss, not the issuing rule", async () => {
  const entry = (disposition: "failure" | "success"): string => `import {on,program} from "@seatd/program";
export default program({name:"write",requiredReceipts:[{action:"save",outcome:"Saved"}],
effects:{save:{input:{},outcomes:{Saved:{},Lost:{}}}},rules:[
  on({id:"store",when:"program.started"},({request})=>request("save",{})),
  on({id:"done",when:"Saved"},({stop})=>stop("success")),
  on({id:"lost",when:"Lost"},({stop})=>stop("${disposition}")),
]});`;
  await withTree({ "plan.ts": entry("success") }, async (dir) => {
    await expect(buildProgram(`${dir}/plan.ts`)).rejects.toThrow("plan.ts:6:3: MISSING_RECEIPT:");
  });
  const plan = await withTree({ "plan.ts": entry("failure") }, (dir) => buildProgram(`${dir}/plan.ts`));
  expect(plan.objective.contract?.proof).toBe("Saved");
});
