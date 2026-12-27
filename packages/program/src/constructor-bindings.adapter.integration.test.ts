import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildSource } from "./compiler.adapter.ts";

const sdk = 'import {on,port,cap} from "@seatd/program";';
const signature = '{id:"finish",when:"Ready"}';
function build(body: string, other = "export const label='success';"): Promise<unknown> {
  return withTree({ "entry.ts": sdk + body, "constants.ts": other }, (dir) => buildSource(`${dir}/entry.ts`));
}

test("constructor declarations capture real SDK handles and immutable data across modules", async () => {
  const rule = await build(`
    import {label as result} from "./constants.ts";
    const Done=port("Done",{});
    const Tool=cap.program("tool",{cmd:["read"],io:"jsonl",actions:{run:{input:{},outcomes:{Ready:{}}}}});
    const rows=[];
    for(const phase of ["Ready"]){
      rows.push(on({id:"move",when:phase},({emit})=>emit(Done.name)));
      rows.push(on({id:"prepare",when:"program.started"},({request})=>request(Tool.actions.run.key,{})));
      rows.push(on({id:"loop",when:"again"},({emit})=>emit(phase)));
    }
    function finish(label){return on({id:"literal",when:"Done"},({stop})=>stop(label));}
    rows.push(finish("success"),on({id:"imported",when:"End"},({stop})=>stop(result)));
    export default rows;
  `);
  expect(rule).toMatchObject([
    { intent: { kind: "emit", port: "Done" } },
    { intent: { kind: "request", action: "tool.run" } },
    { intent: { kind: "emit", port: "Ready" } },
    { intent: { disposition: "success" } },
    { intent: { disposition: "success" } },
  ]);
});

test("constructor captures cannot change through properties, aliases or shadowing loops", async () => {
  const end = `export default on(${signature},({stop})=>stop(box.win?"success":"failure"));`;
  const box = "const box={win:true};";
  for (const write of [
    "box.win=Math.random()>0.5;",
    'box["win"] = false;',
    "const alias=box; alias.win=false;",
    "function change(x){x.win=false;} change(box);",
    "const change = (x) => { x.win = false; }; function forward(_, y) { change(y); } forward(0, box);",
    "Object.assign(box,{win:false});",
  ]) {
    await expect(build(box + write + end)).rejects.toThrow("impure");
  }
  await expect(
    build(
      `${box} let rule; for(const box of [{win:Date.now()}]){rule=${end.slice("export default ".length)}} export default rule;`,
    ),
  ).rejects.toThrow("impure");
  await expect(
    build(`import {box} from "./constants.ts";${end}`, "export const box={win:true};box.win=false;"),
  ).rejects.toThrow("impure");
  await expect(
    build(`import {box} from "./constants.ts";${end}`, "export const box={win:Math.random()};"),
  ).rejects.toThrow("impure");
  expect(await build(`${box}function read(x){return x.win;} read(box);${end}`)).toMatchObject({
    intent: { disposition: "success" },
  });
  expect(await build(`${box}function other(box){box.win=false;}${end}`)).toMatchObject({
    intent: { disposition: "success" },
  });
});

test("only unmodified literal arguments and genuine SDK builders can feed a constructor", async () => {
  const source = `import {on} from "@seatd/program";export function finish(label){
    label=Date.now()?"success":"failure";
    return on(${signature},({stop})=>stop(label));
  }`;
  const entry = 'import {finish} from "@local/rules";export default finish("success");';
  await withTree({ "plan.ts": entry }, async (dir) => {
    await expect(buildSource(`${dir}/plan.ts`, [{ name: "@local/rules", abi: 1, source }])).rejects.toThrow(
      "impure",
    );
  });
  await expect(
    build(`const builder={port:()=>({name:Date.now()})};const done=builder.port();
    export default on(${signature},({emit})=>emit(done.name));`),
  ).rejects.toThrow("impure");
  await expect(
    build(`const done=port(String(Date.now()),{});
    export default on(${signature},({emit})=>emit(done.name));`),
  ).rejects.toThrow("impure");
});
