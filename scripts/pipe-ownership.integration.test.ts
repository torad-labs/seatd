import { afterAll, expect, test } from "bun:test";

const check = Bun.fileURLToPath(new URL("pipe-ownership-check.ts", import.meta.url));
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
      readonly recipients=new Map<string,number>();
      project(id:string){ return this.recipients.get(id); }
      writable(command:Command){return this.keyboard.writable(command);}
      sendInput(command:Command){ return this.keyboard.submit(command); }
    }
    function pair(command:Command){const keys=new Set(command.ids);return Array.from(keys);}
  `,
    ]),
  ).toMatchObject({ exit: 0, errors: "" });
});
const violations = [
  ["class InteractiveAgy { turn?: Turn; }", "unreviewed storage"],
  ["class InteractiveAgy { private envelope = new Map(); }", "unreviewed storage"],
  ["class InteractiveAgy extends Inbox {}", "inherited endpoint storage"],
  ["class DesktopProjection {constructor(private buffer:string[]){} }", "unreviewed storage"],
  ["class Hidden { static memory = []; }", "unreviewed storage"],
  ["class TerminalDelivery {readonly refs=new Map<string, Command>();}", "changed correlation shape"],
  ["interface Receipt { fingerprint: string; body: string }", "unreviewed storage"],
  ["interface Receipt { fingerprint: Command }", "changed correlation shape"],
  ["interface TerminalOwner extends Hidden {}", "inherited correlation storage"],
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
