import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildSource } from "./compiler.adapter.ts";

const imports = 'import { cap, on, port } from "@seatd/program";';
function build(text: string): Promise<unknown> {
  return withTree({ "unit.ts": imports + text }, (dir) => buildSource(`${dir}/unit.ts`));
}

const binding = `
const Tool = cap.program("git", {cmd:["git-tool"],io:"jsonl",actions:{
  status:{input:{},outcomes:{Done:{}}},
  push:{input:{},outcomes:{Pushed:{}}},
  set:{input:{},outcomes:{Changed:{}}}
}});
`;
test("an action called push or set does not mutate its SDK binding", async () => {
  const result = await build(
    binding +
      `
 const alias=Tool;
 const start=on({id:"begin",when:"program.started"},({request})=>request(Tool.actions.status.key,{}));
 const push=on({when:"Done",requests:[alias.actions.push]},()=>alias.actions.push({}));
 const set=on({when:"Pushed",requests:[Tool.actions.set]},()=>Tool.actions.set({}));
 export default [start,push,set];`,
  );
  expect(result).toMatchObject([
    { intent: { action: "git.status" } },
    { intent: { action: "git.push" } },
    { intent: { action: "git.set" } },
  ]);
});

test("factory captures use each caller's static configuration and declared handles", async () => {
  const result = await build(
    binding +
      `
 const deploy = tool => on({id:"deploy",when:"Start"},({request})=>request(tool.actions.status.key,{}));
 const finish = result => on({id:"end",when:"Done"},({stop})=>stop(result));
 const notify = config => on({id:"notify",when:"Reported"},({emit})=>emit(config.done));
 const forward = name => on({id:"forward",when:"Next"},({emit})=>emit(name));
 const Done=port("Done",{});
 const ok="success";
 export default [deploy(Tool),finish(ok),notify({done:"Done"}),forward(Done.name)];`,
  );
  expect(result).toMatchObject([
    { intent: { action: "git.status" } },
    { intent: { disposition: "success" } },
    { intent: { port: "Done" } },
    { intent: { port: "Done" } },
  ]);
});

test("one dynamic argument, a mutable factory binding or a computed default prevents construction", async () => {
  const factory =
    'const finish = flag => on({ id: "end", when: "Done" }, ({ stop }) => stop(flag ? "success" : "failure"));';
  for (const text of [
    `${factory} export default [finish(true),finish(Date.now())];`,
    `let flag=true; ${factory} export default finish(flag);`,
    `${factory.replace("flag =>", "(flag=Date.now()) =>")} export default finish();`,
    `${factory} const call=finish;export default call(true);`,
  ]) {
    await expect(build(text)).rejects.toThrow("impure");
  }
});

test("container and destructured aliases keep the captured value immutable", async () => {
  const setup = "const box={inner:{win:true},actions:[]};";
  const end = 'export default on({id:"end",when:"Done"},({stop})=>stop(box.inner.win?"success":"failure"));';
  for (const write of [
    "const identity = x => x; const alias = identity(box); alias.inner.win = false;",
    "const identity = x => x; identity(box).inner.win = false;",
    "const holder={box}; holder.box.inner.win=false;",
    "const holder={member:box}; holder.member.inner.win=false;",
    "const {inner}=box; inner.win=false;",
    "const [{inner:alias}]=[box]; alias.win=false;",
    "let alias; alias=box; alias.inner.win=false;",
    "const apply=Object.assign; apply(box.inner,{win:false});",
    "box.actions.push(1);",
    "function flip({inner}){inner.win=false} flip(box);",
  ]) {
    await expect(build(setup + write + end)).rejects.toThrow("impure");
  }
  expect(
    await build(`${setup} const holder={box}; const {inner}=holder.box; const ok=inner.win; ${end}`),
  ).toMatchObject({ intent: { disposition: "success" } });
});

test("factory parameters keep SDK actions distinct from collection methods at every call", async () => {
  const source =
    binding +
    `
 function make(tool){
   return [
    on({id:"begin",when:"program.started"},({request})=>request(tool.actions.status.key,{})),
    on({when:"Done",requests:[tool.actions.push]},()=>tool.actions.push({}))
   ];
 }
 export default make(Tool);`;
  expect(await build(source)).toMatchObject([
    { intent: { action: "git.status" } },
    { intent: { action: "git.push" } },
  ]);
  await expect(build(source.replace("export default", "make({actions:[]}); export default"))).rejects.toThrow(
    "impure",
  );
});
