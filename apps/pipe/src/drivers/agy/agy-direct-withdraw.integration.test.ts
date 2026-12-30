import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch, setup } from "./_desktop-scenes.adapter.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { clickTrace } from "../../translators/_desktop-steering.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { Observation } from "../../stream/operation.types.ts";

// Source-verified no-update branch. Both real graphical captures had zero
// waiting notices, A next, B next, then two withdrawals for the original IDs.
for (const equal of [false,true]) {
  test("sent next pair, two withdrawals, late C, no replay or widening, equal="+equal,async()=>{
    const root=mkdtempSync(join(tmpdir(),"withdrawal-"));
    const s=setup(root);
    try {
      launch(s);
      s.adapter.input=s.id();
      s.adapter.address={root:s.owner,step:0};
      const offset=s.effects.length;
      const trace=clickTrace({mode:"deferred",capability:false,accepted:false,late:true,removable:false,equal});
      expect(trace.sent).toHaveLength(4);
      const selected=trace.selected;
      for (const [i,frame] of trace.sent.slice(0,2).entries()){
        const row=s.send("next",frame);
        expect(row.received).toMatchObject({kind:"defer",priority:"next",id:selected[i]});
        expect(row.disposition).toBe("isolated");
        // The capture stopped before OS I/O. Supply only the outstanding reply
        // address from the prior trace, never an acknowledgment or result.
        s.adapter.inFlightInputs.set(selected[i]!,performance.now());
      }
      const late=trace.arrival.id;
      s.adapter.inFlightInputs.set(late,performance.now());
      for(const [i,frame] of trace.sent.slice(2).entries()){
        const row=s.send("withdraw",frame);
        expect(row.received).toMatchObject({kind:"withdraw",target:selected[i]});
        expect(row.output).toHaveLength(1);
        expect(row.output[0]).toMatchObject({type:"control_response",response:{request_id:row.received?.id,
          response:{cancelled:false,seatd_source:"seatd",seatd_reason:"handoff_started",seatd_unavailable:["cancel_async_message"]}}});
      }
      expect([...s.adapter.inFlightInputs.keys()]).toEqual([...selected,late]);
      expect(s.effects.slice(offset).map(x=>x.value.channel)).toEqual(["stdin","stdin"]);
      const db=new Database(s.client.path,{readonly:true});
      try {
        const pairs=db.query("select w.correlation,d.correlation as target from exchange w join exchange d on d.correlation=json_extract(w.data,'$.target') where w.operation='withdrawal' and w.phase='outcome' and d.operation='defer' and d.phase='attempt' and json_extract(w.data,'$.disposition')='handoff_started'").all();
        expect(pairs).toHaveLength(2);
      } finally {db.close();}
    } finally {s.adapter.input=undefined;s.adapter.inFlightInputs.clear();await s.client.close();rmSync(root,{recursive:true});}
  });
}
test("a missing hook cannot stage an unsent transfer and a late request cannot cancel a sibling",async()=>{
  const root=mkdtempSync(join(tmpdir(),"unsent-"));
  const s=setup(root);
  try {
    launch(s);
    const target=s.id();
    s.adapter.input=s.id();
    s.adapter.address={root:s.owner,step:1};
    const offset=s.effects.length;
    const cancel=(msg:string,extra:Record<string,string|number>={})=>s.send("withdraw",{type:"control_request",id:s.id(),name:"cancel_async_message",payload:{message_uuid:msg,...extra}});
    expect(s.send("now",user(target,"A","now")).disposition).toBe("unavailable");
    expect(cancel(target,{task_id:123}).disposition).toBe("invalid");
    expect(cancel(target,{task_id:"another"}).disposition).toBe("scope_mismatch");
    expect(cancel(s.id()).disposition).toBe("internal_only");
    const reply=cancel(target);
    expect(reply.output).toHaveLength(1);
    expect(reply.output[0]).toMatchObject({response:{subtype:"error"}});
    expect(cancel(target).disposition).toBe("internal_only");
    expect(s.effects.length).toBe(offset);
    s.hook("next invocation",{hookEventName:"PreInvocation"});
    expect(s.effects.map(x=>x.value).some(x=>x.channel==="hook"&&"reply" in x&&typeof x.reply==="object"&&x.reply!==null&&"injectSteps" in x.reply)).toBe(false);
  } finally {s.adapter.input=undefined;await s.client.close();rmSync(root,{recursive:true});}
});
test("withdrawal during host review closes one callback without dispatch or a second reply",async()=>{
  const events:Observation[]=[];
  const hooks=new DirectHooks(e=>{events.push(e);},()=>"review");
  hooks.cwd="/synthetic";
  hooks.configure({instructions:"",reviews:[],prompts:["prompt"],omitted:[]});
  const review=hooks.reviewPrompt("fixture");
  await Promise.resolve();
  expect(events[0]?.kind).toBe("promptReview");
  hooks.withdrawReview();
  expect(await review).toBe(false);
  expect(hooks.answer({kind:"hostReply",id:"review",result:{}})).toBe("expired");
  expect(events.map(x=>x.kind)).toEqual(["promptReview","withdrawn"]);
  hooks.close();
});
