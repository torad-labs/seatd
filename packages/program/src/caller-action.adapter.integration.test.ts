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
