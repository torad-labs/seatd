// One mock caller for the offline comparison and the explicit live suite.
// The only encoding path is the production Desktop codec. The backend never runs here.
import {a,b,c,opener,session} from "../../apps/pipe/src/translators/_desktop-samples.ts";
import {requests,user,variants} from "../../apps/pipe/src/translators/_desktop-cases.ts";
import { clickCases, clickTrace } from "../../apps/pipe/src/translators/_desktop-steering.ts";
import { type DesktopInput, encodeDesktop, replyToDesktopCallback } from "../../apps/pipe/src/translators/desktop-wire.policy.ts";
import { parseJsonRecordLine, recordField, stringField } from "../../apps/pipe/src/acp/acp-json.policy.ts";

const input = parseJsonRecordLine(await Bun.stdin.text());
if (!input) throw new Error("missing invocation");
const id = stringField(input, "id") ?? "";
const kind = input.kind;
const encode = (v: DesktopInput): string => encodeDesktop(v);
if (kind === "deck") {
  const ids = new Map([[session, String(input.session)], [a, String(input.a)], [b, String(input.b)], [c, String(input.c)], [opener, String(input.opener)]]);
  const rekey = (v: DesktopInput): string => {
    const value = JSON.parse(JSON.stringify(v, (_, x) => ids.get(x) ?? x));
    if (!input.reference && v.type !== "user") value.id = crypto.randomUUID();
    return encode(value);
  };
  const clicks = clickCases().map(config => {
    const trace = clickTrace(config);
    return { config, boundary: trace.boundary, selected: trace.selected.map(n=>ids.get(n)), late: ids.get(trace.arrival.id), frames: trace.sent.map(rekey) };
  });
  const more=[crypto.randomUUID(),crypto.randomUUID(),crypto.randomUUID()];
  const five=clickTrace({mode:"held",accepted:false,capability:false,equal:false,late:false,removable:false},more);
  const bigger={selected:five.selected.map(n=>ids.get(n)??n),late:ids.get(c),boundary:five.boundary,frames:five.sent.map(rekey),config:{capability:false}};
  const buttons=[a,more[0]!,more[2]!].map(pressed=>{
    const trace=clickTrace({mode:"deferred",accepted:false,capability:true,equal:false,late:false,removable:false},more,pressed);
    return {pressed:ids.get(trace.pressed)??trace.pressed,selected:trace.selected.map(x=>ids.get(x)??x),frames:trace.sent.map(rekey)};
  });
  const controls = Object.fromEntries(requests().map(request=>[request.name,rekey(request)]));
  const review = rekey({type:"control_request",id,name:"initialize",payload:{hooks:{PreToolUse:[{matcher:"*",hookCallbackIds:["hook_0"],onFailure:"block"}]}}});
  console.log(JSON.stringify({controls, clicks, buttons, bigger, variants:variants.map(rekey),review}));
} else if(kind==="delivery"){
 const origin=recordField(input,"origin");
 const content=stringField(input,"content");
 const session=stringField(input,"session");
 const timestamp=stringField(input,"timestamp");
 if(!origin || !content || !session || !timestamp)throw new Error("incomplete host input");
 const frame={type:"user",id,session,content,timestamp,origin} as const;
 console.log(encode(frame));
} else if(kind==="replaceTools"){
  const servers=recordField(input,"servers");
  if(!servers)throw new Error("missing registrations");
  console.log(encode({type:"control_request",id,name:"mcp_set_servers",payload:{servers}}));
} else if(kind==="tools"){
  const payload=recordField(input,"payload");
  if(!payload)throw new Error("missing tool registration");
  const cmd={type:"control_request",id,name:"initialize",payload} as const;
  if(input.verify===true){
    const {setup}=await import("../../apps/pipe/src/drivers/agy/_desktop-scenes.adapter.ts");
    const s=setup(Bun.env.HOME+"/run");
    try{
      const row=s.client.send("registration",cmd);
      console.log(JSON.stringify({effects:s.effects,received:row.received,serialized:row.serialized,disposition:row.disposition}));
    }finally{await s.client.close();}
  }else console.log(encode(cmd));
} else if(kind==="foregroundStop"){
  if(input.option!=="wake" && input.option!=="queued")throw new Error("unknown foreground stop");
  console.log(encode({type:"control_request",id,name:"interrupt",payload:input.option==="wake"?{cancel_loop_wakeups:true}:{cancel_queued:true}}));
} else if(kind==="model"){
  const model=stringField(input,"model");
  if(!model)throw new Error("missing model");
  console.log(encode({type:"control_request",id,name:"set_model",payload:{model}}));
} else if (kind==="task"){
  const target=stringField(input,"target");
  if(!target)throw new Error("missing task");
  if(input.action==="model" && typeof input.model==="string")console.log(encode({type:"control_request",id,name:"set_task_model",payload:{task_id:target,model:input.model}}));
  else if(input.action==="output")console.log(encode({type:"control_request",id,name:"get_task_output",payload:{task_id:target}}));
  else if(input.action==="stop")console.log(encode({type:"control_request",id,name:"stop_task",payload:{task_id:target,...(input.person===true && {by_person:true})}}));
  else throw new Error("unknown task operation");
} else if(kind==="withdraw" && typeof input.target==="string"){
  console.log(encode({type:"control_request",id,name:"cancel_async_message",payload:{message_uuid:input.target}}));
} else if (kind === "turn") {
  const content = input.content;
  if (!Array.isArray(content) || !content.every(x=>typeof x==="string")) throw new Error("bad parts");
  console.log(encode({...user(id, "",input.next===true?"next":undefined),session:String(input.session),content:content.map(text=>({type:"text",text}))}));
} else if (kind === "callback") {
  const data = recordField(input,"request");
  const result = recordField(input,"result");
  if (!data || !result) throw new Error("missing reply");
  const name = data.subtype;
  if (name!=="can_use_tool" && name!=="hook_callback" && name!=="mcp_message") throw new Error("unregistered callback");
  console.log(encode(replyToDesktopCallback({name,id,payload:data},result)));
} else if (kind === "cancel") {
  console.log(encode({type:"control_cancel_request",id}));
} else throw new Error("unknown action");
