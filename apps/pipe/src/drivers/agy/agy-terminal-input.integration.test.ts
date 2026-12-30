import {expect,test} from "bun:test";
import {editor,TerminalDelivery} from "./agy-terminal-input.service.ts";
import type {Observation} from "../../stream/operation.types.ts";
import {desktopCommand} from "../../translators/desktop-operations.policy.ts";
import {encodeDesktop} from "../../translators/desktop-wire.policy.ts";
import {clickTrace} from "../../translators/_desktop-steering.ts";

function panel(texts:string[],draft="",tip=true){
  const sep="─".repeat(112);
  return ["live task status",...texts.map((t,i)=>"▸ "+t+(tip&&i===texts.length-1?" (alt+m to send immediately)":"")),
    ...(!tip?["sending"]:[]),sep,draft?"> "+draft:">",sep,(texts.length?"  Press up to edit queued messages":"esc to cancel")+"   Gemini Helium · low"].join("\n");
}
function driver(){
  const events:Observation[]=[],writes:string[]=[];
  let frame=panel([]),tick=0;
  const io=new TerminalDelivery(x=>events.push(x),s=>writes.push(s),()=>frame,v=>v.model==="Gemini Helium",()=>tick+=400);
  function show(items:string[],draft="",tip=true){frame=panel(items,draft,tip);io.redraw();}
  return {io,writes,events,show,hide(){frame="owner overlay";io.redraw();}};
}
for(const equal of [true,false])test("native keyboard promotion, C after drain and stale press, equal="+equal,()=>{
  const {io,writes,events,show}=driver();
  const {sent,selected}=clickTrace({mode:"deferred",capability:true,equal,accepted:false,removable:false,late:false});
  const parts:string[]=[];
  for(const f of sent){
    const op=desktopCommand(encodeDesktop(f));
    if(op.kind==="defer"){
      expect(io.submit(op)).toBe("transferring");
      show(parts,op.parts[0]);parts.push(op.parts[0]!);
      
      expect(writes.at(-1)).toBe("\r");
      show(parts);
    }else if(op.kind==="queueUpdate"){
      expect(io.control({...op,target:selected[1]!})).toBe("scope_mismatch");
      expect(writes).not.toContain("\x1bm");
      expect(io.control(op)).toBe("requested");
      expect(events.some(x=>x.kind==="pickup")).toBe(false);
      show(parts,"",false);
      expect(events.filter(x=>x.kind==="nativePromotion")).toHaveLength(0);
      expect(io.control(op)).toBe("requested");
      expect(io.pickup("changed",2)).toBe(false);
      expect(io.pickup(parts.join("\n")+"\nC",2)).toBe(false);
      expect(io.pickup(parts.join("\n"),2)).toBe(true);
      expect(io.pickup(parts.join("\n"),2)).toBe(false);
      show([]);
      expect(io.control(op)).toBe("unavailable");
      expect(events.filter(x=>x.kind==="pickup").map(x=>x.id)).toEqual(selected);
      expect(events.filter(x=>x.kind==="inputReceipt")).toEqual([{kind:"inputReceipt",id:selected[0],step:2,members:selected}]);
      expect(events.filter(x=>x.kind==="ack"&&x.facts.outcome==="applied")).toHaveLength(1);
      expect(writes.filter(x=>x==="\x1bm")).toHaveLength(1);
    }else throw new Error("Unexpected click");
  }
  show([]);
  expect(io.submit({kind:"defer",id:"C",priority:"next",isInput:true,parts:["C"]})).toBe("transferring");
  show([],"C");show(["C"]);
  expect(io.control({kind:"queueUpdate",id:"stale",target:selected[0]!,priority:"now"})).toBe("unavailable");
  expect(io.pickup("C",4)).toBe(true);
  expect(events.filter(x=>x.kind==="pickup").map(x=>x.id)).toEqual([...selected,"C"]);
  expect(writes.filter(x=>x==="\x1bm")).toHaveLength(1);
  io.fail();
});
test("standalone native recall requires exact restored draft then empty editor",()=>{
  const {io,events,writes,show}=driver();
  io.submit({kind:"defer",id:"alpha",priority:"next",isInput:true,parts:["hey"]});
  show([],"hey");show(["hey"]);
  const withdraw={kind:"withdraw",id:"op",target:"alpha"} as const;
  expect(io.control({...withdraw,task:"other"})).toBe("scope_mismatch");
  expect(io.control({...withdraw,target:"other"})).toBe("unavailable");
  expect(io.control(withdraw)).toBe("requested");
  expect(writes.at(-1)).toBe("\x1b[A");
  show([],"foreign");expect(writes).not.toContain("\x15");
  show([],"hey");expect(writes.at(-1)).toBe("\x15");
  expect(events.some(x=>x.kind==="withdrawal"&&x.disposition==="native_recalled")).toBe(false);
  show([]);
  expect(events.filter(x=>x.kind==="withdrawal"&&x.disposition==="native_recalled")).toHaveLength(1);
  expect(io.pickup("hey",2)).toBe(false);
  io.fail();
});
test("missing terminal proof and late pickup cannot become successful withdrawal",()=>{
  const {io,events,show,writes}=driver();
  expect(editor(panel(["a"])+"\nquestion")).toBeUndefined();
  io.submit({kind:"defer",id:"one",priority:"next",isInput:true,parts:["hey"]});
  show([],"hey");show(["hey"]);
  show(["different"]);
  expect(io.control({kind:"withdraw",id:"withdraw",target:"one"})).toBe("requested");
  expect(writes).not.toContain("\x1bm");
  expect(writes).not.toContain("\x1b[A");
  io.pickup("hey",2);
  expect(events.at(-1)).toMatchObject({kind:"withdrawal",disposition:"already_read"});
  expect(writes).not.toContain("\x15");
  io.fail();
});
test("a native prefix pickup leaves only the remaining ID eligible, no inference by line count",()=>{
  const {io,show,events,writes}=driver();
  for(const [id,previous] of [["A",[]],["B",["A"]]] as const){
    io.submit({id,kind:"defer",isInput:true,priority:"next",parts:[id]});
    show([...previous],id);show([...previous,id]);
  }
  expect(io.pickup("B\nA",1)).toBe(false);
  expect(io.pickup("A",2)).toBe(true);
  show(["B"]);
  expect(io.control({kind:"queueUpdate",id:"late",target:"A",priority:"now"})).toBe("unavailable");
  expect(io.control({kind:"queueUpdate",id:"send",target:"B",priority:"now"})).toBe("requested");
  show(["B"],"",false);
  expect(io.pickup("B",4)).toBe(true);
  expect(events.filter(e=>e.kind==="pickup").map(x=>x.id)).toEqual(["A","B"]);
  expect(writes.filter(x=>x==="\x1bm")).toHaveLength(1);
  io.fail();
});
const next=(id:string)=>({kind:"defer",id,priority:"next",parts:[id],isInput:true} as const);
const promote={kind:"queueUpdate",id:"click",priority:"now",target:"A"} as const;
test("busy keyboard, overlay and missing hint retain the original action and never decide for AGY",async()=>{
  const {io,writes,events,hide,show}=driver();
  io.submit(next("A"));
  const held=io.writable(promote);
  expect(held).toBeInstanceOf(Promise);
  show([],"A");show(["A"]);
  await held;
  hide();
  expect(io.control(promote)).toBe("requested");
  show(["foreign"]);
  expect(writes).not.toContain("\x1bm");
  expect(events.map(e=>e.kind)).toEqual(["pendingRows","pendingInput"]);
  show(["A"],"",false);hide();show(["A"]);
  expect(writes.filter(k=>k==="\x1bm")).toHaveLength(1);
  expect(io.writable(next("C"))).toBeInstanceOf(Promise);
  show(["A"],"",false);
  expect(io.writable(next("C"))).toBeInstanceOf(Promise);
  show([]);
  expect(events.some(e=>e.kind==="nativePromotion"||e.kind==="pickup")).toBe(false);
  expect(io.pickup("A",2)).toBe(true);
  expect(io.writable(next("C"))).toBeUndefined();
  io.submit(next("C"));show([],"C");show(["C"]);
  expect(io.pickup("C",5)).toBe(true);
  expect(events.filter(e=>e.kind==="pickup").map(e=>e.id)).toEqual(["A","C"]);
  expect(events.filter(e=>e.kind==="ack")).toEqual([{kind:"ack",id:"click",facts:{outcome:"applied",source:"native_terminal"}}]);
});
for(const issued of [true,false])test("actual owner pickup racing a press, gesture issued="+issued,()=>{
  const {io,writes,events,hide,show}=driver();
  io.submit(next("A"));show([],"A");show(["A"]);
  if(!issued)hide();
  io.control(promote);
  expect(io.pickup("A",3)).toBe(true);
  if(issued)io.fail();
  show(["A"]);show([]);
  expect(writes.filter(k=>k==="\x1bm")).toHaveLength(+issued);
  const replies=events.filter(e=>e.id==="click"&&(e.kind==="unavailable"||e.kind==="ack"));
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject(issued?{kind:"unavailable",id:"click",reason:"uncertain"}:
    {kind:"ack",id:"click",facts:{outcome:"too_late",source:"native_terminal"}});
});
test("native five-row action never synthesizes five transcript records",()=>{
  const {io,writes,events,show}=driver();
  const ids=["A","B","D","E","F"],current:string[]=[];
  for(const id of ids){io.submit(next(id));show(current,id);current.push(id);show(current);}
  expect(io.control({kind:"withdraw",id:"one",target:"A"})).toBe("scope_mismatch");
  io.control(promote);show(ids,"",false);
  expect(io.pickup(ids.join("\n"),4)).toBe(true);
  show([]);expect(events.filter(e=>e.kind==="ack")).toHaveLength(1);
  expect(writes.filter(x=>x==="\r")).toHaveLength(5);
  expect(events.filter(e=>e.kind==="inputReceipt")).toHaveLength(1);
  expect(events.filter(e=>e.kind==="pickup").map(x=>x.id)).toEqual(ids);
});
test("unobserved gesture on completion remains unknown, later input is correlated without replay",()=>{
  const {io,events,show,writes}=driver();
  io.submit(next("A"));show([],"A");show(["A"]);
  io.control(promote);io.ownerFinished();
  expect(events.slice(-2)).toEqual([{kind:"unavailable",id:"click",reason:"uncertain"},{kind:"unresolvedInput",id:"A"}]);
  expect(io.pickup("A",9)).toBe(true);
  expect(io.pickup("A",9)).toBe(false);
  expect(writes.filter(k=>k==="\x1bm")).toHaveLength(1);
  expect(events.some(e=>e.kind==="ack")).toBe(false);
});
test("unchanged rows with or without a decoration never signal promotion, removal is not pickup",()=>{
  const {io,events,show,writes,hide}=driver();
  io.submit(next("A"));show([],"A");show(["A"]);
  io.submit(next("B"));show(["A"],"B");show(["A","B"]);
  show(["A","B"],"",false);
  expect(io.control(promote)).toBe("requested");
  expect(writes.at(-1)).toBe("\x1bm");
  show(["A","B"]);hide();show(["A","B"],"",false);
  show([],"draft");show(["B"]);show([]);
  expect(events.filter(e=>e.kind==="pendingRows").map(e=>e.members)).toEqual([["A"],["A","B"],["B"],[]]);
  expect(events.filter(e=>["nativePromotion","pickup","ack"].includes(e.kind))).toEqual([]);
  io.fail();
  expect(events.some(e=>e.kind==="ack")).toBe(false);
});
test("a real receipt without a click resolves only that occurrence of repeated content",()=>{
  const {io,events,show,writes}=driver();
  for(const [i,id] of ["one","two"].entries()){
    io.submit({...next(id),parts:["same"]});show(i?["same"]:[],"same");show(i?["same","same"]:["same"]);
  }
  expect(io.pickup("same",2)).toBe(true);
  show(["same"]);
  expect(io.has("one")).toBe(false);expect(io.has("two")).toBe(true);
  expect(io.pickup("same",5)).toBe(true);
  expect(events.filter(e=>e.kind==="pickup").map(e=>e.id)).toEqual(["one","two"]);
  expect(writes.filter(s=>s==="\r")).toHaveLength(2);
  expect(writes).not.toContain("\x1bm");
});
test("later eligible head waits for the consumed prefix, Cancel never widens",async()=>{
  const {io,events,show,writes,hide}=driver();
  io.submit(next("A"));show([],"A");show(["A"]);
  io.submit(next("B"));show(["A"],"B");show(["A","B"]);
  const remaining={...promote,target:"B"};
  expect(io.control({kind:"withdraw",id:"cancel",target:"B"})).toBe("scope_mismatch");
  hide();
  const held=io.writable(remaining);
  show(["B"]);await held;
  const blocked=io.writable(remaining);
  expect(blocked).toBeInstanceOf(Promise);
  expect(io.pickup("A",3)).toBe(true);await blocked;
  expect(io.writable(remaining)).toBeUndefined();
  io.control(remaining);show([]);
  io.pickup("B",5);
  expect(events.filter(e=>e.kind==="pickup").map(x=>x.id)).toEqual(["A","B"]);
  expect(writes.filter(k=>k==="\x1bm")).toHaveLength(1);
  expect(writes).not.toContain("\x1b[A");
});
test("a valid recall allows the same body at a fresh address, not the recalled address",()=>{
  const {io,show,events}=driver();
  io.submit(next("A"));show([],"A");show(["A"]);
  io.control({kind:"withdraw",id:"withdraw",target:"A"});
  show([],"A");show([]);
  io.submit({...next("new"),parts:["A"]});show([],"A");show(["A"]);
  expect(io.control({kind:"withdraw",id:"old",target:"A"})).toBe("unavailable");
  io.pickup("A",8);
  expect(events.filter(e=>e.kind==="pickup").map(e=>e.id)).toEqual(["new"]);
});

test("directed next is one multiline paste, physical receipt releases its address, never part of a click",async()=>{
  const {io,writes,events,show}=driver();
  const text="<peer>\nA\n</peer>";
  const cmd={kind:"defer",origin:"peer",priority:"next",id:"peer",parts:[text],isInput:true} as const;
  expect(io.submit(cmd)).toBe("transferring");
  expect(writes).toEqual(["\x1b[200~"+text+"\x1b[201~\r"]);
  expect(io.control({kind:"queueUpdate",id:"button",target:"peer",priority:"now"})).toBe("scope_mismatch");
  expect(io.pickup("A",1)).toBe(false);
  expect(events.filter(e=>e.kind==="pickup")).toHaveLength(0);
  const next=io.writable({...cmd,id:"next"});
  expect(next).toBeDefined();
  expect(io.pickup(text,2)).toBe(true);
  await next;
  show([]);
  expect(events.filter(e=>e.kind==="pickup").map(e=>e.id)).toEqual(["peer"]);
  expect(io.pickup(text,3)).toBe(false);
  expect(io.submit({...cmd,parts:["bad\x1b"]})).toBe("scope_mismatch");
});
