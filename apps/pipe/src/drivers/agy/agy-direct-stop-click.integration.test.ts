import { expect,test } from "bun:test";
import { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

test("installed Stop additions preserve the main action and never invent queue cancellation",()=>{
  const decode=(flags:object)=>desktopCommand(JSON.stringify({type:"control_request",request_id:"press",request:{subtype:"interrupt",...flags}}));
  expect(decode({cancel_loop_wakeups:true})).toEqual({kind:"interrupt",id:"press",cancelLoopWakeups:true});
  expect(decode({cancel_queued:true})).toEqual({kind:"interrupt",id:"press",cancelQueued:true});
  expect(decode({cancel_queued:"true"}).kind).toBe("invalid");
  expect(decode({cancel_loop_wakeups:1}).kind).toBe("invalid");
  expect(decode({cancel_queued:true,for_user_message_uuids:["another"]}).kind).not.toBe("interrupt");
  expect(decode({cancel_queued:true,send_now:true,message_uuid:"m"}).kind).not.toBe("interrupt");
  const observations:Observation[]=[];
  const hooks=new DirectHooks(v=>{observations.push(v);});
  const replies:unknown[]=[];
  const h=hookRunOf({payload:{conversationId:"owned",hookEventName:"PreInvocation"},gone:new Promise<void>(()=>{}),answer:v=>{replies.push(v);}});
  if(!h)throw new Error("no hook");
  hooks.take(h);
  expect(hooks.interrupt("press","owned",["cancel_loop_wakeups"])).toBe("transferring");
  expect(hooks.interrupt("duplicate","owned",["cancel_queued"])).toBe("unavailable");
  expect(replies).toEqual([{terminationBehavior:"terminate"}]);
  expect(observations.some(v=>v.kind==="ack")).toBe(false);
  hooks.settleStop(true);
  expect(observations.at(-1)).toEqual({kind:"ack",id:"press",facts:{interrupted:true,seatd_unavailable:["cancel_loop_wakeups"]}});
  hooks.close();
});
