import type { Command, Dispatch, Observe, OperationAdapter } from "../../stream/operation.types.ts";
import {DirectTools} from "./agy-direct-tools.adapter.ts";
import {ChildWire} from "./agy-direct-child.adapter.ts";
import { agyCommand } from "./agy-command.policy.ts";
import { startNativeAgy } from "./agy-connection.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { DirectQueries } from "./agy-direct-queries.adapter.ts";
import { limits } from "./agy-operation-limits.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { messageLineOf } from "./agy-pipe-lines.policy.ts";

/** One owner process. Only the outstanding reply addresses can be correlated on this unnumbered wire. */
class DirectAgy extends DirectQueries implements OperationAdapter {
  readonly tools=new DirectTools();
  readonly childWire = new ChildWire();
  readonly finished = Promise.withResolvers<void>();
  readonly ended = this.finished.promise;
  bind(observe: Observe): void {
    if (this.routes !== undefined) {
      throw new Error("A direct adapter binds once");
    }
    let ids: (() => string) | undefined;
    if ("capture" in this.options) {
      ids = this.options.uuid;
    }
    this.routes = new DirectHooks(observe, ids);
    this.routes.tasks.witness = (task: string, call: string): boolean =>
      this.actions?.matches(task, call) === true;
  }

  open(command: Extract<Command, { kind: "open" }>, routes: DirectHooks): Dispatch {
    const { id } = command;
    const original = this.options.opening;
    const model = "picker" in this.options && command.model === this.options.picker
      ? original.model : command.model;
    if (
      (model !== undefined && original.model !== undefined && model !== original.model) ||
      (command.effort !== undefined && original.effort !== undefined && command.effort !== original.effort)
    ) {
      return "scope_mismatch";
    }
    const opening = {
      ...original,
      model: model ?? original.model,
      effort: command.effort ?? original.effort,
      folders: [...(original.folders ?? []), ...(command.folders ?? [])],
    };
    if (this.owner !== undefined || this.identity !== undefined) {
      return "busy";
    }
    if(this.opening!==undefined)return "busy";
    const launch="capture" in this.options?[]:this.options.launchMcp??[];
    const tools=command.tools??{names:[],manifests:{}};
    if(command.tools!==undefined || (launch.length>0 && !this.tools.folder)){
      if(!this.tools.valid(tools,launch))return "scope_mismatch";
      if("capture" in this.options){
        this.options.capture({channel:"registration",...tools});
      }else{
        this.opening=id;
        const fail=():void=>{
          if(this.opening===id){
            this.tools.close();this.opening=undefined;
            routes.observe({kind:"unavailable",id,reason:"io_error"});
          }
        };
        this.tools.start(tools,routes.observe,launch,command.lookup).then((folder):void=>{
          if(this.opening!==id){this.tools.close();return;}
          this.opening=undefined;
          const {tools:_registered,...base}=command;
          try {
            const result=this.open({...base,folders:[...(command.folders??[]),folder]},routes);
            if(result==="requested")return;
          } catch { /* report exactly one correlated initialization failure */ }
          this.opening=id;
          fail();
        }).catch(fail);
        return "requested";
      }
    }
    routes.review = command.review;
    routes.configure(command.desktop);
    if ("capture" in this.options) {
      const { binary, hookDirectory } = this.options;
      this.options.capture({
        channel: "launch",
        argv: agyCommand(
          { binary, folders: [hookDirectory], hasNativeApproval: true },
          { settings: opening, conversation: opening.conversation },
        ),
      });
      return "isolated";
    }
    const { binary, witness, children } = this.options;
    this.opening = id;
    try {
      const owner = startNativeAgy({
        binary,
        witness,
        children,
        started: {
          conversation: opening.conversation,
          settings: opening,
          onLine: (line: string): void => this.line(line, routes.observe),
        },
        hook: (run: AgyHookRun): void => {
          if (
            run.root !== this.identity?.conversation ||
            (run.process !== undefined && run.process !== owner.program.id)
          ) {
            run.answer({ decision: "deny", reason: "Unknown owner" });
            return;
          }
          const row=routes.tasks.children.get(run.conversation);
          if(row===undefined || row.root!==run.root || "capture" in this.options){routes.take(run);return;}
          const resume=():void=>{
            if(this.owner===owner && routes.tasks.children.get(run.conversation)===row)routes.take(run);
            else run.answer({decision:"deny",reason:"Expired owner"});
          };
          this.childWire.atHook(run,row.call,this.options.state.whole,routes.observe).then(resume,():void=>{
            routes.observe({kind:"childProgress",id:row.task,child:row.task,step:run.step??0,state:"unavailable",description:"Child transcript read failed"});
            resume();
          });
        },
        onWords: (line: string): void => {
          if (line.includes("closed its input")) {
            this.owner?.program.close();
          }
        },
      });
      this.owner = owner;
      const ended = (): void => {
        if(this.sending===undefined){this.disconnect();return;}
        this.sending.then(()=>this.disconnect(),()=>this.disconnect());
      };
      owner.program.exited.then(ended, ended);
      return "requested";
    } catch (error: unknown) {
      this.opening = undefined;
      throw error;
    }
  }

  submit(command: Extract<Command, { kind: "submit" | "steer" | "defer" }>): Dispatch {
    if (this.identity === undefined) {
      return "unavailable";
    }
    const pending=this.input!==undefined;
    if(this.input===command.id || this.inFlightInputs.has(command.id))return "transferring";
    const line = messageLineOf({ text: command.parts.join("") });
    if ("capture" in this.options) {
      this.options.capture({ channel: "stdin", line });
      return "isolated";
    }
    if (this.owner === undefined) {
      return "unavailable";
    }
    const program=this.owner.program;
    const {id}=command;
    if(this.sending!==undefined)return "busy";
    if(pending){this.inFlightInputs.set(id,performance.now());}
    else{this.input=id;this.submittedAt=performance.now();}
    const finish=(status:"partial"|"unwritten"|"unknown"|"flushed"):void=>{
       this.sending=undefined;
       this.routes?.observe({kind:"transport",id,status});
       if(status==="flushed")return;
       if(!this.inFlightInputs.delete(id)){
         if(this.input!==id || this.reading===id)return;
         this.input=undefined;this.submittedAt=undefined;
       }
       if(status==="unknown" || status==="partial")this.routes?.observe({kind:"lost",id});
       else this.routes?.observe({kind:"unavailable",id,isInput:true,reason:"io_error"});
    };
    const review = { id, withdrawn: false };
    const check=this.routes?.reviewPrompt(command.parts.join(""), () => review.withdrawn);
    if(check){
      this.reviewPending=review;
      this.sending=check.then(async verdict=>{
        this.reviewPending=undefined;
        if(review.withdrawn){this.sending=undefined;return;}
        if(verdict==="approved" && this.owner?.program===program){finish(await program.sendFrame(line));return;}
        this.sending=undefined;
        if(this.input===id){this.input=undefined;this.submittedAt=undefined;}
        this.inFlightInputs.delete(id);
        if(verdict==="approved"){
          this.routes?.observe({kind:"unavailable",id,isInput:true,reason:"host_only"});
          return;
        }
        this.routes?.observe({kind:"unavailable",id,isInput:true,reason:verdict});
      }).catch(()=>{this.reviewPending=undefined;finish("unknown");});
    }else this.sending=program.sendFrame(line).then(finish,()=>finish("unknown"));
    return "transferring";
  }
  private reviewPending: { id: string; withdrawn: boolean } | undefined;

  private withdraw(command: Extract<Command, { kind: "withdraw" }>, routes: DirectHooks): Dispatch {
    const { id, target } = command;
    if (command.task !== undefined) return "scope_mismatch";
    // This is the existing, cancellable UserPromptSubmit handoff. Do not
    // extend its lifetime to wait for a possible click or retain its body.
    const pending = this.reviewPending;
    if (pending?.id === target && !pending.withdrawn) {
      pending.withdrawn = true;
      routes.withdrawReview();
      this.inFlightInputs.delete(target);
      if (this.input === target) {
        this.input = undefined;
        this.submittedAt = undefined;
      }
      routes.observe({kind:"withdrawal",id,target,disposition:"before_dispatch"});
      return "local";
    }
    if (this.input === target || this.inFlightInputs.has(target)) {
      // AGY print accepts user records, with no mutable message handle.
      // A false answer neither claims AGY refused nor authorizes a replay.
      routes.observe({kind:"withdrawal",id,target,
        disposition: this.reading===target ? "already_read" : "handoff_started"});
      return "local";
    }
    return "internal_only";
  }
  private sending:Promise<void>|undefined;
  writable(command: Command): Promise<void> | undefined {
    // Decisions and interrupts address live hooks. They never use process stdin.
    return command.kind === "submit" || command.kind === "defer" || (command.kind==="steer" && !this.input) ? this.sending : undefined;
  }
  dispatch(command: Command): Dispatch {
    const { routes } = this;
    if (routes === undefined) {
      return "unavailable";
    }
    switch (command.kind) {
      case "open":
        return this.open(command, routes);
      case "boundary":
        return limits[command.intent];
      case "selectModel":
        // The print owner has no live selector. Never convert this control to chat.
        return "launch_only";
      case "replaceTools":
        if(!this.identity)return "unavailable";
        if(this.input!==undefined)return "busy";
        if("capture" in this.options){
          this.options.capture({channel:"registration",names:command.names,manifests:{}});
          return "isolated";
        }
        return this.tools.replace(command.id,command.names,routes.observe);
      case "waiting":
        // Acknowledge this notice locally. No queue, echo, wakeup or prompt.
        routes.observe({ kind: "ack", id: command.id, facts: {} });
        return "local";
      case "withdraw":
        return this.withdraw(command,routes);
      case "queueUpdate":
        return "internal_only";
      case "promoteByInterrupt":
        return "no_transport";
      case "close":
        return this.finishInput(command, routes);
      case "version":
      case "stopTask":
      case "taskOutput":
      case "hooks":
      case "settings":
      case "usage":
      case "context":
      case "status":
        return this.inspect(command, routes);
      case "hostReply":
      case "decision":
      case "cancel":
        return this.tools.answer(command)??routes.answer(command);
      case "defer":
      case "steer":
      case "submit":
        return this.inputCommand(command, routes);
      case "invalid":
        return "invalid";
      case "interrupt":
        if (this.input === undefined || (command.target !== undefined && command.target !== this.input)) {
          return "expired";
        }
        return routes.interrupt(command.id,this.address?.root,[
          ...(command.cancelQueued ? ["cancel_queued"] : []),
          ...(command.cancelLoopWakeups ? ["cancel_loop_wakeups"] : []),
        ]);
      default:
        return "unsupported";
    }
  }

  private inputCommand(
    command: Extract<Command, { kind: "defer" | "steer" | "submit" }>,
    routes: DirectHooks,
  ): Dispatch {
    switch (command.kind) {
      case "defer":
        // Print accepts one next message per record. A waiting notice gives
        // us neither the contents nor ownership of any other Desktop message.
        return command.priority==="next" ? this.submit(command) : "unsupported";
      case "steer":
        if(this.input===undefined)return this.submit(command);
        return routes.steer(command.parts);
      case "submit":
        return this.submit(command);
      default:
        return "unsupported";
    }
  }
  finishInput(command: Extract<Command, { kind: "close" }>, routes: DirectHooks): Dispatch {
    if (!this.identity) {
      return "unavailable";
    }
    if (
      this.input !== undefined ||
      routes.replies.size > 0 ||
      routes.children.size > 0 ||
      routes.opportunity
    ) {
      return "busy";
    }
    if ("capture" in this.options) {
      this.options.capture({
        channel: "eof",
        reason: command.reason,
        conversation: this.identity.conversation,
      });
      return "isolated";
    }
    if (this.owner === undefined || this.owner.program.isOver()) {
      return "unavailable";
    }
    this.owner.program.finishInput();
    this.identity = undefined;
    routes.observe({ kind: "ack", id: command.id, facts: { requested: true } });
    return "local";
  }
  disconnect(): void {
    if (this.opening !== undefined) {
      this.routes?.observe({ kind: "unavailable", id: this.opening, reason: "unavailable" });
      this.opening = undefined;
    }
    if (this.input !== undefined) {
      this.routes?.observe({ kind: "lost", id: this.input });
      this.input = undefined;
    }
    for(const id of this.inFlightInputs.keys())this.routes?.observe({kind:"lost",id});
    this.inFlightInputs.clear();
    this.identity = undefined;
    this.submittedAt = undefined;
    this.tools.close();
    this.childWire.cursors.clear();
    this.routes?.close();
    this.owner?.hooks.close();
    this.actions?.launches.close();
    this.finished.resolve();
  }

  close(): void {
    this.tools.close();
    this.childWire.cursors.clear();
    this.routes?.close();
    if (this.owner === undefined) {
      this.disconnect();
    } else {
      this.owner.program.close();
    }
  }
}

export { DirectAgy };
