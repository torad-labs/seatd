import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import { plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import {
  type Admission,
  advance,
  type Cut,
  type Entry,
  type History,
  initial,
  replay,
} from "../src/run/reactions.policy.ts";

const cli = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const rules = `
import {on,port,reduce,stop} from "@seatd/program";
const Done=port("Done",{values:{kind:"array",element:"number",maxLength:8}});
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
export const results=[
  reduce(Done,(state,data)=>({seen:[...state.seen,data.values.length]})),
  on({when:Done,reads:["seen"],stops:["success","failure"]},(data,ctx)=>{
    const valid=data.values.every(x=>positive(x)&&ctx.state.seen.some(n=>[n,4].includes(x)));
    return valid && ctx.state.seen.length===2 ? stop("success"):stop("failure");
  })
];
export {Done};
`;
const failedDisposition = "failure";
const failure = `stop("${failedDisposition}")`;
const awakeable = `ctx.awakeable(Done, { deadline: "2s", onExpire: ${failure} })`;
const replyDeclaration = `const reply = ${awakeable};`;
const rejectionRule = `on({ when: "Rejected", stops: ["failure"] }, () => ${failure}),`;
const entry = `
import {cap,program,on,stop} from "@seatd/program";
import {Done,results} from "@sample/rules";
import {normalize as adjust} from "./values.ts";
const Queue=cap.program("queue",{cmd:["submit"],io:"jsonl",actions:{
  send:{input:{reply:"string",subject:"string",priority:"number"},outcomes:{Queued:{},Rejected:{}}}
}});
function size(text:string){ const clean=text.trim(); return adjust(clean.length); }
export default program({name:"collect",initial:{seen:[1]},caps:[Queue],rules:[
  on({when:"program.started",requests:[Queue.actions.send],wakes:[Done],stops:["failure"]},(data,ctx)=>{
    ${replyDeclaration}
    return Queue.actions.send({reply,subject:data.subject,priority:size(data.subject)});
  }),
  ${rejectionRule}
  ...results
]});
`;
async function build(moduleSource: string, source = entry): Promise<ProgramPlan> {
  const place = await plainPlace("private");
  const { home, root } = place;
  try {
    const path = `${home}/program.ts`;
    const modules = `${home}/modules.json`;
    const output = `${home}/result.plan`;
    await Bun.write(path, source);
    await Bun.write(`${home}/values.ts`, "export const normalize=(n:number)=>n+1;");
    await Bun.write(modules, JSON.stringify([{ name: "@sample/rules", source: moduleSource, abi: 1 }]));
    const child = Bun.spawn(
      [process.execPath, cli, "build", path, "--modules", modules, "-o", output, "--root", root],
      {
        env: Object.fromEntries([
          ["HOME", home],
          ["PATH", Bun.env.PATH],
          ["SEATD_ROOT", root],
        ]),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) {
      throw new Error([err, out].join(""));
    }
    return await Bun.file(output).json();
  } finally {
    await removePlace(place);
  }
}
function admissionFor(plan: ProgramPlan): Admission {
  return {
    plan,
    objective: plan.objective,
    input: " blue ",
    principal: "owner",
    version: 1,
    launchKey: "launch",
    binding: {
      launch: "launch",
      child: "queue",
      generation: 1,
      realm: { id: "tenant", run: "r1", revision: 1 },
    },
  };
}
interface Scenario {
  step(input: Entry["input"], at?: number): Cut;
  token: string;
  args: { reply: string; subject: string; priority: number };
  sent: Cut;
  answer(outcome: string): Cut;
  history: History;
}
function scenario(plan: ProgramPlan): Scenario {
  const admission = admissionFor(plan);
  const entries: Entry[] = [];
  let current = initial(admission, 0);
  function step(input: Entry["input"], at = entries.length + 1): Cut {
    const seq = entries.length + 1;
    const cut = advance(admission, current, { input, at, seq });
    entries.push({ seq, at, input, cut });
    current = cut;
    return cut;
  }
  const committed = step({ kind: "reduce" });
  const { request } = committed;
  if (!request) {
    throw new Error("Expected committed submission");
  }
  const args = JSON.parse(request.payload).arguments;
  const token: string = args.reply;
  const sent = step({ kind: "dispatch", binding: admission.binding });
  const answer = (outcome: string): Cut =>
    step({ kind: "receipt", receipt: { request, application: "app", outcome, fields: {} } });
  return { step, token, args, sent, answer, history: { admission, started: 0, entries } };
}
const INVALID_VALUE = 3;
const EXPIRES_AT = 2001;
const timeout = 30_000;
test(
  "CLI lowers named imports, module arrays and a one-shot return port; replay uses only data",
  async () => {
    const plan = await build(rules);
    const run = scenario(plan);
    const { token, step } = run;
    expect(run.args).toEqual({ reply: token, subject: " blue ", priority: 5 });
    expect(run.sent.awakeables?.[token]?.deadline).toBe(EXPIRES_AT);
    const awake = { kind: "awake" as const, token, payload: { values: [1, 2] } };
    expect(() => step(awake)).toThrow("before acknowledgement");
    expect(run.answer("Queued").phase).toBe("waiting");
    expect(() => step({ ...awake, token: `${token}x` })).toThrow("Invalid");
    expect(() => step({ ...awake, payload: { values: ["not a number"] } })).toThrow();
    const closed = step(awake);
    expect(closed.values?.seen).toEqual([1, 2]);
    expect(closed.disposition).toBe("success");
    expect(replay(JSON.parse(JSON.stringify(run.history)))).toEqual(closed);
    expect(() => step(awake)).toThrow("closed");
    const failed = scenario(plan);
    failed.answer("Queued");
    expect(
      failed.step({ ...awake, token: failed.token, payload: { values: [1, INVALID_VALUE] } }).disposition,
    ).toBe("failure");
  },
  timeout,
);
test(
  "inline reply expires once; rejected submission never opens the return port",
  async () => {
    const inline = awakeable.replace('deadline: "2s"', "deadlineMs: 2000");
    const plan = await build(
      rules,
      entry.replace(replyDeclaration, "").replace("{reply,subject:", `{"reply": ${inline}, subject:`),
    );
    const rejected = scenario(plan);
    expect(rejected.answer("Rejected").awakeables?.[rejected.token]?.status).toBe("cancelled");
    expect(rejected.step({ kind: "reduce" }).disposition).toBe("failure");
    const late = scenario(plan);
    late.answer("Queued");
    expect(() =>
      late.step({ kind: "awake", token: late.token, payload: { values: [1] } }, EXPIRES_AT),
    ).toThrow("Expired");
    const closed = late.step({ kind: "expire" }, EXPIRES_AT);
    expect(closed.disposition).toBe("failure");
    expect(closed.awakeables?.[late.token]?.status).toBe("expired");
    expect(replay(late.history)).toEqual(closed);
  },
  timeout,
);
const moduleLocation = /rules\.ts:\d+:\d+:/u;
const semanticLocation = /program\.ts:\d+:\d+: .*Rejected/u;
test(
  "the CLI reports source spans in helper, module predicates and missing resolution witnesses",
  async () => {
    await expect(build(rules.replace("n>0", "Date.now()>0"))).rejects.toThrow(moduleLocation);
    await expect(build(rules.replace("n>0", "positive(n)"))).rejects.toThrow(moduleLocation);
    await expect(build(rules.replace("ctx.state.seen.some", "ctx.state.secret.some"))).rejects.toThrow(
      moduleLocation,
    );
    await expect(build(rules, entry.replace(rejectionRule, ""))).rejects.toThrow(semanticLocation);
  },
  timeout,
);
