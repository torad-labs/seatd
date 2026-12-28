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

const service = `
const cache=cap.service("cache",{access:"shared",capacity:1,queue:1,revision:"1",
  cmd:["cache"],io:"jsonl",actions:{
    get:{input:{},outcomes:{Found:{}}},
    set:{input:{},outcomes:{Stored:{}}},
    clear:{input:{},outcomes:{Cleared:{}}}
  }});
`;

test("borrowed actions are SDK calls through aliases and every factory argument", async () => {
  const source =
    service +
    `
    function rules(provider){
      const shared=provider;
      const desk=shared.client("desk",{use:["get","set","clear"]});
      const alias=desk;
      return [
        on({id:"read",when:"program.started"},({request})=>request(desk.actions.get.key,{})),
        on({when:"Found",requests:[alias.actions.set]},()=>alias.actions.set({})),
        on({when:"Stored",requests:[desk.actions.clear]},()=>desk.actions.clear({}))
      ];
    }
    export default rules(cache);`;
  expect(await build(source)).toMatchObject([
    { intent: { action: "desk.get" } },
    { intent: { action: "desk.set" } },
    { intent: { action: "desk.clear" } },
  ]);
  await expect(
    build(source.replace("export default", "rules({client:()=>Date.now()}); export default")),
  ).rejects.toThrow("impure");
});

test("action factories follow intermediate aliases without trusting lookalike methods", async () => {
  const source = `import {programAction} from "@seatd/program";
    const send=programAction("send",{topic:"string"});
    const create=handle=>{
      const alias=handle;
      return on({id:"send",when:"Ready"},({})=>alias.from({topic:"subject"}));
    };
    export default create(send);`;
  expect(await build(source)).toMatchObject({ intent: { action: "send", reads: { topic: "subject" } } });
  await expect(build(source.replace("create(send)", "create({from:()=>Date.now()})"))).rejects.toThrow(
    "impure",
  );
});

test("adding siblings to containers does not change a captured handle or its projected name", async () => {
  const result = await build(
    binding +
      `
    const clients=[Tool];
    clients.push(cap.program("ci",{cmd:["ci"],actions:{}}));
    const Done=port("Done",{});
    const entry=name=>on({id:"finish",when:name},({stop})=>stop("success"));
    const rules=[entry(Done.name)];
    rules.push(on({id:"start",when:"program.started"},({request})=>request(Tool.actions.status.key,{})));
    rules.push(on({id:"notify",when:"Ready"},({emit})=>emit(Done.name)));
    export default {rules,count:clients.length};`,
  );
  expect(result).toMatchObject({
    count: 2,
    rules: [{ when: "Done" }, { intent: { action: "git.status" } }, { intent: { port: "Done" } }],
  });
});

test("captured data stays immutable through loop, choice, returned and higher-order references", async () => {
  const start = "const box={win:true};";
  const end = 'export default on({id:"end",when:"Done"},({stop})=>stop(box.win?"success":"failure"));';
  for (const change of [
    "for(const b of [box]) b.win=false;",
    "const get=()=>box; get().win=false;",
    "function get(){return box}const b=get();b.win=false;",
    "const spare={win:false};const b=true?box:spare;b.win=false;",
    "let b;b??=box;b.win=false;",
    "const {assign}=Object;assign(box,{win:false});",
    "const call=(fn,x)=>fn(x);call(x=>{x.win=false},box);",
    "const rows=[];rows.push(box);rows[0].win=false;",
    "const returned = () => ({ value: box }); returned().value.win = false;",
  ]) {
    await expect(build(start + change + end)).rejects.toThrow("impure");
  }
  expect(
    await build(`${start} const spare = {win:true}; const b = false ? box : spare; b.win = false; ${end}`),
  ).toMatchObject({ intent: { disposition: "success" } });
});

test("an imported nested capture is protected before its declaring module runs", async () => {
  const files = {
    "entry.ts":
      imports +
      'import {settings} from "./data.ts";export default on({id:"end",when:"Done"},({stop})=>stop(settings.result.label));',
    "data.ts":
      'export const settings={result:{label:"success"}};const get=()=>settings.result;get().label="failure";',
  };
  await withTree(files, async (dir) => {
    await expect(buildSource(`${dir}/entry.ts`)).rejects.toThrow("impure");
  });
});

test("destructuring cannot rebind a captured parameter and reflective writes cannot fail silently", async () => {
  for (const assignment of ["[flag] = [Date.now()];", "({value:flag} = {value:Date.now()});"]) {
    await expect(
      build(`function finish(flag){${assignment}
      return on({id:"finish",when:"Ready"},({stop})=>stop(flag?"success":"failure"));
    } export default finish(false);`),
    ).rejects.toThrow("impure");
  }
  await expect(
    build(`const box={win:true};
    Reflect.set(box,"win",false);
    export default on({id:"finish",when:"Ready"},({stop})=>stop(box.win?"success":"failure"));`),
  ).rejects.toThrow("impure");
});

test("a client projected from a literal retains its SDK identity", async () => {
  const result = await build(
    service +
      `
    const clients={desk:cache.client("desk",{use:["get","set"]})};
    const desk=clients.desk;
    export default [
      on({id:"begin",when:"program.started"},({request})=>request(desk.actions.get.key,{})),
      on({when:"Found",requests:[desk.actions.set]},()=>desk.actions.set({}))
    ];`,
  );
  expect(result).toMatchObject([{ intent: { action: "desk.get" } }, { intent: { action: "desk.set" } }]);
});

test("var initializers and loop bindings cannot overwrite a captured factory parameter", async () => {
  for (const write of [
    "var flag = Date.now();",
    "var {value: flag} = {value: Date.now()};",
    "for (var flag of [Date.now()]) {}",
    "for (var flag in {changed: true}) {}",
  ]) {
    await expect(
      build(`function finish(flag){${write}
        return on({id:"finish",when:"Ready"},({stop})=>stop(flag?"success":"failure"));
      } export default finish(false);`),
    ).rejects.toThrow("impure");
  }
});

test("a loop action requires an SDK handle in every position of a literal array", async () => {
  const source =
    binding +
    `
    const rules=[];
    for (const tool of [Tool]) {
      rules.push(on({id:"begin",when:"program.started"},({request})=>request(tool.actions.status.key,{})));
      rules.push(on({when:"Done",requests:[tool.actions.push]},()=>tool.actions.push({})));
    }
    export default rules;`;
  expect(await build(source)).toMatchObject([
    { intent: { action: "git.status" } },
    { intent: { action: "git.push" } },
  ]);
  await expect(build(source.replace("[Tool]", "[Tool,{actions:[]}]"))).rejects.toThrow("impure");
});
