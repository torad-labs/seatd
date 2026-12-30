import { expect,test } from "bun:test";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import {ChildWire} from "./agy-direct-child.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import type {JsonRecord} from "../../acp/acp-json.types.ts";
import {parseJsonRecordLine} from "../../acp/acp-json.policy.ts";

test("child wire scopes visible text and exact tool result to the launcher, excluding sibling, system and reasoning", async()=>{
 const wire=new ChildWire();
 const frames:JsonRecord[]=[];
 const desktop=desktopOperations({sessionId:"root",uuid:()=>crypto.randomUUID()},(line):void=>{
  const frame=parseJsonRecordLine(line);
  if(!frame)throw new Error("unreadable child frame");
  frames.push(frame);
 });
 const supplied:JsonRecord[]=[{source:"SYSTEM",type:"SYSTEM_MESSAGE",status:"DONE",content:"EXCLUDE",step_index:0},
  {source:"MODEL",type:"PLANNER_RESPONSE",step_index:1,status:"DONE",content:"VISIBLE",thinking:"EXCLUDE"}];
 async function transfer(payload:JsonRecord):Promise<void>{
  const run=hookRunOf({payload:{conversationId:"test-child",rootConversationId:"root",...payload},gone:Promise.resolve(),answer:()=>{throw new Error("no dispatch");}});
  if(!run)throw new Error("invalid hook");
  const text=supplied.map(v=>JSON.stringify(v)+"\n").join("")+"{";
  await wire.atHook(run,"launcher",{
   async readTranscript(id,range){
    expect(id).toBe("test-child");
    if(!("from" in range))throw new Error("unexpected tail");
    return {from:range.from,bytes:new TextEncoder().encode(text).slice(range.from)};
   }
  },(event):void=>desktop.tell(event));
 }
 await transfer({hookEventName:"PreToolUse",stepIdx:2,toolCall:{id:"file-call",name:"read_file",args:{Path:"a.txt"}}});
 supplied.push({source:"MODEL",type:"GENERIC",step_index:3,status:"DONE",content:"EXCLUDE"},
 {source:"MODEL",type:"GENERIC",step_index:2,status:"DONE",content:"FILE-CONTENT"});
 await transfer({hookEventName:"PreInvocation"});
 await transfer({hookEventName:"Stop",fullyIdle:true});
 expect(frames.map(v=>v.type)).toEqual(["assistant","assistant","user"]);
 expect(frames.every(v=>v.agent_id==="test-child" && v.parent_tool_use_id==="launcher" && v.session_id==="root")).toBe(true);
 const json=JSON.stringify(frames);
 expect(json).not.toContain("EXCLUDE");
 expect(json).toContain("VISIBLE");
 expect(json).toContain("FILE-CONTENT");
 expect(json).toContain('"tool_use_id":"file-call"');
 expect(wire.cursors.size).toBe(0);
});

test("A late addressed task completion survives an idle parent without ending a second turn", async () => {
 const {DirectOutput}=await import("./agy-direct-output.adapter.ts");
 const {DirectHooks}=await import("./agy-direct-hooks.service.ts");
 const observed:string[]=[];
 const hooks=new DirectHooks(event=>{observed.push(event.kind);});
 const output=new DirectOutput({binary:"unused",hookDirectory:"",uuid:()=>crypto.randomUUID(),opening:{conversation:undefined},capture:()=>{throw Error("unexpected action");}});
 output.identity={conversation:"root",model:undefined};
 output.routes=hooks;
 const task="root/task-12";
 hooks.tasks.shell.set(task,{category:"command",root:"root",task,call:"launch"});
 const finish=(source:string)=>output.line(JSON.stringify({event:"step_update",step_update:{step_index:12,conversation_id:source,state:"DONE",step_type:"tool",tool_name:"run_command"}}),hooks.observe);
 finish("foreign");
 expect(observed).toEqual([]);
 finish("root");
 finish("root");
 expect(observed).toEqual(["taskEnded"]);
});
