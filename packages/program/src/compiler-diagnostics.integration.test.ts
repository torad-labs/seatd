import { expect, test } from "bun:test";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { evalExpr } from "./expr-eval.policy.ts";
import { advanceMonitors, initialMonitors } from "./monitor-runtime.policy.ts";
import type { CheckObjective, Expr, ProgramPlan, Source } from "./program.types.ts";
import { compileProgram, verifyLink, verifyReactions } from "./reactions.policy.ts";

const sourceLocation = /example\.ts:\d+:\d+:/u;
const hotTrap = /HOT_TRAP: fresh: .*Busy/u;
const unsealedCut = /UNSEALED_CUT: program.started → Ready/u;
const changedOutcome = /Rejected|changed/u;
async function fixture<T>(source: string, run: (path: string) => Promise<T>): Promise<T> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/program-proof.XXXXXXXX"]);
  if (!made.success) {
    throw new Error(made.stderr.toString());
  }
  const directory = made.stdout.toString().trim();
  const path = `${directory}/example.ts`;
  await using _fixture = {
    async [Symbol.asyncDispose](): Promise<void> {
      await Bun.file(path).delete();
      const removed = Bun.spawnSync(["rmdir", directory]);
      if (!removed.success) {
        throw new Error(removed.stderr.toString());
      }
    },
  };
  await Bun.write(path, source);
  return await run(path);
}
const rejectedLabel = "failure";
const rejectedExit = `stop("${rejectedLabel}")`;
const rejectedRule = `  on({ when: Rejected, stops: ["${rejectedLabel}"] }, () => ${rejectedExit})`;
const declaration = `
import {cap,cluster,port,on,reduce,stop,spec} from "@seatd/program";
const Ready=port<{ok:boolean}>("Ready",{ok:"boolean"});
const Rejected=port("Rejected",{});
const Probe=cap.program("probe",{cmd:["inspect"],actions:{read:{input:{subject:"string"},outcomes:{Ready:{ok:"boolean"},Rejected:{}}}}});
const gate=spec("fresh",{observes:["program.started",Ready,Rejected],state:{key:null},initial:"Idle",successStates:["Passed"],states:{
  Idle:{kind:"cold",on:{"program.started":data=>({to:"Busy",state:{key:data.subject}})}},
  Busy:{kind:"hot",on:{Ready:r=>"Passed",Rejected:r=>"Failed"}},
  Passed:{kind:"cold"},Failed:{kind:"cold"}
}});
export default cluster("inspection",{seats:{probe:Probe},clients:{},budget:{maxActions:4,maxWallMs:5000},wires:[],specs:[gate],
initial:{remaining:2},rules:[
  reduce(Ready,state=>({remaining:state.remaining-1})),
  on({when:"program.started",requests:[Probe.actions.read]},data=>Probe.actions.read({subject:data.subject})),
  on({when:Ready,reads:["remaining"],stops:["reviewable","not-ready"],successStops:["reviewable"]},(data,ctx)=>data.ok && ctx.state.remaining>0 ? stop("reviewable",data) : stop("not-ready")),
${rejectedRule}
]});
`;
function build(text: string): Promise<ProgramPlan> {
  return fixture(text, (path) => buildProgram(path));
}
test("typed declarations become verified controller, reducer and private monitor data", async () => {
  const plan = await build(declaration);
  expect(plan.version).toBe(2);
  expect(plan.bank["program.started"]?.intent).toMatchObject({
    kind: "request",
    action: "probe.read",
    cap: "probe",
    payload: { subject: { op: "event", path: ["subject"] } },
  });
  expect(plan.bank.Ready?.intent).toMatchObject({
    kind: "match",
    branches: [{ guard: { op: "and" }, intent: { label: "reviewable" } }, { intent: { label: "not-ready" } }],
  });
  expect(plan.reducers?.Ready?.compute?.remaining).toEqual({
    op: "sub",
    left: { op: "state", path: ["remaining"] },
    right: { op: "lit", value: 1 },
  });
  const monitors = plan.specs ?? [];
  const opened = advanceMonitors(monitors, initialMonitors(monitors), {
    event: "program.started",
    payload: { subject: "page" },
  });
  expect(opened.fresh).toMatchObject({ values: { key: "page" } });
  expect(advanceMonitors(monitors, opened, { event: "Ready", payload: { ok: true } }).fresh).toMatchObject({
    state: "Passed",
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
});

test("source diagnostics point at the offending expression, before construction", async () => {
  for (const op of [
    "Date.now()",
    "fetch('local')",
    "Math.random()",
    "process.pid",
    "other()",
    "ctx.state.secret",
    "ctx.state.fresh.key",
    "(outer=1)",
    "await other()",
  ]) {
    const text = declaration.replace("ctx.state.remaining", op);
    await expect(build(text)).rejects.toThrow(sourceLocation);
  }
  await expect(
    build(declaration.replace(rejectedExit, `{ while (true) {} return ${rejectedExit} }`)),
  ).rejects.toThrow(sourceLocation);
});

test("only caller-pinned pure helpers inline into the plan", async () => {
  const text = declaration.replace("state.remaining-1", "decrement(state.remaining)");
  await expect(build(text)).rejects.toThrow("unregistered");
  const plan = await fixture(text, (path) =>
    buildProgram(path, undefined, { helpers: { decrement: "n => n - 1" } }),
  );
  expect(plan.reducers?.Ready?.compute?.remaining).toMatchObject({
    op: "sub",
    left: { op: "state", path: ["remaining"] },
  });
});

test("hot trap and unsealed success cut have separate witnesses", async () => {
  await expect(
    build(
      declaration.replace('Ready:r=>"Passed",Rejected:r=>"Failed"', 'Ready:r=>"Busy",Rejected:r=>"Busy"'),
    ),
  ).rejects.toThrow(hotTrap);
  await expect(build(declaration.replace('Ready:r=>"Passed"', 'Ready:r=>"Busy"'))).rejects.toThrow(
    unsealedCut,
  );
});

test("deleting a negative outcome and its resolution cannot weaken the original objective", async () => {
  const full = declaration.replace('cmd:["inspect"]', 'cmd:["inspect"],io:"jsonl"');
  const original = await build(full);
  const reduced = full.replace(",Rejected:{}", "").replace(rejectedRule, "");
  const weaker = await build(reduced);
  expect(weaker.bank.Rejected).toBeUndefined();
  expect(() => verifyReactions(weaker, original.objective)).toThrow(changedOutcome);
  await expect(fixture(reduced, (path) => buildProgram(path, original.objective))).rejects.toThrow(
    "Rejected",
  );
});

test("unbounded human decisions must be explicitly attended", async () => {
  const source: Source = JSON.parse(JSON.stringify(await fixture(declaration, (path) => buildSource(path))));
  const program = {
    ...source,
    rules: source.rules.map((rule) => {
      if (rule.when !== "Ready") {
        return rule;
      }
      return {
        ...rule,
        intent: {
          kind: "choose" as const,
          port: "pick",
          context: [],
          options: {
            pass: { kind: "stop" as const, disposition: "success" as const },
            fail: { kind: "stop" as const, disposition: "failure" as const },
          },
        },
      };
    }),
  };
  expect(() => compileProgram(program)).toThrow("UNBOUNDED_PARK");
  expect(compileProgram({ ...program, mode: "attended" }).objective.mode).toBe("attended");
});

test("multi-capability children preserve grants and reject a closed capacity wait but not a viable OR", async () => {
  const child = await build(
    declaration.replace(
      "clients:{}",
      'clients:{pool:cap.service("pool",{access:"shared",revision:"1",capacity:1,queue:2,actions:{}}).client("local",{use:[]})}',
    ),
  );
  const source: Source = JSON.parse(JSON.stringify(await fixture(declaration, (path) => buildSource(path))));
  const resource = { id: "checkout", capacity: 1 };
  const parent = compileProgram(source);
  const link = { id: "inspect", actions: ["probe.read"], reserveMs: 100, child: child.objective };
  const wait = { id: link.id, producer: link.id, generation: 1, after: [] };
  const objective: CheckObjective = {
    ...parent.objective,
    timeoutMs: 20_000,
    resources: [{ ...resource, held: true }],
    requires: [wait],
    extension: { maxChildren: 2, maxProposals: 2, maxDepth: 1, maxActions: 8, ports: [link] },
  };
  const plan = compileProgram(source, objective);
  expect(verifyLink(plan, link.id, child)).toEqual(child);
  expect(verifyLink(plan, link.id, child).caps).toHaveLength(2);
  const blocked = { ...link, child: { ...child.objective, resources: [resource] } };
  const limits = {
    ...objective.extension,
    maxChildren: 2,
    maxProposals: 2,
    maxDepth: 1,
    maxActions: 8,
    ports: [blocked],
  };
  expect(() => compileProgram(source, { ...objective, extension: limits })).toThrow(
    "WAIT_CYCLE: probe.read → inspect → checkout → probe.read",
  );
  const alternative = compileProgram(source, {
    ...objective,
    requires: [
      { ...wait, anyOf: ["external"] },
      { ...wait, id: "external", producer: "external" },
    ],
    extension: { ...limits, ports: [blocked, { ...link, id: "external" }] },
  });
  expect(alternative.objective.requires).toHaveLength(2);
});

test("a view menu compiles to finite accepted moves, not executable event code", async () => {
  const source = `
import {cap,choose,movePort,on,port,program,stop} from "@seatd/program";
const Ready = port("Ready",{moves:{kind:"array",element:"string",maxLength:2}});
const Accepted = port("Accepted",{move:"string"});
const NextMove = movePort("next",Accepted,["read","skip"]);
const world = cap.program("world",{cmd:["cat"],io:"jsonl",actions:{open:{input:{},outcomes:{Ready:Ready.schema}}}});
export default program({name:"browse",mode:"attended",caps:[world],
  policy:{rule:"pick",role:"patch.author",limit:1,visible:[],checkpoint:"baseline",mode:"control"},
  rules:[
    on({when:"program.started",requests:[world.actions.open]},()=>world.actions.open({})),
    on({id:"pick",when:Ready,chooses:[NextMove]},view=>choose(NextMove,{context:view,options:view.moves})),
    on({when:Accepted,stops:["success"]},move=>stop("success",move))
  ]});
`;
  const plan = await build(source);
  expect(plan.bank.Ready?.intent).toMatchObject({
    fromView: true,
    options: { read: { port: "Accepted" }, skip: { port: "Accepted" } },
  });
  await expect(build(source.replace("options:view.moves", "options:view.hidden"))).rejects.toThrow();
});

test("a sandbox or delegated realm cannot disappear when selecting a driver", async () => {
  const terminal = declaration.replace('cmd:["inspect"]', 'io:"pty",cmd:["inspect"]');
  const sandbox = 'sandbox:{profile:"private"},cmd:';
  await expect(build(terminal.replace("cmd:", sandbox))).rejects.toThrow("PTY");
  await expect(build(terminal.replace("cmd:", "realmPolicy:{grants:[]},cmd:"))).rejects.toThrow("PTY");
  const shared = declaration
    .replace(
      'cap.program("probe",{cmd:',
      `cap.service("probe",{access:"shared",capacity:1,queue:1,revision:"one",${sandbox}`,
    )
    .replace("seats:{probe:Probe},clients:{}", "seats:{},clients:{probe:Probe}");
  await expect(build(shared)).rejects.toThrow("shared services");
});

const location = /example\.ts:\d+:\d+:/u;

test("closed helper collections cannot conceal host calls, recursion, a captured value or a sealed read", async () => {
  const context = declaration.replace("state.remaining-1", "score(state.remaining)");
  for (const helper of [
    "const score=n=>n+outer;",
    "const score=n=>{outer=n;return n};",
    "const score=n=>[n].every(x=>fetch(x));",
    "const score=n=>[n].some(x=>score(x));",
    "const score=n=>Date.now();",
    "const score=n=>ctx.state.key;",
    "const score=async n=>n;",
  ]) {
    await expect(build(`${helper}\n${context}`)).rejects.toThrow(location);
  }
});

function computed(expression: Expr | undefined): Expr {
  if (expression === undefined) {
    throw new Error("Missing computed value");
  }
  return expression;
}

test("non-Boolean predicates coerce at guard boundaries while logical expressions keep operand values", async () => {
  const source = declaration
    .replace("initial:{remaining:2}", "initial:{remaining:2,answer:null,active:false,full:false}")
    .replace(
      "remaining:state.remaining-1",
      `remaining:state.remaining-1,
    answer:state.answer || "empty",
    active:state.answer ? true : false,
    full:[state.answer].every(value=>value) && [state.answer].some(value=>value)`,
    );
  const plan = await build(source);
  const patch = plan.reducers?.Ready?.compute;
  if (patch === undefined) {
    throw new Error("Missing computed values");
  }
  for (const answer of [null, false, true, 0, 2, "", "value", [], { value: "present" }]) {
    const scope = { event: {}, state: { answer } };
    expect(evalExpr(computed(patch.answer), scope)).toEqual(answer || "empty");
    expect(evalExpr(computed(patch.active), scope)).toBe(Boolean(answer));
    expect(evalExpr(computed(patch.full), scope)).toBe(Boolean(answer));
  }
});

test("scalar operators use string ordering, concatenation and numeric sums in the same reducer", async () => {
  const source = `import {on,reduce,program,stop} from "@seatd/program";
export default program({name:"fresh",initial:{message:"",total:0,valid:false},effects:{
  inspect:{input:{},outcomes:{reported:{start:"string",finish:"string",count:"number"}}}
},rules:[
  on({id:"open",when:"program.started"},({request})=>request("inspect",{})),
  reduce("reported",(s,e)=>({message:e.start+":"+e.count,total:e.count+1,valid:e.start<=e.finish&&e.finish>=e.start})),
  on({when:"reported",stops:["success","failure"]},r=>r.start<r.finish&&r.finish>r.start?stop("success"):stop("failure"))
]});`;
  const plan = await build(source);
  const compute = plan.reducers?.reported?.compute;
  const intent = plan.bank.reported?.intent;
  if (!(compute && typeof intent !== "string" && intent?.kind === "match" && intent.branches[0]?.guard)) {
    throw new Error("Missing scalar operators");
  }
  const start = "2026-04-17T09:00:00Z";
  const finish = "2026-04-18T09:00:00Z";
  const scope = { state: {}, event: { start, finish, count: 2 } };
  const expectedTotal = 3;
  expect(evalExpr(computed(compute.message), scope)).toBe(`${start}:2`);
  expect(evalExpr(computed(compute.total), scope)).toBe(expectedTotal);
  expect(evalExpr(computed(compute.valid), scope)).toBe(true);
  expect(evalExpr(intent.branches[0].guard, scope)).toBe(true);
  expect(evalExpr(intent.branches[0].guard, { ...scope, event: { start: finish, finish: start } })).toBe(
    false,
  );
  expect(evalExpr(computed(compute.valid), { ...scope, event: { start, finish: start } })).toBe(true);
});

test("missing operands cannot pass a numeric guard or silently add zero", async () => {
  const plan = await build(`import {on,reduce,program,stop} from "@seatd/program";
export default program({name:"results",initial:{low:false,total:0},effects:{
  inspect:{input:{},outcomes:{reported:{errors:{kind:"nullable",of:"number"},scores:{kind:"array",element:"number",maxLength:8}}}}
},rules:[
  on({id:"open",when:"program.started"},({request})=>request("inspect",{})),
  reduce("reported",(s,e)=>({low:e.scores[0]<50,total:s.total+e.errors})),
  on({when:"reported",stops:["success","failure"]},r=>r.errors<=0?stop("success"):stop("failure"))
]});`);
  const patch = plan.reducers?.reported?.compute;
  const intent = plan.bank.reported?.intent;
  if (typeof intent === "string" || intent?.kind !== "match") {
    throw new Error("Expected result guard");
  }
  const guard = computed(intent.branches[0]?.guard);
  const state = { total: 7 };
  for (const event of [{ scores: [] }, { scores: [], errors: null }]) {
    const scope = { event, state };
    expect(evalExpr(guard, scope)).toBe(false);
    expect(evalExpr(computed(patch?.low), scope)).toBe(false);
    expect(() => evalExpr(computed(patch?.total), scope)).toThrow("present operands");
  }
  const zero = { event: { errors: 0, scores: [0] }, state };
  expect(evalExpr(guard, zero)).toBe(true);
  expect(evalExpr(computed(patch?.low), zero)).toBe(true);
  expect(evalExpr(computed(patch?.total), zero)).toBe(state.total);
});

test("a caller-owned action keeps the external name without acquiring a capability", async () => {
  const source = `
import { callerAction, on, program, stop } from "@seatd/program";
const review=callerAction("desk.review",{subject:"string"});
export default program({name:"external",limit:1,timeoutMs:5000,
 effects:{"desk.review":{input:review.input,outcomes:{Approved:{}}}},
 rules:[
   on({when:"program.started",requests:[review]},start=>review({subject:start.subject})),
   on({when:"Approved",stops:["success"]},()=>stop("success"))
 ]});`;
  const plan = await fixture(source, (path) => buildProgram(path));
  const request = plan.bank["program.started"]?.intent;
  expect(request).toMatchObject({
    kind: "request",
    action: "desk.review",
    payload: { subject: { op: "event", path: ["subject"] } },
  });
  expect(request).not.toHaveProperty("cap");
  expect(plan.caps ?? []).toEqual([]);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  await expect(
    fixture(source.replace("requests:[review]", "requests:[]"), (path) => buildProgram(path)),
  ).rejects.toThrow();
});
