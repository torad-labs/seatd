import {expect,test} from "bun:test";
import {desktopCommand} from "../../translators/desktop-operations.policy.ts";
import {encodeDesktop} from "../../translators/desktop-wire.policy.ts";
import {DirectHooks} from "./agy-direct-hooks.service.ts";
import type {Observation} from "../../stream/operation.types.ts";
import type {JsonRecord} from "../../acp/acp-json.types.ts";
function opening(extra:JsonRecord={}){
 const payload={agentSdkVersion:"0.3.358",appendSystemPrompt:"Private instructions",systemPromptSnapshot:true,forwardSubagentText:true,
  hooks:{PreToolUse:[{matcher:"Read|Write",hookCallbackIds:["read"]},{matcher:"mcp__.*",hookCallbackIds:["host"]}],UserPromptSubmit:[{hookCallbackIds:["submit"]}],Stop:[{hookCallbackIds:["stop"]}]},
  sdkMcpServers:["Tools"],sdkMcpServerConfigs:{Tools:{dataFlowServer:{},tools:[]}},sdkMcpServerManifests:{Tools:{toolsListResult:{tools:[]}}},
  codeRunningMcpTools:{},webSearchIsolationExemptMcpServers:[],toolAliases:{},supportedDialogKinds:[],promptSuggestions:true,perTaskStopAffordance:true,rapidFollowupPreempt:true,forwardNestedSubagentToolCalls:true,plugins:[],...extra};
 return desktopCommand(encodeDesktop({type:"control_request",id:"gateway",name:"initialize",payload}));
}
test("manager request preserves SDK tools and preflight while excluding unsupported effects",async()=>{
 const command=opening();
 expect(command.kind).toBe("open");
 if(command.kind!=="open")throw Error("missing registration");
 expect(command.tools?.names).toEqual(["Tools"]);
 expect(command.desktop?.omitted).toContain("hooks.Stop");
 const events:Observation[]=[];
 const hooks=new DirectHooks(e=>events.push(e));
 hooks.cwd="/test";
 hooks.configure(command.desktop);
 const pending=hooks.reviewPrompt("Sample");
 await Promise.resolve();
 const e=events[0]!;
 expect(e.kind).toBe("promptReview");
 expect(hooks.answer({id:"other",kind:"hostReply",result:{}})).toBe("expired");
 expect(hooks.answer({id:e.id,kind:"hostReply",result:{decision:"block"}})).toBe("answered");
 expect(await pending).toBe(false);
 expect(hooks.answer({id:e.id,kind:"hostReply",result:{}})).toBe("expired");
 hooks.close();
});
test("unsupported required hook or foreign SDK config never launch",()=>{
 for(const extra of [{hooks:{Stop:[{hookCallbackIds:["required"],onFailure:"block"}]}},{unsupportedKey:true},{sdkMcpServerConfigs:{Other:{}}},{sdkMcpServerConfigs:{Tools:{command:"forbidden"}}}]){
   expect(opening(extra).kind).toBe("unmapped");
 }
});

import {desktopOperations} from "../../translators/desktop-operations.service.ts";
test("return the installed launch contract separately from the native version",()=>{
 const frames:string[]=[];
 const desktop=desktopOperations({sessionId:"sample",contractVersion:"2.1.358",uuid:()=>"synthetic"},line=>frames.push(line));
 desktop.tell({kind:"ready",id:"start",model:"example",conversation:"owner"});
 desktop.tell({kind:"version",id:"version",facts:{version:"1.6.5"}});
 expect(JSON.parse(frames[2]!).response.response).toEqual({version:"2.1.358",native_version:"1.6.5",provider_bridge:"seatd"});
 const init=JSON.parse(frames[0]!);
 expect(init.mcp_servers).toEqual([]);
 expect(init.tools).toEqual([]);
 const response=JSON.parse(frames[1]!).response;
 expect(response.request_id).toBe("start");
 for(const value of [init,response.response]){
   expect(value.claude_code_version).toBe("2.1.358");
   expect(value.provider_bridge).toBe("seatd");
   expect(value.capabilities).toEqual([]);
 }
});
