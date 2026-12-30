import { questionCardOf } from "../../acp/acp-elicitation.policy.ts";
import {
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "../../acp/acp-elicitation-answers.policy.ts";
import {matcherTakes} from "../../acp/acp-hook-settings.policy.ts";
import {systemStepsOf} from "./agy-pipe-context.policy.ts";
import { arrayField,canonicalJsonOf,recordField,stringField } from "../../acp/acp-json.policy.ts";
import {failureMessage} from "../../stream/operation-failure.policy.ts";
import type { AnsweredQuestionSummary } from "../../acp/acp-elicitation.types.ts";
import type { CallbackIssue, Command, Observe, PromptReview, RegisteredReview } from "../../stream/operation.types.ts";
import { permissionEdits, questions, reviewVerdict, rootQuestion } from "./agy-direct-approval.policy.ts";
import { DirectTasks } from "./agy-direct-tasks.service.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { steerAtOpenHook } from "./agy-steer-transfer.service.ts";

/** A root PreInvocation is a short-lived reply address. The caller holds all unsent text. */
const REPLY_WINDOW_MS = 250;
const DENIED = { decision: "deny", reason: "No current approval for this call." };

type Answer=Extract<Command,{kind:"decision"|"cancel"|"hostReply"}>;
interface ReplyAddress {
  readonly run:AgyHookRun;
  readonly hasReview:boolean;
  readonly next:number;
  readonly call:string;
  readonly card:number;
  readonly summaries:readonly AnsweredQuestionSummary[];
}
function cancelledBy(command:Answer){
  return command.kind==="cancel" ? (command.error?"review_error":"review_cancelled") : "review_invalid";
}
class DirectHooks {
  readonly replies = new Map<string, ReplyAddress>();
  readonly children = new Map<string, AgyHookRun>();
  review: RegisteredReview | undefined;
  private checks:RegisteredReview[]=[];
  private promptChecks:string[]=[];
  private instructions="";
  omitted?:string[];
  private readonly awaiting=new Map<string,(value:PromptReview)=>void>();
  configure(settings:Extract<Command,{kind:"open"}>["desktop"]):void{
    this.checks=settings?.reviews??[];
    this.instructions=settings?.instructions??"";
    this.promptChecks=settings?.prompts??[];
    this.omitted=settings?.omitted;
  }
  withdrawReview(reason:"review_cancelled"|"review_disconnected"="review_cancelled"):void{
    // The print writer holds at most one handoff. On close release every
    // callback address. Never expire a host decision on a local timer.
    for(const [id,resolve] of this.awaiting){
      this.awaiting.delete(id);
      this.observe({kind:"withdrawn",id});
      resolve(reason);
    }
  }
  reviewPrompt(prompt:string,cancelled:()=>boolean=()=>false):Promise<PromptReview>|undefined{
    if(!this.promptChecks.length)return;
    const cwd=this.cwd;
    if(!cwd)return Promise.resolve("review_missing");
    return this.promptChecks.reduce<Promise<PromptReview>>(async(previous,callback)=>{
      const verdict=await previous;
      if(verdict!=="approved")return verdict;
      if(cancelled())return "review_cancelled";
      if(this.cwd!==cwd)return "review_disconnected";
      const id=this.uuid();
      const reply=Promise.withResolvers<PromptReview>();
      this.awaiting.set(id,reply.resolve);
      try{
        this.observe({kind:"promptReview",callback,id,prompt,cwd});
        return await reply.promise;
      }finally{this.awaiting.delete(id);}
    },Promise.resolve("approved"));
  }
  cwd: string | undefined;
  readonly observe: Observe;
  opportunity: AgyHookRun | undefined;

  private stopRequest:
    | { readonly id: string; readonly root: string; omitted:string[]; hasAnswered: boolean; hasCooperativeEvidence?: boolean }
    | undefined;
  readonly tasks: DirectTasks;
  readonly uuid: () => string;
  constructor(observe: Observe, uuid: () => string = () => crypto.randomUUID()) {
    this.uuid = uuid;
    this.observe = observe;
    this.tasks = new DirectTasks(observe);
  }

  take(run: AgyHookRun): void {
    if(run.event==="PreInvocation" && run.conversation===run.root && this.instructions){
      const prefix=systemStepsOf("Session instructions from Claude Desktop",this.instructions);
      const original=run;
      run={...run,answer:(reply)=>{
        if(reply.terminationBehavior!==undefined){original.answer(reply);return;}
        this.instructions="";
        original.answer({...reply,injectSteps:[...prefix,...arrayField(reply,"injectSteps")]});
      }};
    }
    if (this.tasks.hook(run)) {
      return;
    }
    const id = this.uuid();
    if (run.event === "PreToolUse") {
      if(this.stopRequest?.root===run.root && run.conversation===run.root && !this.stopRequest.hasAnswered){
        run.answer({decision:"deny",reason:"The caller requested a stop on this turn."});
        return;
      }
      this.ask(id, run);
    } else if (run.event === "Stop") {
      const termination = run.termination ?? "absent";
      const stop = this.stopRequest;
      if (
        stop?.hasAnswered === true &&
        run.root === run.conversation &&
        stop.root === run.root &&
        termination === "custom_hook"
      ) {
        stop.hasCooperativeEvidence = true;
      }
      this.observe({ kind: "stopHook", id, scope: run.event, termination, idle:run.isIdle, step:run.step });
      run.answer({ decision: "" });
    } else if (run.root !== run.conversation) {
      if (this.children.has(run.conversation)) {
        run.answer({});
        return;
      }
      this.children.set(run.conversation, run);
      const release = (): void => {
        if (this.children.get(run.conversation) === run) {
          this.children.delete(run.conversation);
          run.answer({});
        }
      };
      const timer = setTimeout(release, REPLY_WINDOW_MS);
      const expire = (): void => {
        clearTimeout(timer);
        if (this.children.get(run.conversation) === run) {
          this.children.delete(run.conversation);
        }
      };
      run.gone.then(expire, expire);
    } else if (this.stopRequest?.root === run.root && !this.stopRequest.hasAnswered) {
      this.stopRequest.hasAnswered = true;
      run.answer({ terminationBehavior: "terminate" });
      this.observe({ kind: "terminationSent", id: this.stopRequest.id });
    } else if (this.opportunity === undefined) {
      this.opportunity = run;
      const release = (): void => {
        if (this.opportunity === run) {
          this.opportunity = undefined;
          run.answer({});
        }
      };
      const timer = setTimeout(release, REPLY_WINDOW_MS);
      const expire = (): void => {
        clearTimeout(timer);
        if (this.opportunity === run) {
          this.opportunity = undefined;
        }
      };
      run.gone.then(expire, expire);
      this.observe({ kind: "opportunity", id, scope: run.event });
    } else {
      run.answer({});
    }
  }

  private incomplete(id:string,run:AgyHookRun,reason:CallbackIssue):void{
    this.observe({kind:"callbackIssue",id,reason});
    // PreToolUse has no translation-error variant. Prevent execution of
    // an unapproved call and say precisely which part of the exchange failed.
    run.answer({decision:"deny",reason:failureMessage(reason)});
  }

  ask(id:string,run:AgyHookRun,index=0,card=0,summaries:readonly AnsweredQuestionSummary[]=[]):void{
    const {call}=run;
    if(!call){this.incomplete(id,run,"review_missing");return;}
    const batch=questions(run)?.[card];
    if(call.name==="ask_question"&&!batch){this.incomplete(id,run,"malformed_question");return;}
    const check=card===0 ? (this.review?[this.review]:this.checks).filter(entry=>matcherTakes(entry.matcher,call.name))[index] : undefined;
    const cwd=this.cwd;
    if(check&&!cwd){this.incomplete(id,run,"review_missing");return;}
    const use=card===0?call.id:call.id+"-"+(card+1);
    this.replies.set(id,{run,hasReview:!!check,next:index+1,call:use,card,summaries});
    const expire=():void=>{
      if(this.replies.delete(id))this.observe({kind:"withdrawn",id});
    };
    run.gone.then(expire,expire);
    const child=run.root===run.conversation?{}:{child:run.conversation};
    if(check&&cwd){
      this.observe({kind:"review",id,callback:check.callback,name:call.name,input:call.input,call:use,cwd,...child});
      return;
    }
    const q=batch && questionCardOf(batch);
    this.observe({kind:"ask",id,call:use,name:q?.name??call.name,input:q?.input??call.input,...child});
  }

  answer(command:Answer):"expired"|"answered"{
    const {id}=command;
    const pending=this.awaiting.get(id);
    if(pending){
      if(command.kind==="decision")return "expired";
      this.awaiting.delete(id);
      const body=command.kind==="hostReply"?command.result:undefined;
      const outcome=body?reviewVerdict(body,"UserPromptSubmit"):cancelledBy(command);
      if(outcome==="approved"){
        const extra=stringField(recordField(body,"hookSpecificOutput"),"additionalContext");
        if(extra)this.instructions+="\n"+extra;
      }
      pending(outcome==="updatedInput"?"review_invalid":outcome);
      return "answered";
    }
    const address=this.replies.get(id);
    if(!address || (command.kind==="decision" && (address.hasReview || (command.call!==undefined && command.call!==address.call))) ||
       (command.kind==="hostReply"&&!address.hasReview))return "expired";
    this.replies.delete(id);
    const {run}=address;
    if(address.hasReview){
      const result=command.kind==="hostReply"?reviewVerdict(command.result,"PreToolUse",run.call?.input):cancelledBy(command);
      // Passing a host check does not grant permission to execute the tool.
      if(result==="approved")this.ask(this.uuid(),run,address.next);
      else this.incomplete(id,run,result);
      return "answered";
    }
    permissionEdits(command,this.observe);
    this.resolveDecision(address,command);
    return "answered";
  }

  private resolveDecision(address:ReplyAddress,command:Answer):void{
    const {run,card,summaries}=address;
    const batches=questions(run);
    const batch=batches?.[card];
    const {id}=command;
    if(batch && batches){
      // The same native hook owns all cards. Carry only the answers required
      // by its one response. Partial answers never become synthetic choices.
      const allowed=command.kind==="decision" && command.verdict!=="deny";
      const result=parseElicitationBatchAnswer(batch,allowed?command.answer:undefined);
      const received=[...summaries,...result.summaries];
      if(allowed && batches[card+1]){
        this.ask(this.uuid(),run,0,card+1,received);
        return;
      }
      const complete=received.length===batches.reduce((n,b)=>n+b.questions.length,0);
      const reason=allowed?"partial_answer":command.kind==="decision"?"review_blocked":cancelledBy(command);
      if(!complete)this.observe({kind:"callbackIssue",id,reason});
      // AGY's pre-tool protocol returns supplied answers via the reason
      // and suppresses a second, native question prompt.
      run.answer({decision:"deny",reason:complete?formatAskUserQuestionResult(received):
        failureMessage(reason)+(received.length?" Answers received: "+JSON.stringify(received.map(({question,answer})=>({question,answer}))):"")});
      return;
    }
    if(command.kind!=="decision"){this.incomplete(id,run,cancelledBy(command));return;}
    if(command.verdict==="deny"){run.answer({decision:"deny",reason:"Desktop denied this call."});return;}
    if(command.verdict==="allow"){run.answer({decision:"allow"});return;}
    if(!command.answer||!run.call||canonicalJsonOf(command.answer)!==canonicalJsonOf(run.call.input)){
      this.incomplete(id,run,"updatedInput");return;
    }
    run.answer({decision:"auto_approve"});
  }

  interrupt(id: string, root?:string, omitted:string[] = []): "transferring" | "unavailable" {
    if (this.stopRequest !== undefined) {
      return "unavailable";
    }
    const hook = this.opportunity;
    if (hook !== undefined) {
      this.opportunity = undefined;
      this.stopRequest = { id, omitted, root: hook.root, hasAnswered: true };
      hook.answer({ terminationBehavior: "terminate" });
      this.observe({ kind: "terminationSent", id });
      return "transferring";
    }
    const single = rootQuestion(this.replies);
    if (!single) {
      if(root && !this.replies.size){
        this.stopRequest={id,root,omitted,hasAnswered:false};
        return "transferring";
      }
      return "unavailable";
    }
    const [request, { run }] = single;
    this.stopRequest = { id, omitted, root: run.root, hasAnswered: false };
    this.replies.delete(request);
    this.observe({ kind: "withdrawn", id: request });
    run.answer(DENIED);
    return "transferring";
  }

  settleStop(isInterrupted: boolean, isSuccess = false): void {
    const target = this.stopRequest;
    this.stopRequest = undefined;
    if (target === undefined) {
      return;
    }
    // The print hook can terminate the current invocation. It has no
    // cancellation list or wake registry. Never claim those were cleared.
    const partial=target.omitted.length ? {seatd_unavailable:target.omitted} : {};
    if (isInterrupted && target.hasAnswered) {
      this.observe({ kind: "ack", id: target.id, facts: { ...partial, interrupted: true } });
      return;
    }
    if (isSuccess && target.hasCooperativeEvidence === true) {
      this.observe({ kind: "ack", id: target.id, facts: { ...partial, stopped: true, reason: "terminal_custom_hook" } });
      return;
    }
    this.observe({ kind: "unavailable", id: target.id, reason: "uncertain" });
  }

  steer(parts: readonly string[]): "answered" | "unavailable" {
    const hook = this.opportunity;
    if (hook === undefined) {
      return "unavailable";
    }
    this.opportunity = undefined;
    return steerAtOpenHook(hook,parts);
  }

  close(): void {
    this.tasks.close();
    this.settleStop(false);
    this.opportunity?.answer({});
    this.opportunity = undefined;
    for (const address of this.children.values()) {
      address.answer({});
    }
    this.children.clear();
    this.review = undefined;
    this.withdrawReview("review_disconnected");
    this.checks=[];this.promptChecks=[];this.instructions="";
    this.cwd = undefined;
    for (const [id,{run}] of this.replies) {
      this.observe({kind:"withdrawn",id});
      run.answer({decision:"deny",reason:failureMessage("review_disconnected")});
    }
    this.replies.clear();
  }
}

export { DirectHooks };
