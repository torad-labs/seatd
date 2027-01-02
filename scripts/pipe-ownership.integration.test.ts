import { afterAll, expect, test } from "bun:test";

const check = Bun.fileURLToPath(new URL("pipe-ownership.ts", import.meta.url));
const trees = `/tmp/seatd-ownership-${crypto.randomUUID()}`;
afterAll(async () => {
  await Bun.$`rm -rf ${trees}`;
});
async function audit(files: readonly string[]): Promise<{ exit: number; errors: string }> {
  const cwd = `${trees}/${crypto.randomUUID()}`;
  const src = `${cwd}/apps/pipe/src`;
  await Promise.all([
    Bun.write(`${src}/stream/operation-binding.service.ts`, ""),
    Bun.write(`${src}/translators/desktop-operations.service.ts`, ""),
    Bun.write(
      `${src}/drivers/agy/agy-interactive.adapter.ts`,
      files.map((_, i) => `export * as renamed${i} from "./helper${i}.ts";`).join("\n"),
    ),
    ...files.map((text, i) => Bun.write(`${src}/drivers/agy/helper${i}.ts`, text)),
  ]);
  const result = Bun.spawnSync(["bun", check], { cwd, stdout: "pipe", stderr: "pipe" });
  return { exit: result.exitCode, errors: result.stderr.toString() };
}
test("owner addresses are allowed for projection and local variables for one operation", async () => {
  expect(
    await audit([
      `
    class InteractiveAgy {
      readonly outputIds=new Map<number,string>();
      project(step:number){ return this.outputIds.get(step); }
      writable(command:Command){return this.keyboard.writable(command);}
      sendInput(command:Command){ return this.keyboard.submit(command); }
    }
    function pair(command:Command){const keys=new Set(command.ids);return Array.from(keys);}
  `,
    ]),
  ).toMatchObject({ exit: 0, errors: "" });
});
const violations = [
  ["class InteractiveAgy { recipients = new Map<string,number>() }", "unreviewed storage"],
  ["interface TerminalOwner { stop?: {step:number} }", "unreviewed storage"],
  ["class DirectHooks { stopRequest?: {root:string, hasAnswered:boolean} }", "unreviewed storage"],
  ["interface HookRoutes { future?: {id:string, root:string} }", "unreviewed storage"],
  // A model request is typed and answered at once. Neither end of the adapter may hold one again.
  ["class InteractiveAgy { address?: {id:string, deadline:number} }", "unreviewed storage"],
  ["interface TerminalOwner { address: Address | undefined }", "unreviewed storage"],
  ["interface Pick { label: string & { holding:boolean } }", "changed correlation shape"],
  ["interface Pick { label: string; phase:boolean }", "unreviewed storage"],
  ["interface InputAddress { fingerprint:string; unseen:boolean }", "unreviewed storage"],
  // The writer's wait is its spacing timer. A second kind of wait in the same slot is a change to review.
  [
    "interface Write { wake?: ReturnType<typeof setTimeout> | PromiseWithResolvers<void> | undefined }",
    "changed correlation shape",
  ],
  ["interface Write { type: () => void }", "unreviewed storage"],
  // A message is one write. A stage between its paste and its Enter is a second step to review.
  ['interface Write { stage: "review" | "draft" | "enter" }', "changed correlation shape"],
  // Send now is a key typed once. Neither the keyboard nor a record by this name may hold a request
  // waiting on AGY's queue again, or a count of the rows AGY draws for it.
  ["interface Action { isReceived: boolean }", "unreviewed storage"],
  ["interface Action { id: string; target: string; isIssued: boolean }", "unreviewed storage"],
  ["class TerminalDelivery { action?: { id: string; target: string } }", "unreviewed storage"],
  ["interface TerminalKeyboard { visibleCount: number }", "unreviewed storage"],
  // The key's own target is looked up. Listing what else is outstanding would rebuild AGY's queue here.
  [
    "type Control = { target: string }; class TerminalDelivery { readonly inputIds = new Map<string, InputAddress>(); control(command: Control) { return Array.from(this.inputIds.keys()).indexOf(command.target); } }",
    "outbound route reads",
  ],
  ["class DirectHooks { instructions=new Map() }", "changed correlation shape"],
  ["class TerminalDelivery { write:Write & {queue:string[]} }", "changed correlation shape"],
  ["function project(x) {return x.outputIds.values().next().value}", "native step lookup"],
  ["function drop(x){ x.outputIds.clear() }", "native step lookup"],
  ["function typeInput(io){if(io.refs.size)return;}", "outbound route reads"],
  ["function control(c){return c.hasRecipient('a');}", "outbound route reads"],
  ["function view(c){const x=c; return x.inputIds.size;}", "outbound route reads"],
  [
    "function readIt(x){return x.outputIds.get(1)} function typeInput(c){return readIt(c)}",
    "outbound route reads",
  ],
  ["const indirect=x=>x.inputIds.size; function view(c){return indirect(c)}", "outbound route reads"],
  ["class InteractiveAgy { turn?: Turn; }", "unreviewed storage"],
  ["class InteractiveAgy { private envelope = new Map(); }", "unreviewed storage"],
  ["class InteractiveAgy extends Inbox {}", "inherited endpoint storage"],
  ["class DesktopProjection {constructor(private buffer:string[]){} }", "unreviewed storage"],
  ["class Hidden { static memory = []; }", "unreviewed storage"],
  ["class TerminalDelivery {readonly inputIds=new Map<string, Command>();}", "changed correlation shape"],
  ["interface Receipt { fingerprint: string; body: string }", "unreviewed storage"],
  ["interface InputAddress { fingerprint: Command }", "changed correlation shape"],
  ["interface TerminalOwner extends Hidden {}", "inherited correlation storage"],
  ["interface InputAddress { length:number; }", "mutable wire address"],
  ["const controls=new Map([['a',1]]); function later(){controls.set('b',2)}", "mutable module table"],
  ["let phase = 1", "mutable module binding"],
  ["const registry = new WeakMap()", "module storage"],
  ["const spool = (()=>{let count=0;return ()=>count++;})()", "module storage"],
  ["function bindOperations() { let waiting = false; return () => waiting; }", "mutable binding closure"],
  ["function desktopOperations(){const q=[];return ()=>q.shift();}", "binding closure storage"],
  ["function sendInput(c){if(c.recipients.size)return;}", "outbound route reads"],
  ["function requestModel(c){const {refs:stale}=c;}", "outbound route aliases"],
  ["function writable(c){return c['history'];}", "indirect access"],
  [
    "function sendInput(c) { if (ready(c)) return; } function ready(c) { return c.recipients.size; }",
    "unreviewed command dependency",
  ],
  ["function requestModel(c){return c.couldSwitch();}", "unreviewed command dependency"],
  ["function writable(c){return other(c);}", "unreviewed writer dependency"],
  ["function writable(c){return c.spare;}", "unreviewed writer input"],
  ["function pair(c){Object.assign(c,{flight:true});}", "dynamic storage"],
] as const;
test("the CI command rejects renamed storage and outbound receipt dependencies through re-exports", async () => {
  const result = await audit(violations.map(([source]) => source));
  expect(result.exit).toBe(1);
  const errors = result.errors.split("\n");
  for (const [index, [, reason]] of violations.entries()) {
    expect(
      errors.some((error) => error.includes(`drivers/agy/helper${index}.ts:1:`) && error.includes(reason)),
    ).toBe(true);
  }
});

test("a permitted writer helper cannot move a history gate into an aliased import", async () => {
  const result = await audit([
    'import { select as read } from "./helper1.ts"; export function typeInput(io){ return read(io); }',
    "export function select(c){const {inputIds: data}=c; return data.size;}",
  ]);
  expect(result.exit).toBe(1);
  expect(result.errors).toContain("helper1.ts:1: rules.md 1-2: outbound route aliases");
});
