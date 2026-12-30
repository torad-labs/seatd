import {expect,test} from "bun:test";
import {plannerEnd,correlateHook,type EndAddress} from "./agy-terminal-end.policy.ts";
import {hookRunOf} from "./agy-pipe-lines.policy.ts";
import type {JsonRecord} from "../../acp/acp-json.types.ts";
import {desktopOperations} from "../../translators/desktop-operations.service.ts";
import {session} from "../../translators/_desktop-samples.ts";
const planner={source:"MODEL",type:"PLANNER_RESPONSE",status:"DONE",content:"**Finished**",step_index:7};
function notify(t:EndAddress,values:JsonRecord={}){
  const hook=hookRunOf({payload:{conversationId:"owner",hookEventName:"Stop",terminationReason:"NO_TOOL_CALL",fullyIdle:true,...values},
    gone:new Promise<void>(()=>{}),answer:()=>{}});
  if(!hook)throw Error("invalid supplied callback");
  correlateHook(t,"owner",hook);
}
function start():EndAddress{
  const t:EndAddress={step:4};notify(t,{hookEventName:"PreInvocation"});return t;
}
for(const stopFirst of [false,true])test("root completion before render even with unresolved IDs, Stop first="+stopFirst,()=>{
  const t=start();
  if(stopFirst)notify(t);
  expect(plannerEnd(stopFirst?[]:[planner],t,true,false)).toBeUndefined();
  if(!stopFirst)notify(t);
  const result=plannerEnd([planner],t,true,false);
  expect(result).toMatchObject({source:"stop_and_planner",response:"**Finished**"});
  const out:JsonRecord[]=[];
  const endpoint=desktopOperations({sessionId:session,uuid:()=>crypto.randomUUID()},line=>out.push(JSON.parse(line)));
  endpoint.tell({kind:"pendingInput",id:"unknown",count:1});
  endpoint.tell({kind:"terminal",id:"root",status:"success",result:result!});
  endpoint.tell({kind:"unresolvedInput",id:"unknown"});
  expect(out.filter(o=>o.type==="result")).toMatchObject([{user_message_uuid:"root",is_error:false}]);
  expect(out.some(o=>o.state==="refused"||o.state==="started")).toBe(false);
  expect(out.at(-1)).toMatchObject({subtype:"notification",command_uuid:"unknown"});
});
test("a stale, child, interrupted or non-idle hook cannot complete this root",()=>{
  for(const v of [{conversationId:"child",rootConversationId:"owner"},{conversationId:"other"},{stepIdx:3},{stepIdx:9},
    {fullyIdle:false},{continuationActive:true},{terminationReason:"USER_CANCELED"},{terminationReason:"TERMINAL_CUSTOM_HOOK"},{error:"failed"}]){
    const t=start();notify(t,v);expect(plannerEnd([planner],t,true,true)).toBeUndefined();
  }
  const prev=start();notify(prev);prev.step=6;
  expect(plannerEnd([planner],prev,true,true)).toBeUndefined();
  const t=start();notify(t);notify(t,{hookEventName:"PreInvocation"});
  expect(plannerEnd([planner],t,true,true)).toBeUndefined();
});
test("partial text, later tools and new user input cannot complete a previous response",()=>{
  const t=start();notify(t);
  for(const extra of [{type:"USER_INPUT"},{status:"RUNNING"},{tool_calls:[{name:"work"}]},{source:"other"},{content:" "}]){
    expect(plannerEnd([planner,{...planner,...extra,step_index:8}],t,true,true)).toBeUndefined();
  }
});
