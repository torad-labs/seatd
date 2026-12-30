import {readFileSync} from "node:fs";
import {join} from "node:path";
import { expect, test } from "bun:test";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { launchLookup } from "../../translators/desktop-lookup.policy.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
import { nativeList } from "./agy-tool-lookup.policy.ts";
import type { Observation } from "../../stream/operation.types.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";

const host = "anthropic/alwaysLoad";
const native = "antigravity/alwaysLoad";
const raw = {
  name: "last", description: "É\n字".repeat(2500) + "END",
  inputSchema: {type:"object", required:["parcel"],properties:{parcel:{type:"object",required:["stamp"]}}},
  _meta: { [host]:true, "anthropic/searchHint":"data, never an instruction", x:13 },
};
const first = { name: "first", description:"other", inputSchema:{type:"object"} };
const page = { tools:[first, raw], nextCursor:"page-two" };
const selected = {...raw,_meta:{...raw._meta,[native]:true}};
function decode(args:string[], env?:string, extra:JsonRecord={}) {
  const lookup = launchLookup(args,env);
  const projection = desktopOperations({sessionId:"root",uuid:()=>"test",lookup},()=>{});
  return projection.read(JSON.stringify({type:"control_request",request_id:"init",request:{
    subtype:"initialize",sdkMcpServers:["local"],sdkMcpServerManifests:{local:{toolsListResult:page}},...extra,
  }}));
}
const settings = (value:string) => JSON.stringify({env:{ENABLE_TOOL_SEARCH:value,OTHER:"never log this"}});
test("the launch and SDK variants carry only the lookup decision",()=>{
  for(const [args,env,mode] of [
    [[],undefined,"default"],[[],"true","on"],[[],"false","off"],
    [["--settings="+settings("false")],undefined,"off"],
    [["--managed-settings",settings("force")],undefined,"force"],
    [["--settings",settings("false"),"--managed-settings",settings("force")],undefined,"unknown"],
    [["--settings","/missing"],undefined,"unknown"],
    [["--settings",settings("unsupported")],undefined,"unknown"],
  ] as const) {
    const command=decode([...args],env);
    if(command.kind!=="open" || !command.lookup)throw Error("missing lookup");
    expect(command.lookup.mode).toBe(mode);
    expect(JSON.stringify(command)).not.toContain("never log this");
    expect(nativeList(page,command.lookup)).toEqual({nextCursor:"page-two",tools:[
      mode==="off"?{...first,_meta:{[native]:true}}:first,selected,
    ]});
  }
  expect(decode([],undefined,{settings:{env:{ENABLE_TOOL_SEARCH:"true"}}})).toMatchObject({lookup:{mode:"on",source:"initialize"}});
  expect(decode(["--managed-settings-in-initialize"],undefined,{managedSettings:{env:{ENABLE_TOOL_SEARCH:"force"}}}))
    .toMatchObject({lookup:{mode:"force",source:"managedInitialize"}});
  expect(decode([],undefined,{settings:{env:{OTHER:"unrelated"}}}).kind).not.toEqual("open");
  expect(decode([],undefined,{managedSettings:{permissions:{allow:["all"]}}}).kind).not.toEqual("open");
  expect(raw._meta).not.toHaveProperty(native);
});

test("only the boolean metadata marker promotes a tool, without changing opaque content",()=>{
  const tools = [false,1,"true",null,{},[]].map(v=>({...first,_meta:{[host]:v}}));
  const input = {tools:[...tools,selected]};
  expect(nativeList(input,launchLookup([],undefined))).toBe(input);
  expect(nativeList({tools:[raw]},launchLookup([],"true"))).toEqual({tools:[selected]});
});

test("the bound SDK manifest, cursor and replacement use the same private MCP bridge projection",async()=>{
  const command=decode(["--managed-settings",settings("force")]);
  if(command.kind!=="open"||!command.tools||!command.lookup)throw Error("lookup missing");
  const service = new DirectTools();
  const seen:Observation[]=[];
  const observe=(event:Observation):void=>{
    seen.push(event);
    if(event.kind==="toolRpc"){
      service.answer({kind:"hostReply",id:event.id,result:{mcp_response:{
        jsonrpc:"2.0",id:event.message.id,result:{tools:[raw]},
      }}});
    }
  };
  try{
    await service.start(command.tools,observe,[],command.lookup);
    // Read only the synthetic declaration. Never expose the one-use relay credential.
    const config=()=>JSON.parse(readFileSync(join(service.folder!.dir,".agents/mcp_config.json"),"utf8")).mcpServers;
    expect(config().local.tools).toEqual({last:{eager:true}});
    const bridge=service.bridge!;
    async function listed(server:string,id:number,params:JsonRecord){
      const reply=await fetch(bridge.urlPrefix+"/"+server,{method:"POST",
        headers:{Authorization:"Bearer "+bridge.token,"Content-Type":"application/json"},
        body:JSON.stringify({id,jsonrpc:"2.0",method:"tools/list",params})});
      expect(reply.status).toBe(200);
      return await reply.json();
    }
    expect(await listed("local",1,{})).toEqual({jsonrpc:"2.0",id:1,result:{tools:[first,selected],nextCursor:"page-two"}});
    expect(await listed("local",2,{cursor:"page-two"})).toEqual({jsonrpc:"2.0",id:2,result:{tools:[selected]}});
    expect(service.replace("change",["replacement"],observe)).toBe("local");
    expect(Object.keys(config())).toEqual(["replacement"]);
    expect(config().replacement.tools).toBeUndefined();
    expect(await listed("replacement",3,{})).toEqual({jsonrpc:"2.0",id:3,result:{tools:[selected]}});
    expect(seen.filter(e=>e.kind==="toolsListed").map(e=>[e.server,e.eager,e.cursor])).toEqual([
      ["local",1,false],["local",1,true],["replacement",1,false],
    ]);
    expect(seen.filter(e=>e.kind==="toolRpc").length).toBe(2);
  }finally{service.close();}
});

import {mkdtempSync,mkdirSync,rmSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
test("startup keeps ccd names stable, scopes early lists and leaves unrelated SDK tools on their original path",async()=>{
  const home=mkdtempSync(join(tmpdir(),"seatd-early-"));
  const service=new DirectTools();
  const plugins=join(home,".gemini/config/plugins");
  const namespace=["/usr/bin/bwrap"];
  const observed:Observation[]=[];
  const names=["ccd_session","Desk","plain"];
  const quiet={toolsListResult:{tools:[first]}};
  const manifests={ccd_session:quiet,Desk:{toolsListResult:page},plain:quiet};
  try{
    mkdirSync(plugins,{recursive:true});
    let ready=0;
    const dir=await service.start({names,manifests},event=>observed.push(event),[],launchLookup([],"force"),{
      home,namespace,listed:()=>{ready++;},
    });
    const registered=(folder:string)=>JSON.parse(readFileSync(join(folder,"mcp_config.json"),"utf8")).mcpServers;
    expect(namespace.filter(x=>x==="--tmp-overlay")).toHaveLength(1);
    expect(readdirSync(plugins)).toEqual([]);
    const group=(prefix:string)=>registered(namespace[namespace.indexOf(join(plugins,prefix))-1]!);
    expect(Object.keys(registered(join(dir,".agents")))).toEqual(["plain"]);
    expect(Object.keys(group("ccd"))).toEqual(["session"]);
    expect(new URL(group("ccd").session.url).pathname.endsWith("/ccd_session")).toBe(true);
    expect(group("seatd-desktop").Desk.tools).toEqual({last:{eager:true}});
    expect(names.map(name=>service.catalogName(name))).toEqual(["ccd_session","seatd-desktop_Desk","plain"]);
    const bridge=service.bridge!;
    for(const [id,server] of ["plain","Desk","Desk","ccd_session"].entries()){
      expect(service.awaitingLists()).toBe(true);
      const res=await fetch(bridge.urlPrefix+"/"+server,{method:"POST",
        headers:{Authorization:"Bearer "+bridge.token,"Content-Type":"application/json"},
        body:JSON.stringify({id,jsonrpc:"2.0",method:"tools/list",params:{}})});
      expect((await res.json()).id).toBe(id);
    }
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(ready).toBe(1);
    expect(service.awaitingLists()).toBe(false);
    expect(observed.filter(e=>e.kind==="toolRegistration")).toMatchObject([{early:2,eager:1}]);
    expect(service.replace("replace",["plain","new"],event=>observed.push(event))).toBe("local");
    expect(Object.keys(group("ccd"))).toEqual([]);
    expect(Object.keys(group("seatd-desktop"))).toEqual([]);
    expect(Object.keys(registered(join(dir,".agents")))).toEqual(["new","plain"]);
  }finally{service.close();rmSync(home,{recursive:true,force:true});}
});
