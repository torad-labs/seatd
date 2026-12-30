import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Database} from "bun:sqlite";
import {bindOperations} from "../../stream/operation-binding.service.ts";
import type {Command,Observation,Observe} from "../../stream/operation.types.ts";
import {desktopOperations} from "../../translators/desktop-operations.service.ts";
import {encodeDesktop} from "../../translators/desktop-wire.policy.ts";
import {expect,test} from "bun:test";
import {DirectWriter} from "./agy-direct-io.adapter.ts";
import {directLines} from "../../stream/direct-lines.service.ts";
import {parseJsonRecordLine} from "../../acp/acp-json.policy.ts";

function peer(script:string){
 return Bun.spawn({cmd:[process.execPath,"-e",script],stdin:"pipe",stdout:"pipe",stderr:"inherit",env:{}});
}
const large=JSON.stringify({row:"🧪é".repeat(120000)})+"\n";
test("duplex backpressure, one delimiter and no replay on large UTF-8 records",async()=>{
 const proc=peer('await Bun.write(Bun.stdout,"z".repeat(700000));await Bun.write(Bun.stdout,await Bun.stdin.bytes());');
 const writer=new DirectWriter(proc);
 const input=writer.write(large);
 const output=new Response(proc.stdout).text();
 expect(await input).toBe("flushed");
 const second=JSON.stringify({second:"abc世界".repeat(70000)})+"\n";
 expect(await writer.write(second)).toBe("flushed");
 await proc.stdin.end();
 expect(await output).toBe("z".repeat(700000)+large+second);
 expect(await proc.exited).toBe(0);
});
test("broken before input, refused prefix, broken mid-frame and closed after a full record",async()=>{
 const before=peer('process.exit(0)');
 await before.exited;
 expect(await new DirectWriter(before).write(large)).toBe("unwritten");
 // Bun.stdin.stream() can drain the entire pipe ahead of the first JS
 // callback. Read one byte directly and close the descriptor instead.
 const during=peer('import {readSync,closeSync} from "node:fs"; const n=readSync(0,Buffer.alloc(1)); closeSync(0); process.stdout.write(String(n));');
 const sent=new DirectWriter(during);
 const result=await sent.write(large.replace("🧪","🧪".repeat(600000)));
 const length=Number(await new Response(during.stdout).text());
 expect(length).toBe(1);
 expect(length).toBeLessThan(large.length);
 expect(result).toBe("partial");
 expect(await sent.write(large)).toBe("unwritten");
 const after=peer('for await(const bytes of Bun.stdin.stream()){if(bytes.includes(10))break;}');
 expect(await new DirectWriter(after).write('{"record":true}\n')).toBe("flushed");
 await after.exited;
 expect(await new Response(after.stdout).text()).toBe("");
});
test("incomplete, malformed, invalid UTF-8 and split records stay separate",async()=>{
 const faults:string[]=[];
 const frames:unknown[]=[];
 async function* parts(){
    const encoded=new TextEncoder().encode('{"a":"🧪"}\n{malformed}\n');
    for(const byte of encoded)yield new Uint8Array([byte]);
    yield Uint8Array.of(0xff,10);
    yield new TextEncoder().encode('{"b":true}\n{"c":true}');
 }
 for await(const line of directLines(parts(),reason=>{faults.push(reason);})){
    frames.push(parseJsonRecordLine(line));
 }
 expect(frames).toEqual([{a:"🧪"},undefined,{b:true}]);
 expect(faults).toEqual(["encoding","truncated"]);
});

test("one complete command per handoff, independent events and controls during writer backpressure", async () => {
  const root=mkdtempSync(join(tmpdir(),"pair-io-"));
  // Ordinary byte sink. It cannot read the input until the test drains its stdout.
  const proc=peer('await Bun.write(Bun.stdout,"!".repeat(2**21));await Bun.write(Bun.stdout,await Bun.stdin.bytes());');
  const writer=new DirectWriter(proc);
  let observe!: Observe;
  let pending: Promise<void> | undefined;
  const calls: Command[]=[];
  const events: Observation[]=[];
  const lines: string[]=[];
  const session=crypto.randomUUID();
  const translator=desktopOperations({sessionId:session, uuid:()=>crypto.randomUUID()}, line=>{lines.push(line);});
  const pair=bindOperations({
    translator:{read:line=>translator.read(line),tell(event){events.push(event);translator.tell(event);}},
    adapter:{
      bind(fn){observe=fn;},
      writable(command){return command.kind==="submit"?pending:undefined;},
      dispatch(command){
        calls.push(command);
        if(command.kind!=="submit")return "expired";
        pending=writer.write(JSON.stringify(command)+"\n").then(status=>{
          observe({kind:"transport",id:command.id,status});
        });
        return "transferring";
      },
      ended:proc.exited.then(()=>{}),
      close(){void proc.stdin.end();}
    }
  },root);
  try{
    const id=crypto.randomUUID();
    const content="🧪line\n".repeat(200000);
    expect(await pair.read(encodeDesktop({type:"user",session,id,content}))).toBe("transferring");
    expect(calls).toEqual([{kind:"submit",id,parts:[content]}]);
    const question=crypto.randomUUID();
    // Supplied translator stimulus, no native answer or native receipt is generated.
    observe({kind:"ask",id:question,call:"test-only",name:"example",input:{}});
    expect(JSON.parse(lines[0]!).request_id).toBe(question);
    const decision={kind:"decision",id:question,call:"test-only",verdict:"deny"} as const;
    expect(await pair.send(decision)).toBe("expired");
    expect(lines).toHaveLength(1);
    const stop={kind:"interrupt",id:crypto.randomUUID(),target:id} as const;
    expect(await pair.send(stop)).toBe("expired");
    expect(calls.slice(1)).toEqual([decision,stop]);
    expect(events.map(e=>e.kind)).toEqual(["ask","unavailable"]);
    const output=new Response(proc.stdout).text();
    await pending;
    expect(events.at(-1)).toEqual({kind:"transport",id,status:"flushed"});
    await pair.close();
    expect(await output).toBe("!".repeat(2**21)+JSON.stringify(calls[0])+"\n");
    expect(await pair.send(decision)).toBe("unavailable");
    const journal=new Database(pair.path,{readonly:true});
    try {
      expect(journal.query("select operation from exchange order by seq").values().flat()).toEqual(
        ["submit","submit","ask","decision","decision","interrupt","interrupt","unavailable","transport"]);
    } finally { journal.close(); }
  }finally{
    if(proc.exitCode===null && proc.signalCode===null){proc.kill();await proc.exited;}
    rmSync(root,{recursive:true,force:true});
  }
});
