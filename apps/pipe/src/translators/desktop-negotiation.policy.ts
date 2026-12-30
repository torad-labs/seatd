import {arrayField,isJsonRecord,recordField,stringField} from "../acp/acp-json.policy.ts";
import type {JsonRecord} from "../acp/acp-json.types.ts";
import type {Command,RegisteredReview} from "../stream/operation.types.ts";

type Opening=Extract<Command,{kind:"open"}>;
const metadata=new Set([
  "appendSystemPrompt","systemPromptSnapshot","toolAliases","codeRunningMcpTools",
  "webSearchIsolationExemptMcpServers","supportedDialogKinds","perTaskStopAffordance",
  "rapidFollowupPreempt","forwardNestedSubagentToolCalls","agentSdkVersion","plugins",
]);
const supportedHooks=new Set(["PreToolUse","UserPromptSubmit"]);
const advisory=new Set(["PermissionDenied","Stop","PostToolUse","PostToolUseFailure","SubagentStop","PostToolBatch","SessionStart"]);

/** Additional options observed on the installed Code tab. A requested feature is
 * not negotiated merely by being present. Never execute SDK config as a local server. */
function desktopOptions(request:JsonRecord):Opening["desktop"]|undefined {
  if(request.agentSdkVersion!=="0.3.358" || request.systemPromptSnapshot!==true ||
     !Array.isArray(request.sdkMcpServers) || !isJsonRecord(request.hooks) ||
     typeof request.appendSystemPrompt!=="string")return;
  const omitted:string[]=[];
  for(const k of Object.keys(request)){
    if(!metadata.has(k) && k!=="promptSuggestions")continue;
    const v=request[k];
    if(["toolAliases","codeRunningMcpTools"].includes(k) && !isJsonRecord(v))return;
    if(["webSearchIsolationExemptMcpServers","supportedDialogKinds","plugins"].includes(k) && !Array.isArray(v))return;
    if(["perTaskStopAffordance","rapidFollowupPreempt","forwardNestedSubagentToolCalls","promptSuggestions"].includes(k) && typeof v!=="boolean")return;
    if(!["agentSdkVersion","appendSystemPrompt","systemPromptSnapshot"].includes(k))omitted.push(k);
  }
  const names=arrayField(request,"sdkMcpServers");
  if(request.sdkMcpServerConfigs!==undefined && !isJsonRecord(request.sdkMcpServerConfigs))return;
  for(const [server,spec] of Object.entries(recordField(request,"sdkMcpServerConfigs")??{})){
    if(!names.includes(server) || !isJsonRecord(spec))return;
    for(const [k,v] of Object.entries(spec)){
      if(k==="dataFlowServer" && isJsonRecord(v))continue;
      if((k==="tools" || k==="remoteControlMetaKeys") && Array.isArray(v))continue;
      return;
    }
  }
  const reviews:RegisteredReview[]=[];
  const prompts:string[]=[];
  for(const [name,group] of Object.entries(request.hooks)){
    if(!Array.isArray(group) || !(supportedHooks.has(name)||advisory.has(name)))return;
    if(advisory.has(name))omitted.push("hooks."+name);
    for(const item of group){
      if(!isJsonRecord(item) || Object.keys(item).some(k=>!["hookCallbackIds","matcher","onFailure","replacedByFrame","timeout"].includes(k)))return;
      const ids=arrayField(item,"hookCallbackIds");
      if(!ids.length || (item.matcher!==undefined && typeof item.matcher!=="string"))return;
      if(item.onFailure==="block" && !supportedHooks.has(name))return;
      const matcher=stringField(item,"matcher")??"*";
      if(name==="PreToolUse" && matcher!=="*"){
        try{new RegExp(matcher,"u");}catch{return;}
      }
      for(const callback of ids){
        if(typeof callback!=="string" || !callback)return;
        if(name==="PreToolUse")reviews.push({matcher,callback});
        if(name==="UserPromptSubmit")prompts.push(callback);
      }
    }
  }
  return {instructions:request.appendSystemPrompt,reviews,prompts,omitted};
}
export {desktopOptions,metadata};
