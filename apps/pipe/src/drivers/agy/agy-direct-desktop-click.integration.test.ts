import { expect,test } from "bun:test";
import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { setup,launch } from "./_desktop-scenes.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

test("one scoped, unchanged Desktop allowance goes to one live hook only",()=>{
  for (const match of [true,false]){
    const answers:unknown[]=[];
    const hooks=new DirectHooks(()=>{},()=>"gate");
    const input={ServerName:"fixture",ToolName:"list",Arguments:{}};
    const h=hookRunOf({payload:{conversationId:"root",hookEventName:"PreToolUse",toolCall:{id:"specific",name:"call_mcp_tool",args:input}},gone:new Promise<void>(()=>{}),answer:r=>{answers.push(r);}});
    if(!h)throw new Error("no hook");
    hooks.take(h);
    const decode=(target:string)=>desktopCommand(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:"gate",response:{behavior:"allow",toolUseID:target,updatedInput:match?input:{...input,ServerName:"elsewhere"}}}}));
    const wrong=decode("other");
    const right=decode("specific");
    if(wrong.kind!=="decision"||right.kind!=="decision")throw new Error("missing decision");
    expect(hooks.answer(wrong)).toBe("expired");
    expect(answers).toHaveLength(0);
    expect(hooks.answer(right)).toBe("answered");
    expect(hooks.answer(right)).toBe("expired");
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({decision:match?"auto_approve":"deny"});
    hooks.close();
  }
});
test("next always reaches the native input and waiting notices cannot authorize a future hook",async()=>{
  const root=mkdtempSync(join(tmpdir(),"one-next-"));
  const s=setup(root);
  try{
    launch(s);
    s.adapter.input="active";
    s.adapter.address={root:s.owner,step:1};
    const count=s.effects.length;
    expect(s.send("next",user(s.id(),"Maple","next")).disposition).toBe("isolated");
    expect(s.effects[count]?.value).toMatchObject({channel:"stdin"});
    expect(s.send("later",user(s.id(),"Willow","later")).disposition).toBe("unsupported");
    for (const id of [s.id(),s.id()])s.send("waiting",{type:"control_request",id,name:"set_message_waiting",payload:{waiting:true}});
    expect(s.send("tail",user(s.id(),"B","next")).disposition).toBe("isolated");
    expect(s.send("head",user(s.id(),"A","now")).disposition).toBe("unavailable");
    expect(s.effects).toHaveLength(count+2);
    s.adapter.input=undefined;
  }finally{await s.client.close();rmSync(root,{recursive:true});}
});
