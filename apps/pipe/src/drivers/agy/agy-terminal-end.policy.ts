import {arrayField,isJsonRecord,stringField} from "../../acp/acp-json.policy.ts";
import type {JsonRecord} from "../../acp/acp-json.types.ts";
import type {AgyHookRun} from "./agy-pipe.types.ts";

// This address belongs to one dispatched root. No hook, output, or decision
// survives that address. AGY 1.6.5 does not always supply stepIdx on Stop.
type EndAddress={step?:number;invocation?:number;naturalAfter?:number;stopIndex?:number};
function correlateHook(address:EndAddress|undefined,owner:string|undefined,run:AgyHookRun):void{
  if(!address||!owner||run.root!==owner||run.conversation!==owner)return;
  if(run.event==="PreInvocation"){
    address.invocation=address.step;
    address.naturalAfter=undefined;address.stopIndex=undefined;
  }
  if(run.event!=="Stop"||address.step===undefined||address.invocation===undefined)return;
  if(run.step!==undefined&&run.step<=address.step)return;
  address.naturalAfter=run.isIdle&&run.termination==="natural"?address.step:undefined;
  address.stopIndex=run.step;
}
function plannerEnd(rows:readonly JsonRecord[],address:EndAddress,hooked:boolean,idle:boolean){
  const step=address.step;
  if(step===undefined)return;
  // Never walk backwards past a new user record, tool call or partial planner.
  const last=rows.findLast(row=>row.type==="USER_INPUT"||row.type==="PLANNER_RESPONSE");
  if(!last||last.type!=="PLANNER_RESPONSE"||last.source!=="MODEL"||last.status!=="DONE"||
    typeof last.step_index!=="number"||last.step_index<=step||arrayField(last,"tool_calls").length||
    (last.tool_calls!=null&&(!Array.isArray(last.tool_calls)||!last.tool_calls.every(isJsonRecord))))return;
  const response=stringField(last,"content")?.trim();
  if(!response)return;
  if(hooked){
    if(address.naturalAfter!==step||(address.stopIndex!==undefined&&address.stopIndex!==last.step_index))return;
  }else if(!idle)return;
  return {response,model:last.model,step:last.step_index,source:hooked?"stop_and_planner":"terminal_and_planner"};
}
export {correlateHook,plannerEnd,type EndAddress};
