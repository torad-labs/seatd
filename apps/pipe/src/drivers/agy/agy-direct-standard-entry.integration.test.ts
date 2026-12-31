import { afterAll, expect, test } from "bun:test";
import {tmpdir} from "node:os";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {desktopOwner} from "./agy-desktop-owner.adapter.ts";
import {parseAcpBridgeConfig} from "../../acp/acp-bridge-config.policy.ts";
import {parseClaudeArgs} from "../../acp/acp-args.policy.ts";
import {TerminalCatalog} from "./agy-terminal-catalog.adapter.ts";
import {terminalFrame} from "../../translators/desktop-terminal.policy.ts";
import { endOwned, ownFolder, owning } from "../../acp/_acp-owned-processes.ts";
import { parseJsonRecordLine, wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command } from "../../stream/operation.types.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { controlRequest } from "../../translators/desktop-wire.policy.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";

afterAll(endOwned);

test("cooperative termination never asserts cancellation",()=>{
  const response=terminalFrame({sessionId:"session",uuid:()=>"typed"},{kind:"terminal",id:"stop",status:"stopped",result:{termination:"custom_hook"}});
  expect(response.user_message_uuid).toBe("stop");
  expect(response.stop_reason).toBeUndefined();
  expect(response.is_error).toBe(true);
});

test.skipIf(process.platform!=="linux"||!existsSync("/usr/bin/bwrap"))("managed entry without a wire flag, real private overlay and unchanged native preferences",async()=>{
  const home=mkdtempSync(join(tmpdir(),"seatd-standard-"));
  const before=Bun.env.HOME;
  const folder=join(home,".gemini","antigravity-cli");
  const settings=join(folder,"settings.json");
  const library=join(home,".local/lib/seatd/libseatd_screen.so");
  const cwd=process.cwd();
  const authorize=JSON.stringify({trustedWorkspaces:[cwd]});
  try{
    for(const dir of ["brain","conversations","mcp"])mkdirSync(join(folder,dir),{recursive:true});
    mkdirSync(join(home,".local/lib/seatd"),{recursive:true});
    // Selector only. No library loaded, no real configuration or account.
    writeFileSync(library,"");Bun.env.HOME=home;
    writeFileSync(settings,JSON.stringify({trustedWorkspaces:[]}));
    const input=["--stands-in-for=/test/claude","--model","claude-antigravity--gem-helium","--effort","low"];
    const config=parseAcpBridgeConfig(input);
    const launch=parseClaudeArgs(config.restArgv,{fallbackVersion:"2.1.358"});
    expect(desktopOwner(config,launch)).toBeUndefined();
    expect(JSON.parse(readFileSync(settings,"utf8")).trustedWorkspaces).toEqual([]);
    writeFileSync(settings,authorize);
    expect(desktopOwner(parseAcpBridgeConfig([]),launch)).toBeUndefined();
    for(const transport of ["direct","record","interactive","desktop"]){
      expect(desktopOwner(parseAcpBridgeConfig(["--agy-wire="+transport,...input]),launch)).toBeUndefined();
    }
    const route=desktopOwner(config,launch)!;
    expect(route.folder).toBe(folder);
    expect(route.namespace[0]).toBe("/usr/bin/bwrap");
    expect(desktopOwner(config,{...launch,permissionMode:"plan"})?.mode).toBe("plan");
    expect(desktopOwner(config,{...launch,resume:"unknown"})).toBeUndefined();
    const catalog=new TerminalCatalog(folder,route.namespace,join(home,"address"));
    try{
      const agent=Bun.spawn({cmd:[...route.namespace,"/bin/sh","-c",
        'set -eu; cd "$HOME/.gemini/antigravity-cli"; printf private > settings.json; mkdir mcp/isolated; printf "%s" "$TOOL" > mcp/isolated/last.json; printf ok > brain/marker'],
        cwd:home,env:{HOME:home,PATH:"/usr/bin:/bin",TOOL:JSON.stringify({name:"last",description:"complete"})},stdout:"ignore",stderr:"pipe"});
      const errors=await new Response(agent.stderr).text();
      expect({code:await agent.exited,errors}).toEqual({code:0,errors:""});
      expect(readFileSync(settings,"utf8")).toBe(authorize);
      expect(readFileSync(join(folder,"brain","marker"),"utf8")).toBe("ok");
      expect(existsSync(join(folder,"mcp/isolated"))).toBe(false);
      expect(catalog.rows(["isolated","unknown"])).toEqual([{name:"isolated",status:"connected",tools:[{name:"last",description:"complete"}]},{name:"unknown",status:"pending"}]);
    }finally{catalog.close();}
  }finally{
    if(before===undefined)delete Bun.env.HOME;else Bun.env.HOME=before;
    rmSync(home,{recursive:true,force:true});
  }
});

import {mountSdkBundle} from "./agy-terminal-registration.adapter.ts";
test.skipIf(process.platform!=="linux"||!existsSync("/usr/bin/bwrap"))("MCP bootstrap uses an isolated child mount without touching the plugin directory",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"seatd-root-"));
  try{
    const plugins=join(dir,".gemini/config/plugins");
    const source=join(dir,"relay");
    mkdirSync(join(plugins,"existing"),{recursive:true});
    mkdirSync(join(source,".agents"),{recursive:true});
    writeFileSync(join(source,".agents/mcp_config.json"),'{"mcpServers":{}}',{mode:0o600});
    expect(mountSdkBundle(source,dir,[])).toBeUndefined();
    const ns=["/usr/bin/bwrap","--ro-bind","/","/","--proc","/proc","--dev","/dev","--unshare-pid","--die-with-parent"];
    expect(mountSdkBundle(source,dir,ns)).toBeDefined();
    const child=Bun.spawn({cmd:[
      ...ns,"/bin/sh","-c",'set -eu; cd "$HOME/.gemini/config/plugins"; test -d existing; test -r seatd-desktop/plugin.json; test -r seatd-desktop/mcp_config.json; ! test -w seatd-desktop/plugin.json'],
      cwd:plugins,env:{HOME:dir,PATH:"/usr/bin:/bin"},stdout:"ignore",stderr:"pipe"});
    const errors=await new Response(child.stderr).text();
    expect({code:await child.exited,errors}).toEqual({code:0,errors:""});
    expect(existsSync(join(plugins,"seatd-desktop"))).toBe(false);
    expect(existsSync(join(plugins,"existing"))).toBe(true);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

const context = { sessionId: "root", uuid: (): string => crypto.randomUUID() };
const secret = crypto.randomUUID();

function statusLine(id: string, options: JsonRecord): string {
  return JSON.stringify(controlRequest(id, "mcp_status", options));
}

function readControl(line: string): Command {
  const input = Bun.spawnSync(["/bin/cat"], { stdin: new TextEncoder().encode(line), stdout: "pipe", env: {} });
  if (input.exitCode !== 0) {
    throw new Error("Control input failed");
  }
  return desktopOperations(context, () => undefined).read(input.stdout.toString());
}

const queries = [
  { id: "default", options: {}, semantic: {} },
  { id: "include", options: wireObject([["with_config_errors", true]]), semantic: { shouldIncludeConfigErrors: true } },
  { id: "exclude", options: wireObject([["with_config_errors", false]]), semantic: { shouldIncludeConfigErrors: false } },
];

for (const { id, options, semantic } of queries) {
  test(`MCP status translates ${id} without carrying wire fields`, () => {
    expect<unknown>(readControl(statusLine(id, options))).toStrictEqual({ kind: "boundary", id, intent: "mcp.status", ...semantic });
  });
}

for (const [key, value] of [["with_config_errors", "false"], ["with_config_errors", null], ["extra", secret]] as const) {
  test(`MCP status rejects ${key} of type ${typeof value} at the translator`, () => {
    expect(readControl(statusLine("bad", wireObject([[key, value]])))).toStrictEqual({ kind: "invalid", id: "bad" });
  });
}

test("MCP status keeps unrelated boundary fields intact", () => {
  const fields = { subtype: "mcp_reconnect", server: secret };
  const line = JSON.stringify(controlRequest("other", fields.subtype, fields));
  expect(readControl(line)).toStrictEqual({ kind: "boundary", id: "other", intent: "mcp.reconnect", fields });
});

function offlineAdapter(dir: string): InteractiveAgy {
  const adapter = new InteractiveAgy({
    binary: "",
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    model: "gemini-helium",
    effort: "low",
    prefix: "claude-antigravity--",
    log: (): undefined => undefined,
    witness: {
      dir,
      binDir: dir,
      generation: "1",
      origin: { bootId: undefined, pidDomain: undefined },
      close: (): undefined => undefined,
    },
  });
  const tools = new DirectTools();
  Object.assign(tools, { names: ["local", "pending"] });
  Object.assign(adapter, { tools, term: {}, screen: { frame: () => "", [Symbol.dispose]: () => undefined } });
  return adapter;
}
const tool = { name: "read", description: "Read" };

async function readStatus(dir: string): Promise<{ phases: string[]; bytes: string; exit: number }> {
  const adapter = offlineAdapter(dir);
  const catalog = new TerminalCatalog(dir, [], dir);
  await Bun.write(join(catalog.path, "local", "read.json"), JSON.stringify({ ...tool, token: secret }));
  const sink = owning(Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", env: {} }));
  const output = new Response(sink.stdout).text();
  const translator = desktopOperations(context, (line) => sink.stdin.write(line));
  const pair = bindOperations({ translator, adapter }, dir);
  const phases: string[] = [];
  try {
    Object.assign(adapter, { catalog });
    for (const { id, options } of queries) {
      phases.push(await pair.read(statusLine(id, options)));
    }
    Object.assign(adapter, { catalog: undefined });
    phases.push(await pair.read(statusLine("absent", {})));
    phases.push(await pair.read(statusLine("bad", { extra: secret })));
    phases.push(await pair.read(JSON.stringify(controlRequest("other", "mcp_reconnect", { server: secret }))));
  } finally {
    Object.assign(adapter, { term: undefined });
    await pair.close();
    await sink.stdin.end();
    catalog.close();
  }
  return { phases, bytes: await output, exit: await sink.exited };
}

test("MCP status preserves the isolated catalog, fallback and redacted journal", async () => {
  const dir = `/tmp/sd-mcp-${crypto.randomUUID()}`;
  const cleanup = ownFolder(dir);
  try {
    const { phases, bytes, exit } = await readStatus(dir);
    expect(exit).toBe(0);
    expect(bytes).not.toContain(secret);
    const lines = bytes.trim().split("\n").map(parseJsonRecordLine);
    expect(lines).toHaveLength(phases.length);
    const mcpServers = [{ name: "local", status: "connected", tools: [tool] }, { name: "pending", status: "pending" }];
    for (const [index, { id }] of queries.entries()) {
      const response = wireObject([["request_id", id], ["subtype", "success"], ["response", { mcpServers }]]);
      expect(lines[index]).toMatchObject({ type: "control_response", response });
    }
    expect(phases).toEqual(["local", "local", "local", "separate_interface", "invalid", "unverified"]);
  } finally {
    cleanup();
  }
});
