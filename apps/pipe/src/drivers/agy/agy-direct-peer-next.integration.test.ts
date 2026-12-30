import { expect, test } from "bun:test";
import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { user } from "../../translators/_desktop-cases.ts";
import { launch,setup } from "./_desktop-scenes.adapter.ts";

// Real Desktop burst: 8 plain peers, 7 marked next. The sender's MCP
// success is insufficient. Require a native input for every directed body.
test("fifteen directed messages preserve every idle and busy input outside a person's held transfer",async()=>{
  const root=mkdtempSync(join(tmpdir(),"peer-next-"));
  const s=setup(root);
  try {
    launch(s);
    const origin={kind:"peer",from:"local_"+s.id()};
    const n=s.effects.length;
    s.adapter.input=s.id();
    s.adapter.address={root:s.owner,step:1};
    for(const id of [s.id(),s.id()]){
      s.send("waiting",{type:"control_request",id,name:"set_message_waiting",payload:{waiting:true}});
    }
    const tail=s.id();
    expect(s.send("tail",user(tail,"human B","next")).disposition).toBe("isolated");
    expect(s.effects[n]?.value.channel).toBe("stdin");
    const ids=new Set<string>();
    for(let i=0;i<15;i++){
      const id=s.id();
      const content="directed "+i;
      const frame={...user(id,content,i%2===1?"next":undefined),content,origin};
      const r=s.send("peer",frame);
      expect(r.received).toMatchObject({kind:i%2===1?"defer":"submit",id,origin:"peer",parts:[content]});
      expect(r.disposition).toBe("isolated");
      const value=s.effects[n+1+i]?.value;
      if(value?.channel!=="stdin"||typeof value.line!=="string")throw new Error("no native record");
      expect(JSON.parse(value.line)).toEqual({event:"user",message:{role:"user",content:[{type:"text",text:content}]}});
      ids.add(id);
    }
    expect(ids.size).toBe(15);
    expect(s.send("head",user(s.id(),"human A","now")).disposition).toBe("unavailable");
    expect(s.send("missing",{...user(s.id(),"wrong","next"),origin:{kind:"peer"}}).disposition).toBe("invalid");
    expect(s.send("foreign",{...user(s.id(),"foreign","next"),origin,session:s.id()}).disposition).toBe("invalid");
    expect(s.send("later",{...user(s.id(),"late","later"),origin}).received?.kind).toBe("unmapped");
    expect(s.send("urgent",{...user(s.id(),"urgent","now"),origin}).received?.kind).toBe("unmapped");
    expect(s.effects).toHaveLength(n+16);
  } finally {s.adapter.input=undefined;await s.client.close();rmSync(root,{recursive:true});}
});

import {bindOperations} from "../../stream/operation-binding.service.ts";
import {desktopOperations} from "../../translators/desktop-operations.service.ts";
import {encodeDesktop} from "../../translators/desktop-wire.policy.ts";
import {session} from "../../translators/_desktop-samples.ts";

test("two peers during a pending host review wait for their own writes while the callback can still arrive",async()=>{
  const root=mkdtempSync(join(tmpdir(),"peer-review-"));
  const c=setup(root);
  launch(c);
  const gates=Array.from({length:3},()=>Promise.withResolvers<void>());
  const frame=(i:number)=>encodeDesktop({...user(c.id(),"note "+i,i===2?"next":undefined),origin:{kind:"peer",from:"local_"+session}});
  let n=0;
  const lines:string[]=[];
  const binding=bindOperations({
    translator:desktopOperations({sessionId:session,uuid:()=>c.id()},l=>lines.push(l)),
    adapter:{
      bind(){},
      writable:cmd=>c.adapter.writable(cmd),
      dispatch(cmd){
        if(cmd.kind==="hostReply"){gates[0]!.resolve();return "answered";}
        // Hold only the writer boundary, never return a simulated AGY receipt.
        const index=n++;
        const phase=c.adapter.dispatch(cmd);
        c.adapter["sending"]=gates[index]!.promise.then(()=>{c.adapter["sending"]=undefined;});
        return phase;
      },
      ended:Promise.resolve(),
      close(){},
    }
  },root);
  try{
    const base=c.effects.length;
    expect(binding.read(frame(0))).toBe("isolated");
    const second=binding.read(frame(1));
    const third=binding.read(frame(2));
    expect(n).toBe(1);
    expect(binding.read(encodeDesktop({type:"control_response",id:c.id(),result:{}}))).toBe("answered");
    expect(await second).toBe("isolated");
    expect(n).toBe(2);
    gates[1]!.resolve();
    expect(await third).toBe("isolated");
    expect(n).toBe(3);
    gates[2]!.resolve();
    expect(c.effects.slice(base).map(({value})=>value.channel==="stdin" && typeof value.line==="string" && JSON.parse(value.line).message.content[0].text)).toEqual(["note 0","note 1","note 2"]);
    expect(lines).toHaveLength(3);
  }finally{for(const gate of gates)gate.resolve();await binding.close();await c.client.close();rmSync(root,{recursive:true});}
});
