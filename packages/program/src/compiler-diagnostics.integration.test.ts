import { expect, test } from "bun:test";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { advanceMonitors, initialMonitors } from "./monitor-runtime.policy.ts";
import type { CheckObjective, ProgramPlan, Source } from "./program.types.ts";
import { compileProgram, verifyLink, verifyReactions } from "./reactions.policy.ts";

async function fixture<T>(source: string, run: (path: string) => Promise<T>): Promise<T> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/program-proof.XXXXXXXX"]);
  if (!made.success) throw new Error(made.stderr.toString());
  const path = made.stdout.toString().trim() + "/example.ts";
  try {
    await Bun.write(path, source);
    return await run(path);
  } finally {
    await Bun.file(path).delete();
    const removed = Bun.spawnSync(["rmdir", path.slice(0, path.lastIndexOf("/"))]);
    if (!removed.success) throw new Error(removed.stderr.toString());
  }
}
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
  on({when:Ready,reads:["remaining"],stops:["reviewable","not-ready"]},(data,ctx)=>data.ok && ctx.state.remaining>0 ? stop("reviewable",data) : stop("not-ready")),
  on({when:Rejected,stops:["failure"]},()=>stop("failure"))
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
  expect(opened.fresh?.values).toEqual({ key: "page" });
  expect(advanceMonitors(monitors, opened, { event: "Ready", payload: { ok: true } }).fresh?.state).toBe(
    "Passed",
  );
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
    await expect(build(text)).rejects.toThrow(/example\.ts:\d+:\d+:/u);
  }
  await expect(
    build(declaration.replace('()=>stop("failure")', '()=>{while(true){} return stop("failure")}')),
  ).rejects.toThrow(/example\.ts:\d+:\d+:/u);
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
  ).rejects.toThrow(/HOT_TRAP: fresh: .*Busy/u);
  await expect(build(declaration.replace('Ready:r=>"Passed"', 'Ready:r=>"Busy"'))).rejects.toThrow(
    /UNSEALED_CUT: program.started → Ready/u,
  );
});

test("deleting a negative outcome and its resolution cannot weaken the original objective", async () => {
  const original = await build(declaration);
  const reduced = declaration
    .replace(",Rejected:{}", "")
    .replace('  on({when:Rejected,stops:["failure"]},()=>stop("failure"))', "");
  const weaker = await build(reduced);
  expect(() => verifyReactions(weaker, original.objective)).toThrow(/Rejected|changed/u);
  await expect(fixture(reduced, (path) => buildProgram(path, original.objective))).rejects.toThrow(
    "Rejected",
  );
});

test("unbounded human decisions must be explicitly attended", async () => {
  const source: Source = JSON.parse(JSON.stringify(await fixture(declaration, (path) => buildSource(path))));
  const program = {
    ...source,
    rules: source.rules.map((rule) =>
      rule.when === "Ready"
        ? {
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
          }
        : rule,
    ),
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
    timeoutMs: 20000,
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
