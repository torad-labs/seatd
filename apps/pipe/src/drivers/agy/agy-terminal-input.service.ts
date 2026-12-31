import { createHash, type Hash } from "node:crypto";
import type {Command, Dispatch, Observe, PromptReview} from "../../stream/operation.types.ts";

type Control=Extract<Command,{kind:"withdraw"|"queueUpdate"}>;
type Input=Extract<Command,{kind:"defer"|"steer"|"submit"}>;
const digest=(text:string):string=>createHash("sha256").update(text).digest("hex");

const rule=/^─+$/u;
// Parse the live editor from its lower border, never from tool output or history.
// Unknown key maps, overlays, hidden/truncated rows and non-blank drafts fail closed.
function editor(frame:string,expected:readonly string[]=[]){
  const lines=frame.trimEnd().split("\n");
  const footer=lines.pop()?.trimStart()??"";
  // Background task badges can follow the model or precede the editor hint.
  const status=footer.replace(/^.*?task\(s\).*?(?=\? for shortcuts)/u,"")
    .replace(/\s*·\s*\d+ task\(s\)(?:\s*·\s*\/tasks)?$/u,"");
  const match=/^(esc to cancel|Press up to edit queued messages|\? for shortcuts)\s+([^·]+)·\s*(low|medium|high|xhigh|minimal|max)\s*$/u.exec(status);
  if(!match || !rule.test(lines.pop()??""))return;
  if(footer.includes("task(s)") && lines.at(-1)?.trim()!==">"){
    const count=lines.length;
    while(/^\s*● \[\d+:\d+:\d+\] /u.test(lines.at(-1)??""))lines.pop();
    if(lines.length===count||!rule.test(lines.pop()??""))return;
  }
  const prompt=lines.pop();
  if(!prompt || (prompt!==">"&&!prompt.startsWith("> ")) || !rule.test(lines.pop()??""))return;
  const bodies:string[]=[];

  if(match[1]==="Press up to edit queued messages"){
    // The row preceding the queue is live activity, not a second fixed
    // border. Only the editor itself has fixed top and bottom rules.
    while(lines.at(-1)==="")lines.pop();
    // A native activity line may follow the last row.
    if(!lines.at(-1)?.startsWith("▸ ")&&lines.at(-2)?.startsWith("▸ ")){
      lines.pop();
    }
    while(lines.at(-1)?.startsWith("▸ ")){
      let body=lines.pop()!.slice(2);
      // Optional decoration on the last row is presentation only. Accept
      // the entire body first (including literal parenthesized text).
      if(!bodies.length&&digest(body)!==expected.at(-1)){
        const plain=body.replace(/ \([^()]*\)$/u,"");
        if(digest(plain)===expected.at(-1))body=plain;
      }
      bodies.unshift(body);
    }
    if(!bodies.length||!lines.length)return;
  }
  // Prefix digests bind whole native records to the physically displayed
  // rows. Never turn newline characters in a transcript into message IDs.
  const h=createHash("sha256");
  const prefixes=bodies.map((body,i)=>{
    if(i)h.update("\n");
    return h.update(body).copy().digest("hex");
  });
  return {rows:bodies.map(digest),prefixes,draft:prompt.slice(2),idle:match[1]==="? for shortcuts",model:match[2]!.trim(),effort:match[3]};
}
type View=NonNullable<ReturnType<typeof editor>>;
interface PrefixEvidence {
  hash: Hash;
  witnessed: ReadonlyMap<string, string>;
}
// PromptModel.Update, installed 1.6.5 at byte 262935010, ignores nonempty
// submits within 300 ms of a previous submit. This is keyboard flow control.
// It never determines membership, steerability, cancellation or pickup.
const ENTER_GUARD_MS=301;
type Action={id:string;target:string;kind:"promote"|"recall"|"clear";count:number;issued:boolean;departed?:boolean;received?:boolean};
type Write={id:string;fingerprint:string;stage:"review"|"draft"|"enter";immediate:boolean;type?:()=>void;release:()=>void;done:Promise<void>;wake?:ReturnType<typeof setTimeout>};
function safePaste(text:string):boolean{
  return !!text && !text.startsWith("/") && text===text.trim() && !/[\x00-\x09\x0b-\x1f\x7f]/u.test(text);
}
function acceptable(text:string):boolean{
  return !!text && !text.startsWith("/") && text===text.trim() && !/[\x00-\x1f\x7f]/u.test(text);
}
/** Only ephemeral receipts. The native terminal owns all pending content.
 * No retained prompt, timer-based batch, reconstructed draft or retry. */
class TerminalDelivery {
  private directed: boolean;
  private readonly refs=new Map<string,string>();
  private readonly witnessed=new Map<string,string>();
  private action?:Action;
  private write:Write|undefined;
  private screenChange?:PromiseWithResolvers<void>;
  keyboardChanged():void{
    this.screenChange?.resolve();this.screenChange=undefined;
  }
  // One display delta for diagnostics only. Counts never authorize input.
  private visibleCount=0;
  private lastEnter=-Infinity;
  private before?:Promise<void>;
  private unblock?:()=>void;
  constructor(private readonly observe:Observe, private readonly put:(keys:string)=>void,
              private readonly frame:()=>string, private readonly matches:(view:View)=>boolean, private readonly clock:()=>number=()=>performance.now()){
    this.directed = false;
  }
  private view(){
    const v=editor(this.frame(),Array.from(this.refs.values()));
    return v&&this.matches(v)?v:undefined;
  }
  private same(v:View,ids=Array.from(this.refs.keys())):boolean{
    return ids.length===v.rows.length && ids.every((id,i)=>this.refs.get(id)===v.rows[i]);
  }
  private distinctTail(v: View, ids: string[]): boolean {
    if (v.rows.length === 0 || v.rows.length === ids.length) {
      return true;
    }
    const [head] = v.rows;
    return !ids.slice(0, ids.length - v.rows.length).some((id) => this.refs.get(id) === head);
  }
  private release(w:Write):void{
    if(this.write===w){this.write=undefined;}
    clearTimeout(w.wake);
    w.release();
  }
  writable(command:Command):Promise<void>|undefined{
    if(!["submit","defer","steer","queueUpdate","withdraw"].includes(command.kind))return;
    if(this.write || this.before)return this.write?.done??this.before;
    if((command.kind==="withdraw"||command.kind==="queueUpdate")&&this.refs.has(command.target)&&
       (this.first()!==command.target||command.kind==="withdraw"&&this.refs.size!==1)){
      // A previously visible prefix can disappear before its transcript
      // arrives. Let that receipt resolve the remaining address. A real
      // non-head request in a complete view has no matching single-row gesture.
      const v=this.view();
      if(!v||v.draft||!this.same(v))return this.waitForChange();
    }
    // A disappeared prompt or redraw is not a provider decision. Keep the
    // caller's original command in the binding, not a second copy of its data.
    if(command.kind==="defer"||command.kind==="steer"||command.kind==="submit"){
      const v=this.view();
      if(this.refs.size&&(this.directed||command.origin))return this.waitForChange();
      if (!v || v.draft || (command.origin !== undefined && !this.same(v))) {
        return this.waitForChange();
      }
    }
    return;
  }
  // A picker can expire before the initial review has returned to await the editor.
  holdForChange(): void {
    this.screenChange ??= Promise.withResolvers<void>();
  }
  hasChangeWaiter(): boolean {
    return this.screenChange !== undefined;
  }
  waitForChange():Promise<void>{
    return (this.screenChange??=Promise.withResolvers<void>()).promise;
  }
  first():string|undefined{return this.refs.keys().next().value;}
  has(id?:string):boolean{return id===undefined?this.refs.size>0:this.refs.has(id);}
  busy():boolean{return !!(this.write||this.action);}
  ownerFinished():void{
    // An owner result is authoritative even with incomplete input evidence.
    // Report unresolved addresses separately. Never synthesize an answer.
    this.keyboardChanged();
    // A terminal reply does not invalidate remaining native pending rows.
    // Do not lose an unissued control behind a transient overlay.
    if(this.action?.issued)this.resolve("uncertain");
    for(const id of this.refs.keys())this.observe({kind:"unresolvedInput",id});
  }
  fail():Pick<Write,"done">|undefined{
    this.keyboardChanged();
    const w=this.write;
    if(w?.stage==="review"&&!w.type){this.write=undefined;}
    else if(w){this.release(w);if(!this.refs.has(w.id)){this.observe({kind:"lost",id:w.id});}}
    if(this.action)this.resolve("uncertain");
    for(const id of this.refs.keys())this.observe({kind:"lost",id});
    this.refs.clear();this.witnessed.clear();
    return w;
  }
  // Root sends are serialized only through the native input handoff.
  rootSent():void{this.lastEnter=this.clock();}
  submit(command:Input,review?:Promise<PromptReview>):Dispatch{
    const text=command.parts.join("");
    if(!(command.origin?safePaste(text):acceptable(text))|| (command.kind==="defer"&&command.priority!=="next"))return "scope_mismatch";
    if(this.refs.has(command.id))return "transferring";
    // Only the binding calls this after writable resolves. No second writer or deferred payload.
    if(this.write||this.before)throw new Error("concurrent terminal writer bypassed binding");
    this.directed=!!command.origin;
    const signal=Promise.withResolvers<void>();
    const w:Write=this.write={id:command.id,fingerprint:digest(text),stage:"review",done:signal.promise,release:signal.resolve,immediate:command.kind==="steer"};
    const type=(verdict:PromptReview|"io_error"):void=>{
      if(verdict!=="approved"){this.release(w);this.observe({kind:"unavailable",id:w.id,isInput:true,reason:verdict});return;}
      if(w!==this.write){w.release();this.observe({kind:"unavailable",id:w.id,isInput:true,reason:"io_error"});return;}
      w.type=()=>{
        if(command.origin){
          // Desktop's peer envelope is multiline. The editor folds such
          // drafts. Use a single bracketed paste and correlate the next
          // physical input with its entire original digest, never a preview.
          const gap=this.lastEnter+ENTER_GUARD_MS-this.clock();
          if(gap>0){
            if(!w.wake)w.wake=setTimeout(()=>{w.wake=undefined;if(this.write===w)this.redraw()},Math.ceil(gap));
            return;
          }
          w.type=undefined;w.stage="enter";
          this.refs.set(w.id,w.fingerprint);
          this.lastEnter=this.clock();
          this.put("\x1b[200~"+text+"\x1b[201~\r");
          return;
        }
        w.type=undefined;w.stage="draft";
        this.put("\x1b[200~"+text+"\x1b[201~");
      };
      this.redraw();
    };
    if(review===undefined){type("approved");}else{void review.then(type,()=>type("io_error"));}
    return "transferring";
  }
  private enter(w:Write,immediate=false):void{
    w.stage="enter";
    this.refs.set(w.id,w.fingerprint);
    this.lastEnter=this.clock();
    this.put(immediate?"\x1bm":"\r");
  }
  redraw():void{
    this.keyboardChanged();
    const v=this.view();
    if(!v)return;
    const w=this.write;
    const ids=Array.from(this.refs.keys());
    const visible=ids.slice(ids.length-v.rows.length);
    if(!v.draft&&this.action?.kind!=="clear"&&this.action?.kind!=="recall"&&
       this.visibleCount!==v.rows.length && v.rows.length<=ids.length && this.same(v,visible) && this.distinctTail(v, ids)){
      this.observe({kind:"pendingRows",id:visible[0]??this.action?.id??ids[0]??"terminal",
        previous:this.visibleCount,members:visible});
      this.visibleCount=v.rows.length;
      if(!v.rows.length&&this.action?.issued&&this.action.kind==="promote"){
        this.action.departed=true;
        this.confirmPromotion();
      }
    }
    // A fresh append uses the physical editor. Only directed envelopes
    // and targeted gestures require an exact view of the whole queue.
    const complete = this.same(v, ids);
    const available = !v.draft && (!this.directed || complete);
    if (w?.type && available) {
      w.type();
      return;
    }
    if (w?.stage === "draft" && v.draft && digest(v.draft) === w.fingerprint) {
      const gap=this.lastEnter+ENTER_GUARD_MS-this.clock();
      if(gap>0){
        if(!w.wake)w.wake=setTimeout(()=>{w.wake=undefined;if(this.write===w)this.redraw()},Math.ceil(gap));
      }else this.enter(w,w.immediate&&!v.idle);
      return;
    }
    if (!v.draft && complete) {
      for (const [i, id] of ids.entries()) {
        const prefix = v.prefixes[i];
        if (prefix !== undefined) {
          this.witnessed.set(id, prefix);
        }
      }
    }
    if (w?.stage === "enter" && available) {
      this.release(w);
      if (complete) {
        this.observe({kind:"pendingInput",id:w.id,count:v.rows.length});
      }
    }
    const action=this.action;
    if(!action)return;
    if(!action.issued){
      if(v.draft||!this.same(v)||v.rows.length!==action.count)return;
      action.issued=true;
      this.put(action.kind==="promote"?"\x1bm":"\x1b[A");
      this.observe({kind:"terminalGesture",id:action.id,target:action.target,count:action.count,action:action.kind==="promote"?"promote":"recall"});
      return;
    }
    if(action.kind==="recall" && !v.rows.length && v.draft && digest(v.draft)===this.refs.get(action.target)){
      action.kind="clear";this.put("\x15");
    }else if(action.kind==="clear"&&!v.rows.length&&!v.draft&&!this.write){
      this.observe({kind:"pendingRows",id:action.id,previous:this.visibleCount,members:[]});
      this.visibleCount=0;this.refs.delete(action.target);this.witnessed.delete(action.target);this.resolve("recalled");
    }
  }
  private confirmPromotion():void{
    const a=this.action;
    if(!a?.departed||!a.received)return;
    this.observe({kind:"nativePromotion",id:a.id,target:a.target,count:a.count});
    this.resolve("applied");
  }
  private resolve(status:"applied"|"uncertain"|"recalled"|"too_late"):void{
    const a=this.action;if(!a)return;
    this.action=undefined;this.keyboardChanged();this.unblock?.();this.before=undefined;this.unblock=undefined;
    if(status==="uncertain")this.observe({kind:"unavailable",id:a.id,reason:"uncertain"});
    else if(a.kind!=="promote")this.observe({kind:"withdrawal",id:a.id,target:a.target,disposition:status==="recalled"?"native_recalled":"already_read"});
    else this.observe({kind:"ack",id:a.id,facts:{outcome:status,source:"native_terminal"}});
  }
  control(command:Control):Dispatch{
    const {id,target}=command;
    const promote=command.kind==="queueUpdate";
    const ids=Array.from(this.refs.keys());
    if(!promote && command.task!==undefined)return "scope_mismatch";
    if(promote&&(command.priority!=="now"||command.before!==undefined))return "no_transport";
    if(!this.refs.has(target))return "unavailable";
    // Installed LV → r1 receives (pressed UUID, group) but sends the
    // first eligible UUID even for a button on the last row. Do not turn
    // an unrelated single UUID, especially Cancel, into a group operation.
    if(this.directed||ids[0]!==target||(!promote&&ids.length!==1))return "scope_mismatch";
    if(this.action)return this.action.id===id?"requested":"uncertain";
    const lock=Promise.withResolvers<void>();
    this.before=lock.promise;this.unblock=lock.resolve;
    this.action={id,target,count:ids.length,issued:false,kind:promote?"promote":"recall"};
    this.redraw();
    return "requested";
  }
  // Only this synchronous transcript read can use the original prefixes.
  prefixes(): PrefixEvidence {
    return { hash: createHash("sha256"), witnessed: new Map(this.witnessed) };
  }
  // One AGY user step is one receipt, even when it covers multiple IDs.
  // Correlate only a witnessed ordered prefix, never a text search or split.
  pickup(text: string, step: number, proof?: PrefixEvidence): boolean {
    const ids=Array.from(this.refs.keys());
    const actual = proof?.hash.update(text).copy().digest("hex") ?? digest(text);
    const witnessed = proof?.witnessed ?? this.witnessed;
    const a=this.action;
    // A lone prompt may reach the log before its first redraw.
    const count = ids.findIndex((id) =>
      witnessed.get(id) === actual || (ids.length === 1 && this.refs.get(id) === digest(text)),
    ) + 1;
    if (count === 0) {
      return false;
    }
    proof?.hash.update("\n");
    this.witnessed.clear();
    const group=ids.slice(0,count);
    this.observe({kind:"inputReceipt",id:group[0]!,step,members:group});
    for(const [ordinal,id] of group.entries()){
      this.refs.delete(id);
      if(this.write?.id===id)this.release(this.write);
      this.observe({kind:"pickup",id,step,ordinal,count});
    }
    this.keyboardChanged();
    if(a&&group.includes(a.target)){
      // The only definitive late case: an addressed USER_INPUT overtook a
      // control while no gesture had yet been written. Otherwise ambiguity stays explicit.
      if(a.issued&&a.kind==="promote"&&count===a.count){
        // Independent native USER_INPUT, never a keyboard decoration. There
        // is no provider-issued gesture ID, so retain this attribution limit.
        a.received=true;this.confirmPromotion();
      }else this.resolve(!a.issued?"too_late":"uncertain");
    }
    return true;
  }
}
export {editor,TerminalDelivery,acceptable,safePaste};
