import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram } from "./compiler.adapter.ts";
import type { ProgramPlan } from "./program.types.ts";
import { verifyReactions } from "./reactions.policy.ts";

function build(source: string): Promise<ProgramPlan> {
  return withTree({ "example.ts": source }, (dir) => buildProgram(`${dir}/example.ts`));
}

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
  const plan = await build(source);
  const request = plan.bank["program.started"]?.intent;
  expect(request).toMatchObject({
    kind: "request",
    action: "desk.review",
    payload: { subject: { op: "event", path: ["subject"] } },
  });
  expect(request).not.toHaveProperty("cap");
  expect(plan.caps ?? []).toEqual([]);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  await expect(build(source.replace("requests:[review]", "requests:[]"))).rejects.toThrow();
});

const mixed = `import {callerAction,cap,on,program,stop} from "@seatd/program";
const tool=cap.program("tool",{io:"jsonl",cmd:["read"],actions:{read:{input:{},outcomes:{Result:{}}}}});
const action=callerAction("review",{});
export default program({name:"mixed",caps:[tool],effects:{review:{input:{},outcomes:{Reviewed:{}}}},
rules:[
 on({ when: "program.started", requests: [action] }, () => action({})),
 on({when:"Reviewed",requests:[tool.actions.read]},()=>tool.actions.read({})),
 on({when:"Result",stops:["success"]},()=>stop("success")),
]});`;

test("a unique bare capability action is not a caller grant", async () => {
  const clash = mixed.replace('("review",', '("read",').replace("effects:{review:", "effects:{read:");
  await expect(build(clash)).rejects.toThrow("conflicts with a capability");
  const plain = clash.replace(
    'on({ when: "program.started", requests: [action] }, () => action({}))',
    '{id:"begin",when:"program.started",intent:action.from({})}',
  );
  await expect(build(plain)).rejects.toThrow("conflicts with a capability");
});

test("mixed plans and independently verified JSON preserve caller ownership in both directions", async () => {
  const plan = await build(mixed);
  const { objective } = plan;
  expect(objective.contract?.effects.review).toMatchObject({ caller: true });
  expect(plan.bank.Reviewed?.intent).toMatchObject({ action: "tool.read", cap: "tool" });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), objective)).toEqual(plan);
  const request = plan.bank["program.started"];
  if (!request || typeof request.intent === "string" || request.intent.kind !== "request") {
    throw new Error("Missing caller request");
  }
  for (const forged of [
    { kind: "request", action: "review", reads: {} },
    { ...request.intent, cap: "tool" },
  ]) {
    const candidate = { ...plan, bank: { ...plan.bank, "program.started": { ...request, intent: forged } } };
    expect(() => verifyReactions(candidate, objective)).toThrow("ownership");
  }
  const reviewed = "Reviewed";
  const tool = plan.bank[reviewed];
  if (!tool || typeof tool.intent === "string") {
    throw new Error("Missing capability request");
  }
  const promoted = {
    ...plan,
    bank: { ...plan.bank, [reviewed]: { ...tool, intent: { ...tool.intent, caller: true } } },
  };
  expect(() => verifyReactions(promoted, objective)).toThrow("ownership");
});

test("a compatible redirect does not transfer a caller request to a capability", async () => {
  const routed = mixed
    .replace("actions:{read:", "actions:{delegate:{input:{},outcomes:{Reviewed:{}}},read:")
    .replace('name:"mixed"', 'name:"mixed",routes:[{action:"review",redirect:"tool.delegate"}]');
  await expect(build(routed)).rejects.toThrow("redirect changes caller ownership");
  const local = mixed.replace(
    'on({ when: "program.started", requests: [action] }, () => action({}))',
    '{id:"begin",when:"program.started",intent:action.from({})}',
  );
  const plan = await build(local);
  expect(plan.bank["program.started"]?.intent).toMatchObject({ caller: true, action: "review" });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
});
