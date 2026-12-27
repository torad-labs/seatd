import { expect, test } from "bun:test";
import { evalExpr } from "./expr-eval.policy.ts";
import type { CheckObjective, ProgramPlan } from "./program-data.types.ts";
import { verifyReactions } from "./reactions.policy.ts";

const cli = Bun.fileURLToPath(new URL("../../../apps/cli/src/cli/seatd-entry.ts", import.meta.url));
const timeout = 30_000;
function removeDirectory(dir: string): void {
  const removed = Bun.spawnSync(["rm", "-rf", "--", dir]);
  if (!removed.success) {
    throw new Error(removed.stderr.toString());
  }
}

async function build(source: string, objective?: CheckObjective): Promise<ProgramPlan> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/composed-compiler.XXXXXXXX"]);
  if (!made.success) {
    throw new Error(made.stderr.toString());
  }
  const dir = made.stdout.toString().trim();
  try {
    const entry = `${dir}/entry.ts`;
    const output = `${dir}/program.json`;
    const args = [process.execPath, cli, "build", entry, "-o", output, "--root", `${dir}/private`];
    if (objective) {
      const spec = `${dir}/objective.json`;
      await Bun.write(spec, JSON.stringify(objective));
      args.push("--objective", spec);
    }
    await Bun.write(entry, source);
    const child = Bun.spawn(args, {
      env: Object.fromEntries([
        ["HOME", dir],
        ["PATH", Bun.env.PATH],
        ["SEATD_ROOT", `${dir}/private`],
      ]),
      stdin: "ignore",
      stderr: "pipe",
      stdout: "pipe",
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) {
      throw new Error(err + out);
    }
    return await Bun.file(output).json();
  } finally {
    removeDirectory(dir);
  }
}

const published = "published";
const successDeclaration = `successStops:[${JSON.stringify(published)}]`;
const unavailable = "unavailable";
const unavailableRule = `on({when:"Unavailable",stops:["${unavailable}"]},()=>stop("${unavailable}")),`;
const start = `
import {cap,cluster,program,on,port,reduce,stop,emit} from "@seatd/program";
import {compose,fragment} from "@seatd/program/fragments";
const Checked=port("Checked",{ref:"string"});
const Disk=cap.program("disk",{cmd:["store"],io:"jsonl",actions:{
  inspect:{input:{},outcomes:{Ready:{ref:"string"},Rejected:{}}},
  save:{input:{ref:"string"},outcomes:{Saved:{ref:"string"},Unavailable:{}}}
}});
const unit=cluster("work",{
  budget:{maxActions:2,maxWallMs:1500},seats:{disk:Disk},
  members:[{id:"one",subject:"draft"}],
  requiredReceipts:[{action:"disk.save",outcome:"Saved"}],
  initial:{current:{ref:"v1"},history:[],selected:null},
  rules:[
    on({when:"program.started",requests:[Disk.actions.inspect]},()=>Disk.actions.inspect({})),
    on({when:"Ready",requests:[Disk.actions.save]},row=>Disk.actions.save({ref:row.ref})),
    on({when:"Rejected",stops:["rejected"]},()=>stop("rejected")),
    ${unavailableRule}
    on({when:"Saved",emits:[Checked]},row=>emit(Checked,{ref:row.ref})),
    reduce(Checked,({current,history},row)=>{
      if(!current || !row.ref.trim() || history.some(item=>item.ref===row.ref)) return {selected:null};
      return {selected:current && (row.ref || "default"),history:[...history,row]};
    }),
    on({when:Checked,reads:["selected"],stops:["declined","published"],${successDeclaration}},
       (_,ctx)=>ctx.state.selected?stop("published"):stop("declined")),
  ]
});
const nested=program({name:"nested",clusters:[unit],rules:[]});
export default compose("desk",[fragment("worker",nested)],{terminals:["worker"]});
`;
const bypass = start.replace(
  "requests:[Disk.actions.save]},row=>Disk.actions.save({ref:row.ref})",
  "requests:[Disk.actions.save],emits:[Checked]},row=>row.ref ? emit(Checked,{ref:row.ref}) : Disk.actions.save({ref:row.ref})",
);
const weakened = bypass.replace('requiredReceipts:[{action:"disk.save",outcome:"Saved"}],', "");

test(
  "CLI composition preserves receipts and membership; bypass and rehashed deletion fail independently",
  async () => {
    const plan = await build(start);
    const { contract } = plan.objective;
    expect(contract?.members).toEqual([{ id: "one", subject: "draft" }]);
    expect(contract?.requiredReceipts).toEqual([{ action: "disk.save", outcome: "Saved" }]);
    expect(contract?.emits?.Checked).toEqual({ ref: "string" });
    expect(contract?.effects["disk.save"]?.outcomes.Saved).toEqual({ ref: "string" });
    expect(plan.clusters?.[0]?.name).toBe("work");
    expect(verifyReactions(plan, plan.objective)).toEqual(plan);
    await expect(build(bypass)).rejects.toThrow("MISSING_RECEIPT");
    const candidate = await build(weakened);
    const removed = start
      .replace('requiredReceipts:[{action:"disk.save",outcome:"Saved"}],', "")
      .replace('save:{input:{ref:"string"},outcomes:{Saved:{ref:"string"},Unavailable:{}}}', "")
      .replace(
        "requests:[Disk.actions.save]},row=>Disk.actions.save({ref:row.ref})",
        "emits:[Checked]},row=>emit(Checked,{ref:row.ref})",
      )
      .replace(unavailableRule, "")
      .replace('on({when:"Saved",emits:[Checked]},row=>emit(Checked,{ref:row.ref})),', "");
    const recompiled = await build(removed);
    expect(recompiled.bank.Saved).toBeUndefined();
    expect(recompiled.objective.contract?.effects["disk.save"]).toBeUndefined();
    await expect(build(removed, plan.objective)).rejects.toThrow("missing resolution");
    expect(candidate.objective.contract?.requiredReceipts).toBeUndefined();
    expect(() => verifyReactions(candidate, plan.objective)).toThrow("MISSING_RECEIPT");
    await expect(build(weakened, plan.objective)).rejects.toThrow("MISSING_RECEIPT");
  },
  timeout,
);

test(
  "a rejected label alone or first cannot authorize a new proof; approval is explicit and order independent",
  async () => {
    const plan = await build(start);
    expect(plan.objective.contract?.proof).toBe("Checked");
    expect(plan.objective.contract?.proofAlternatives).toBeUndefined();
    expect(plan.bank.Rejected?.intent).toMatchObject({
      kind: "stop",
      label: "rejected",
      disposition: "failure",
    });
    const other = await build(
      start
        .replace('["declined","published"]', '["published","declined"]')
        .replace('["rejected"]', '["rejected","later"]'),
    );
    expect(other.bank.Rejected?.intent).toEqual(plan.bank.Rejected?.intent);
    expect(other.bank.Checked?.intent).toEqual(plan.bank.Checked?.intent);
    await expect(build(start.replace(`,${successDeclaration}`, ""))).rejects.toThrow(
      "successful terminal proof",
    );
    await expect(
      build(start.replace(successDeclaration, successDeclaration.replace(published, "absent"))),
    ).rejects.toThrow("invalid successful terminal");
  },
  timeout,
);

test(
  "compiled reducer and match use truthiness on objects, strings, arrays and null after scoping",
  async () => {
    const plan = await build(start);
    const patch = plan.reducers?.Checked?.compute?.["worker.selected"];
    const match = plan.bank.Checked?.intent;
    if (!(patch && match) || typeof match === "string" || match.kind !== "match") {
      throw new Error("Expected conditional reducer and controller");
    }
    const [accept, decline] = match.branches;
    if (!accept?.guard) {
      throw new Error("Missing approval guard");
    }
    expect(accept.intent).toMatchObject({ disposition: "success" });
    expect(decline?.intent).toMatchObject({ disposition: "failure" });
    const event = { ref: "v2" };
    const state = plan.initial ?? {};
    expect(evalExpr(patch, { state, event })).toBe("v2");
    expect(evalExpr(patch, { state, event: { ref: "  " } })).toBeNull();
    expect(evalExpr(patch, { state: { ...state, "worker.current": null }, event })).toBeNull();
    expect(evalExpr(patch, { state: { ...state, "worker.history": [event] }, event })).toBeNull();
    for (const selected of [null, false, true, "", "v2", 0, 1, [], { ref: "v2" }]) {
      expect(evalExpr(accept.guard, { state: { "worker.selected": selected }, event })).toBe(
        Boolean(selected),
      );
    }
  },
  timeout,
);

test(
  "CLI builds keep captured SDK handles separate from a submitting caller's action",
  async () => {
    const source = `import {cap,port,callerAction,on,program,stop} from "@seatd/program";
const Tool=cap.program("tool",{cmd:["inspect"],io:"jsonl",actions:{read:{input:{},outcomes:{Read:{}}}}});
const Ready=port("Ready",{});
const review=callerAction("review",{});
export default program({name:"review",caps:[Tool],emits:{Ready:{}},
 effects:{review:{input:{},outcomes:{Approved:{}}}},rules:[
 on({id:"start",when:"program.started"},({request})=>request(Tool.actions.read.key,{})),
 on({id:"send",when:"Read"},({emit})=>emit(Ready.name)),
 on({when:Ready,requests:[review]},()=>review({})),
 on({when:"Approved",stops:["success"]},()=>stop("success")),
]});`;
    const plan = await build(source);
    expect(plan.objective.contract?.effects.review).toMatchObject({ caller: true });
    expect(plan.bank.Ready?.intent).toMatchObject({ action: "review", caller: true });
    expect(plan.bank["program.started"]?.intent).toMatchObject({ action: "tool.read" });
    expect(verifyReactions(plan, plan.objective)).toEqual(plan);
    const collision = source
      .replace('callerAction("review"', 'callerAction("read"')
      .replace("effects:{review:", "effects:{read:");
    await expect(build(collision)).rejects.toThrow("conflicts with a capability");
  },
  timeout,
);
