import {terminalTask} from "./agy-terminal-task.policy.ts";
import {TerminalCatalog} from "./agy-terminal-catalog.adapter.ts";
import {desktopModelsOf} from "../../acp/acp-control-frames.policy.ts";
import type {DesktopOwner} from "./agy-desktop-owner.adapter.ts";
import {DirectQueries} from "./agy-direct-queries.adapter.ts";
import {directHookListing} from "./agy-direct-actions.adapter.ts";
import {observedReport} from "./agy-direct-report.service.ts";
import {createTranslatorAgyState} from "../../acp/acp-agy-state.adapter.ts";
import {resolveMcpLaunchInputs} from "../../adapters/host-files/mcp-launch-files.adapter.ts";
import {ChildWire} from "./agy-direct-child.adapter.ts";
import {correlateHook,plannerEnd,type EndAddress} from "./agy-terminal-end.policy.ts";
import {createHash} from "node:crypto";
import type {LaunchWitness} from "../../acp/acp-launch-witness.adapter.ts";
import {listenForHooks} from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import {hookRunOf} from "./agy-pipe-lines.policy.ts";
import {DirectHooks} from "./agy-direct-hooks.service.ts";
import {DirectTools} from "./agy-direct-tools.adapter.ts";
import {TerminalDelivery,acceptable,editor,safePaste} from "./agy-terminal-input.service.ts";
import {isDeepStrictEqual} from "node:util";
import {RioScreen} from "@seatd/screen-engine";
import {existsSync,readFileSync,readdirSync,realpathSync,statSync,watch,type FSWatcher} from "node:fs";
import {join} from "node:path";
import type {AgyRoster,ClaudeLaunchArgs} from "../../acp/acp.types.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import {canonicalJsonOf,parseJsonRecordLine,recordField,stringField,arrayField,isJsonRecord} from "../../acp/acp-json.policy.ts";
import {processAgyChildren} from "../../acp/acp-agy-children.adapter.ts";
import {stripChildCredentials} from "../../child-credentials.policy.ts";
import type {Command,Dispatch,Observe,OperationAdapter,PromptReview} from "../../stream/operation.types.ts";
import {limits} from "./agy-operation-limits.policy.ts";
import {footer,idle,pickFor,selection,pickerEditor,localPickerMenu,type Pick,type PickerPhase} from "./agy-picker.policy.ts";
import {readRoster} from "./agy-roster.adapter.ts";

interface Options {
  standard?:DesktopOwner;
  binary:string;prefix:string;model:string|undefined;effort:string|undefined;
  launch:ClaudeLaunchArgs;witness:LaunchWitness;log(text:string):void;
}
interface Address {id:string;target:Pick;phase:PickerPhase;prior:string;moves:number;deadline:ReturnType<typeof setTimeout>;}
interface Turn extends EndAddress {id:string;fingerprint:string;choice?: { occurrence: string; id?: string } | undefined;}
interface Transcript {
  owner: string;
  rows: JsonRecord[];
}
interface Permission {
  occurrence: string;
  input: JsonRecord;
}
const terminalSize={cols:112,rows:35};
const ENTER="\r";
const activeLine=/Requesting permission for:\n\s*(.*?)\n[\s\S]*\n> 1\. Yes, run command\n/u;

const ownerRequest = /^<USER_REQUEST>\n(?<payload>[\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/u;
function ownerInput(row: JsonRecord): string | undefined {
  return ownerRequest.exec(stringField(row, "content") ?? "")?.groups?.payload;
}

function permissionAt(source: Transcript | undefined, prompt: { frame: string; step: number | undefined }): Permission | undefined {
  const line = activeLine.exec(prompt.frame)?.at(1);
  if (!source || prompt.step === undefined || !line) {
    return;
  }
  const planner = source.rows.findLast((row) => row.type === "USER_INPUT" || row.type === "PLANNER_RESPONSE");
  if (planner?.type !== "PLANNER_RESPONSE" || planner.source !== "MODEL" || planner.status !== "DONE" ||
      typeof planner.step_index !== "number" || planner.step_index <= prompt.step) {
    return;
  }
  const calls = arrayField(planner, "tool_calls");
  const matches = calls.filter(isJsonRecord).filter((tool) =>
    tool.name === "run_command" && recordField(tool, "args")?.CommandLine === line);
  const [call] = matches;
  const input = recordField(call, "args");
  if (!call || matches.length !== 1 || !input) {
    return;
  }
  const scope = createHash("sha256").update(canonicalJsonOf(input)).digest("hex");
  return { occurrence: `${source.owner}/${planner.step_index}/${calls.indexOf(call)}/${scope}`, input };
}

// A repaint can restore the same idle editor in one PTY delivery. Only
// Rio can tell whether these bytes actually painted the two visible rows.
function paintsRow(screen: RioScreen, bytes: Uint8Array, row: number, width: number): boolean {
  const start = screen.cursor();
  const damaged = screen.feed(bytes);
  const end = screen.cursor();
  return damaged && start.y === row && start.x === 0 && end.y === row && end.x === width;
}

function feedEditor(screen: RioScreen, bytes: Uint8Array, previous: string | undefined): boolean {
  if (previous === undefined || !idle(previous)) {
    screen.feed(bytes);
    return false;
  }
  const rows = previous.trimEnd().split("\n");
  // The markers are ASCII. A single-byte decode keeps offsets into the
  // original PTY data even with UTF-8 rules, model names and SGR styling.
  const offsets = new TextDecoder("latin1").decode(bytes);
  const footerStart = offsets.lastIndexOf("? for shortcuts");
  const prompt = offsets.lastIndexOf(">", footerStart);
  const effort = footer(previous)?.effort ?? "";
  const tail = offsets.lastIndexOf(effort);
  const moves = offsets.includes(ENTER) || offsets.includes("\x1b");
  if (!moves || prompt < 0 || footerStart <= prompt || tail <= footerStart) {
    screen.feed(bytes);
    return false;
  }
  if (prompt > 0) {
    screen.feed(bytes.subarray(0, prompt));
  }
  const paintedPrompt = paintsRow(screen, bytes.subarray(prompt, prompt + 1), rows.lastIndexOf(">"), 1);
  if (footerStart > prompt + 1) {
    screen.feed(bytes.subarray(prompt + 1, footerStart));
  }
  const end = tail + effort.length;
  const help = rows.at(-1) ?? "";
  const expected = help.slice(0, help.lastIndexOf(effort) + effort.length);
  const caption = bytes.subarray(footerStart, end);
  const paintedFooter = paintsRow(screen, caption, rows.length - 1, Bun.stringWidth(expected));
  if (end < bytes.length) {
    screen.feed(bytes.subarray(end));
  }
  return paintedPrompt && paintedFooter && Bun.stripANSI(new TextDecoder().decode(caption)) === expected;
}

/** Linux Desktop PTY. Only the owner process may observe or change its private preferences.
 * UI evidence and process I/O have one lifetime. No companion print owner or prompt replay. */
class InteractiveAgy implements OperationAdapter {
  private readonly finished=Promise.withResolvers<void>();
  readonly ended=this.finished.promise;
  private readonly options:Options;
  private observe!:Observe;
  private screen?:RioScreen;
  private term?:Bun.Terminal;
  private readonly state=createTranslatorAgyState(Bun.env.HOME);
  private readonly childWire=new ChildWire();
  private readonly queries:DirectQueries;
  private catalog?:TerminalCatalog;

  private readonly tools=new DirectTools();
  private routes!:DirectHooks;
  private listener?:ReturnType<typeof listenForHooks>;
  private keyboard!:TerminalDelivery;
  private presenting?:PromiseWithResolvers<void>;
  private eligible=false;
  private roster?:AgyRoster;
  private opening?:string;
  private listWatch?:FSWatcher;
  private listBudget?:ReturnType<typeof setTimeout>;
  private pendingLists=false;
  private releaseLists():void{
    this.tools.endRegistration();
    this.listWatch?.close();this.listWatch=undefined;
    if(this.listBudget)clearTimeout(this.listBudget);
    this.listBudget=undefined;
    this.pendingLists=false;
  }
  private startupCatalog():void{
    if(!this.catalog||!this.tools.awaitingLists())return;
    this.pendingLists=true;
    const refresh=():void=>{
      if(!this.pendingLists||this.stopped||!this.catalog||this.tools.awaitingLists())return;
      const visible=this.catalog.rows(this.tools.lazyServers(),name=>this.tools.catalogName(name));
      if(visible.some(row=>row.status!=="connected"))return;
      this.releaseLists();
      this.redraw();
    };
    this.refreshLists=refresh;
    this.listWatch=watch(this.catalog.path,{recursive:true},refresh);
    // The installed SDK allows 60s for initialize. Leave unavailable servers
    // pending if plugin startup stalls. Expiration never means connected.
    this.listBudget=setTimeout(()=>{
      this.log("initial MCP discovery unresolved; reporting actual server status");
      this.releaseLists();this.redraw();
    },10_000);
  }
  private refreshLists:()=>void=()=>{};
  private profile="";
  private initial=new Set<string>();
  private address?:Address;
  private turn?:Turn;
  private watcher?:FSWatcher;
  private cursor=0;
  private transcriptWatch?:FSWatcher;
  private debug="";
  private stopped=false;
  private closing=false;
  private endRequest?:{id:string;timer:ReturnType<typeof setTimeout>};
  private exiting=false;
  constructor(options:Options){
    this.options=options;
    this.queries=new DirectQueries({...options,state:this.state,children:processAgyChildren,
      opening:{conversation:options.launch.resume,model:options.model,effort:options.effort,folders:options.launch.addDirs}});
  }
  bind(observe:Observe):void{
    this.observe=observe;
    this.routes=new DirectHooks(observe);
    this.routes.tasks.witness=(task,call)=>this.queries.actions?.matches(task,call)===true;
    this.keyboard=new TerminalDelivery(observe,k=>this.put(k),()=>this.screen!.frame(),()=>
      this.opening===undefined && this.address===undefined);
  }
  writable(command:Command):Promise<void>|undefined{
    if(this.stopped||!this.term||!this.screen)return;
    // The selector and input share only the physical keyboard. A live turn
    // or command does not own it. Keep the original request in the binding
    // while another write, draft, approval or partial redraw owns the editor.
    if(command.kind==="selectModel"){
      if(this.closing)return;
      if(this.opening!==undefined || this.address || this.keyboard.busy() || !idle(this.screen.frame()))
        return this.keyboard.waitForChange();
      return;
    }
    if(this.address&&["submit","steer","defer","withdraw","queueUpdate"].includes(command.kind))
      return this.keyboard.waitForChange();
    if(!this.turn&&!this.keyboard.has()&&["submit","steer","defer"].includes(command.kind)&&!idle(this.screen.frame()))
      return this.keyboard.waitForChange();
    if(["defer","steer","submit","withdraw","queueUpdate"].includes(command.kind))
      return this.presenting?.promise??this.keyboard.writable(command);
    return;
  }
  private shown():void{
    this.presenting?.resolve();this.presenting=undefined;
  }
  private currentOwner():string|undefined{
    if(this.options.standard)return this.queries.identity?.conversation;
    const fresh=readdirSync(join(this.profile,"brain")).filter(name=>!this.initial.has(name)&&/^[0-9a-f-]{36}$/u.test(name));
    return fresh.length===1?fresh[0]:undefined;
  }
  private put(keys:string):void{
    if(!this.term || this.term.closed)throw new Error("Unwritable terminal");
    this.term.write(keys);
  }
  private problem(id:string,reason:"io_error"|"uncertain"|"scope_mismatch"|"unavailable"|"busy"):void{
    this.observe({kind:"unavailable",id,reason});
  }
  private log(stage:string):void{
    if(this.debug!==stage){
      this.debug=stage;
      this.options.log("seatd-pipe: interactive "+stage);
    }
  }
  private finish():void{
    if(this.stopped)return;
    this.stopped=true;this.releaseLists();this.queries.identity=undefined;
    // close() settles unanswered callbacks. Keep the binding open until the
    // in-flight writer has reported its verdict, including a reply already sent.
    if(this.turn){this.shown();}
    const writer=this.keyboard.fail();
    this.routes.close();this.listener?.close();this.tools.close();this.catalog?.close();
    this.watcher?.close();this.transcriptWatch?.close();
    if(this.endRequest){clearTimeout(this.endRequest.timer);this.problem(this.endRequest.id,"uncertain");this.endRequest=undefined;}
    if(this.opening)this.problem(this.opening,"io_error");
    if(this.turn)this.observe({kind:"lost",id:this.turn.id});
    if(this.address){clearTimeout(this.address.deadline);this.problem(this.address.id,"uncertain");}
    this.term?.close();this.screen?.[Symbol.dispose]();this.finished.resolve(this.presenting?.promise??writer?.done);
  }
  private async open(command:Extract<Command,{kind:"open"}>):Promise<void>{
    const {binary,log,model,effort}=this.options;
    const home=realpathSync(Bun.env.HOME!);
    const {standard,launch}=this.options;
    const profile=standard?.folder??realpathSync(Bun.env.SEATD_AGY_INTERACTIVE_DIR!);
    const folder=join(home,".gemini","antigravity-cli");
    const cwd=realpathSync(process.cwd());
    const stat=statSync(profile);
    if(!standard && (profile===realpathSync(folder) || profile.startsWith(folder+"/") || folder.startsWith(profile+"/") ||
       profile===cwd || !stat.isDirectory() || stat.uid!==process.getuid?.() || (stat.mode&0o077)!==0 ||
       !model || process.platform!=="linux"))throw Error("Dedicated interactive profile and model required");
    // A supervisor can already have mounted this exact dedicated profile
    // as the CLI home. Nested user namespaces are unavailable on some hosts.
    // A symlink, environment toggle or ordinary personal directory is insufficient.
    const resident=statSync(folder);
    const mounted=resident.dev===stat.dev && resident.ino===stat.ino;
    if(!standard && mounted && (realpathSync(folder)!==folder ||
        !readFileSync("/proc/self/mountinfo","utf8").split("\n").some(line=>{
          const fields=line.split(" ");
          return fields[4]===folder && (fields[3]===profile || fields[3]?.endsWith(profile));
        })))throw Error("No verified isolated terminal mount");
    this.profile=profile;
    const path=join(profile,"settings.json");
    if(realpathSync(path)!==path || realpathSync(join(profile,"brain"))!==join(profile,"brain"))throw Error("Profile link");
    const settings=parseJsonRecordLine(readFileSync(path,"utf8"));
    if(!arrayField(settings,"trustedWorkspaces").includes(cwd))throw Error("Workspace not trusted by interactive profile");
    this.roster=await readRoster({binary,env:Bun.env,children:processAgyChildren,log,retryPasswordStore:async()=>false});
    if(this.stopped)return;
    const additions=[...(launch.addDirs??[]),...(command.folders??[])].flatMap(dir=>["--add-dir",dir]);
    if(standard?.mode)additions.push("--mode",standard.mode);
    if(launch.resume){
      const file=join(profile,"brain",launch.resume,".system_generated/logs/transcript_full.jsonl");
      if(realpathSync(file)!==file)throw Error("Resume transcript outside owner");
      this.cursor=readFileSync(file,"utf8").split("\n").slice(0,-1).map(parseJsonRecordLine).filter(isJsonRecord).length;
      additions.push("--conversation",launch.resume);
      this.queries.identity={conversation:launch.resume,model};
    }
    this.routes.review=command.review;
    this.eligible=settings?.queuedMessages===undefined||settings.queuedMessages==="queue";
    this.routes.cwd=cwd;
    this.routes.configure(command.desktop);
    if(standard||command.desktop||command.review){
      const {witness}=this.options;
      this.listener=listenForHooks(witness.dir,hook=>{
        const run=hookRunOf(hook);
        if(!run){hook.answer({});return;}
        // This hook socket was created for this single launch. Do not scan the
        // user's brain for a "new" session. Another process may start concurrently.
        if(standard && !this.queries.identity && this.turn && run.event==="PreInvocation" &&
           run.root===run.conversation && /^[a-f0-9-]{36}$/u.test(run.root)){
          this.queries.identity={conversation:run.root,model};
        }
        const owner=this.currentOwner();
        if(run.root!==owner){
          // Leave an unaddressed request to AGY's own permissions and policy.
          run.answer({});return;
        }
        if(standard && run.root!==run.conversation){
          this.redraw();
          const row=this.routes.tasks.children.get(run.conversation);
          if(row?.root!==owner){this.routes.take(run);return;}
          const resume=()=>{if(!this.stopped&&this.routes.tasks.children.get(run.conversation)===row)this.routes.take(run);else run.answer({});};
          void this.childWire.atHook(run,row.call,this.state.whole,this.observe).then(resume,resume);return;
        }
        if(run.root!==run.conversation){run.answer({});return;}
        if(run.event==="Stop"||run.event==="PreInvocation")this.redraw();
        correlateHook(this.turn,owner,run);
        this.routes.take(run);
        if(run.event==="Stop"){
          const active=this.turn;
          if(active && active.invocation!==undefined && run.isIdle && (run.termination==="custom_hook"||run.termination==="cancelled")){
            this.turn=undefined;this.shown();
            this.routes.settleStop(run.termination==="cancelled",run.termination==="custom_hook");
            this.observe({kind:"terminal",id:active.id,status:run.termination==="cancelled"?"interrupted":"stopped",result:{termination:run.termination,source:"native_stop"}});
            this.keyboard.ownerFinished();
          }else this.redraw();
        }
      });
      additions.push("--add-dir",witness.dir);
    }
    const namespace=standard?[...standard.namespace]:undefined;
    const configs=resolveMcpLaunchInputs(launch.mcpConfigs??[]);
    if(command.tools||configs.length||command.desktop){
      const tools=command.tools??{names:[],manifests:{}};
      if(!this.tools.valid(tools,configs))throw Error("Unmapped launch server");
      additions.push("--add-dir",await this.tools.start(tools,this.observe,configs,command.lookup,namespace?{home,namespace,listed:()=>this.refreshLists()}:undefined));
    }
    if(this.stopped)return;
    if(!standard)this.initial=new Set(readdirSync(join(profile,"brain")));
    this.screen=new RioScreen({...terminalSize,scrollback:0,libraryPath:standard?.library??Bun.env.SEATD_SCREEN_LIBRARY});

    if(standard&&namespace){
      this.catalog=new TerminalCatalog(profile,namespace,this.options.witness.dir,!!standard.namespace.length);
      this.startupCatalog();
    }
    const child=Bun.spawn({
      cmd:[...(namespace??(mounted?[]:["/usr/bin/bwrap","--ro-bind","/","/","--dev","/dev","--unshare-pid","--proc","/proc","--die-with-parent",
        "--bind",profile,folder,"--ro-bind",join(folder,"cache/onboarding.json"),join(folder,"cache/onboarding.json"),
        "--bind",cwd,cwd,"--chdir",cwd])),binary,"--no-server",...(model?["--model",model]:[]),...(effort?["--effort",effort]:[]),...additions],
      env:{...stripChildCredentials(Bun.env),PATH:this.options.witness.binDir+":"+Bun.env.PATH,TERM:"xterm-256color"},
      terminal: { ...terminalSize, name: "xterm-256color", data: (_: Bun.Terminal, bytes: Uint8Array) => this.redraw(bytes) }
    });
    processAgyChildren.own(child);
    this.term=child.terminal;
    if(!standard)this.watcher=watch(join(profile,"brain"),{recursive:true},()=>this.redraw());
    void child.exited.then(()=>this.finish());
  }
  private redraw(bytes?: Uint8Array): void {
    const { screen } = this;
    if (this.stopped || !screen) {
      return;
    }
    // During an initial handoff a hook or transcript callback can still
    // see the pre-gesture editor. Compare only across this PTY feed.
    let previous: string | undefined;
    if (this.presenting && !this.turn && !this.address && this.keyboard.hasChangeWaiter()) {
      previous = screen.frame();
    }
    if (bytes !== undefined && feedEditor(screen, bytes, previous)) {
      previous = undefined;
    }
    if (!this.term) {
      return;
    }
    const frame = screen.frame();
    try{
      if(this.opening){
        if(this.pendingLists && !this.closing)return;
        if(!idle(frame)){
          const issue=["bwrap:", "Permission denied", "Read-only file system", "Operation not permitted", "No such file", "not found", "workspace trust", "Sign in", "namespace", "failed to", "cannot mount"].filter(key=>frame.toLowerCase().includes(key.toLowerCase()));
          this.log(issue.length?"launcher "+issue.join(", "):"waiting for native input prompt");return;
        }
        const f=footer(frame)!;
        const {model,effort}=this.options;
        const scoped=this.roster?.models.find(x=>model?x.id===model||x.id+"-"+f.effort===model:x.label===f.name);
        if(!scoped||scoped.label!==f.name||(effort&&f.effort!==effort)||
           (model && model!==scoped.id && model!==scoped.id+"-"+f.effort)){this.log("unverified terminal model");return;}
        const id=this.opening;this.opening=undefined;
        this.log(this.options.standard?"standard native Desktop owner ready":"idle");
        this.observe({kind:"ready",id,...(this.options.standard&&{
          models:desktopModelsOf(this.roster,{prefix:this.options.prefix}),
          servers:this.catalog!.rows(this.tools.registered(),name=>this.tools.catalogName(name)).map(row=>({name:row.name!,status:row.status!})),
          permission:this.options.launch.permissionMode}),model:scoped.id+"-"+f.effort,cwd:process.cwd(),omitted:this.routes.omitted,queuePromotion:this.eligible});
      }
      if(this.address)this.pick(frame,this.address);
      if(this.turn || this.transcriptWatch)this.read(frame,this.turn);
      if(this.keyboard.busy()||this.keyboard.has()){
        const v=editor(frame);
        const flags=frame.trimEnd().split("\n").slice(-8).map(x=>x.startsWith("▸ ")?(x.endsWith(" (alt+m to send immediately)")?"Q":"q"):x.startsWith("─")?"-":x===""?"_":x===">"?">":x.startsWith("> ")?"d":x.includes("edit queued messages")?"E":"x").join("");
        if(!v)this.log("unrecognized editor layout "+flags);
      }
      if (previous === undefined || !idle(previous) || !idle(frame) || !isDeepStrictEqual(footer(previous), footer(frame))) {
        this.keyboard.redraw();
      }
      if(this.presenting && this.turn?.step!==undefined && editor(frame))this.shown();
      if(this.closing)this.close();
    }catch{
      this.log("unconfirmed terminal or transcript");
    }
  }
  private pick(frame:string,address:Address):void{
    const {target,phase}=address;
    if(phase==="gesture"){
      if(!localPickerMenu(frame))return;
      address.phase="options";
      this.put(ENTER);return;
    }
    if(phase==="options"){
      const key=selection(frame,target);
      const menu=frame.slice(frame.lastIndexOf("\nSwitch Model\n"));
      if(!key || menu===address.prior || address.moves>=16)return;
      address.prior=menu;address.moves+=1;
      if(key===ENTER)address.phase="commit";
      this.put(key);return;
    }
    const active=footer(frame);
    if(!pickerEditor(frame,target.label) || active?.effort!==target.effort)return;
    const settings=parseJsonRecordLine(readFileSync(join(this.profile,"settings.json"),"utf8"));
    const label=target.label+" ("+target.effort+")";
    if(!this.options.standard?.namespace.length && stringField(settings,"model")?.toLowerCase()!==label.toLowerCase())return;
    clearTimeout(address.deadline);this.address=undefined;
    this.observe({kind:"ack",id:address.id,facts:{selected_model:target.model,effort:target.effort,source:"native_picker"}});
  }
  private transcript(mode: "redraw" | "reply"): Transcript | undefined {
    try {
      const owner = this.currentOwner();
      if (owner === undefined || owner === "") {
        return;
      }
      const path = join(this.profile, "brain", owner, ".system_generated/logs/transcript_full.jsonl");
      if (!existsSync(path) || realpathSync(path) !== path) {
        return;
      }
      if (mode === "redraw") {
        this.transcriptWatch ??= watch(path, () => this.redraw());
      }
      const rows = readFileSync(path, "utf8").split("\n").slice(0, -1).map(parseJsonRecordLine).filter(isJsonRecord);
      return { owner, rows };
    } catch (error) {
      if (error instanceof Error) {
        this.log(`unconfirmed transcript (${error.name})`);
      } else {
        this.log("unconfirmed transcript");
      }
    }
  }
  private read(frame:string,turn?:Turn):void{
    const source = this.transcript("redraw");
    if (!source) {
      if (turn) {
        turn.choice = undefined;
      }
      return;
    }
    const { owner, rows } = source;
    const fresh = rows.slice(this.cursor);
    let proof = fresh.length > 0 && this.keyboard.prefixes();
    for (const row of fresh) {
      if(row.type==="USER_INPUT"&&row.source==="USER_EXPLICIT"&&row.status==="DONE"&&typeof row.step_index==="number"){
        const payload = ownerInput(row);
        if(turn&&turn.step===undefined&&payload!==undefined&&createHash("sha256").update(payload).digest("hex")===turn.fingerprint){
          turn.step=row.step_index;this.observe({kind:"ownerRead",id:turn.id,step:turn.step});
        } else if (!turn || (turn.step !== undefined && turn.step < row.step_index)) {
          const first=this.keyboard.first();
          if (first !== undefined && payload !== undefined && proof !== false && this.keyboard.pickup(payload, row.step_index, proof)) {
            if(!turn)turn=this.turn={id:first,fingerprint:""};
            turn.step=row.step_index;
          } else {
            // Do not bridge a gap in the native receipts.
            proof = false;
          }
        }
      }
      if(this.options.standard)this.routes.tasks.childResult(owner,row);
      const task=terminalTask(row,owner);
      if(task){
        if(this.options.standard){
          // The transcript and the next invocation can witness the same start.
          // Consume the one launch address. A stopped address cannot finish twice.
          if(task.state==="RUNNING")this.routes.tasks.running(task.index,owner);
          else this.routes.tasks.step({state:task.state,step_index:task.index,step_type:"tool",tool_name:"run_command"},owner);
        }else{
          this.observe({kind:task.state==="RUNNING"?"taskStarted":"taskEnded",task:task.task,call:task.task,id:task.task,
            category:"command",description:"Background command",...(task.state!=="RUNNING"&&{outcome:task.state==="DONE"?"completed":"failed"})});
        }
      }
      this.cursor++;
    }
    if(!turn)return;
    const permission = permissionAt(source, { frame, step: turn.step });
    if (permission) {
      const { occurrence, input } = permission;
      if (turn.choice?.occurrence !== occurrence) {
        const id = crypto.randomUUID();
        turn.choice = { occurrence, id };
        this.observe({ kind: "ask", id, call: id, name: "run_command", input });
      }
      return;
    }
    turn.choice = undefined;
    const result=plannerEnd(rows,turn,!!this.listener,idle(frame));
    if(!result)return;
    this.log(result.source);this.routes.settleStop(false,true);
    this.turn=undefined;this.shown();
    this.observe({kind:"terminal",id:turn.id,status:"success",result});
    this.keyboard.ownerFinished();
  }
  private answerPermission(command: Extract<Command, { kind: "decision" | "cancel" }>, frame: string): Dispatch {
    const { id } = command;
    const { turn } = this;
    if (!turn || turn.choice?.id !== id || (command.kind === "decision" && command.call !== undefined && command.call !== id)) {
      return "expired";
    }
    const permission = permissionAt(this.transcript("reply"), { frame, step: turn.step });
    if (!permission || turn.choice.occurrence !== permission.occurrence) {
      turn.choice = undefined;
      return "expired";
    }
    if (command.kind === "decision" && command.verdict === "answer" && !isDeepStrictEqual(command.answer, permission.input)) {
      return "scope_mismatch";
    }
    // The same visible native prompt can repaint after the reply address expires.
    turn.choice = { occurrence: permission.occurrence };
    if (command.kind === "decision" && (command.verdict === "allow" || command.verdict === "answer")) {
      this.put(ENTER);
    } else {
      this.put("\x1b");
    }
    return "answered";
  }
  dispatch(command:Command):Dispatch{
    const {id}=command;
    if(command.kind==="open"){
      if(this.opening || this.term)return "busy";
      if((!this.options.standard && this.options.launch.resume) ||
         (command.effort && command.effort!==this.options.effort) ||
         (command.model && ![this.options.model,this.options.launch.model].includes(command.model)))return "scope_mismatch";
      this.opening=id;
      this.open(command).catch(()=>{this.log("startup failed");this.finish();});
      return "requested";
    }
    if(!this.term || !this.screen || this.stopped)return "unavailable";
    const frame=this.screen.frame();
    if(command.kind==="decision"||command.kind==="cancel"||command.kind==="hostReply"){
      const answer=this.tools.answer(command)??this.routes.answer(command);
      if(answer==="answered"||command.kind==="hostReply")return answer;
      return this.answerPermission(command, frame);
    }
    if(command.kind==="invalid")return "invalid";
    if(command.kind==="status"){
      this.observe({kind:"status",id,facts:{connected:!this.term.closed}});return "local";
    }
    if(command.kind==="hooks"){this.observe(directHookListing(id));return "local";}
    if(command.kind==="version"){
      void this.queries.actions!.version(id).then(this.observe,()=>this.problem(id,"io_error"));return "requested";
    }
    if(command.kind==="settings"){
      // A completed planner names the model of that reply. Only the owner
      // display can name a more recent selection before the next prompt.
      const view=editor(frame);
      const active=footer(frame)??(view&&{name:view.model,effort:view.effort});
      const entry=active&&this.roster?.models.find(m=>m.label===active.name);
      if(!this.address && active?.effort && entry && entry.efforts.includes(active.effort)){
        this.observe(observedReport(command,entry.id+"-"+active.effort,""));return "local";
      }
      // Do not project stale transcript settings during a menu or redraw.
      this.observe({kind:"settings",id,facts:{effective:{},sources:[],errors:["Current native selection is not visible"]}});
      return "local";
    }
    if(command.kind==="stopTask"||command.kind==="taskOutput"||command.kind==="usage"||command.kind==="context")
      return this.queries.inspect(command,this.routes);
    if(command.kind==="replaceTools")return this.tools.replace(id,command.names,this.observe);
    if(command.kind==="boundary"&&command.intent==="mcp.status"&&this.catalog){
      this.observe({kind:"ack",id,facts:{mcpServers:this.catalog.rows(this.tools.registered(),name=>this.tools.catalogName(name))}});
      return "local";
    }
    if(command.kind==="interrupt"){
      if(!this.turn || (command.target!==undefined&&command.target!==this.turn.id))return "expired";
      return this.routes.interrupt(id,this.currentOwner(),[
        ...(command.cancelQueued?["cancel_queued"]:[]),...(command.cancelLoopWakeups?["cancel_loop_wakeups"]:[])]);
    }
    if(command.kind==="boundary")return limits[command.intent];
    if(command.kind==="waiting"){
      this.observe({kind:"ack",id,facts:{}});return "local";
    }
    if(command.kind==="queueUpdate"||command.kind==="withdraw"){
      if(!this.eligible)return "no_transport";
      return this.keyboard.control(command);
    }
    if((this.turn||this.keyboard.has()) && (command.kind==="defer"||command.kind==="steer"||command.kind==="submit")){
      if(this.turn?.id===id||this.keyboard.has(id))return "transferring";
      if(!this.eligible||(command.kind==="defer"&&command.priority!=="next")||!(command.origin?safePaste:acceptable)(command.parts.join("")))return "scope_mismatch";
      return this.keyboard.submit(command,this.routes.reviewPrompt(command.parts.join("")));
    }
    if(command.kind==="selectModel"){
      if(this.closing || this.opening!==undefined || this.address || this.keyboard.busy() || !idle(frame))return "unavailable";
      const effort=footer(frame)?.effort;
      const target=command.model && effort && this.roster && pickFor(command.model,this.options.prefix,this.roster,effort);
      if(!target)return "scope_mismatch";
      const deadline=setTimeout(()=>{
        if(this.address?.id===id){
          this.log("picker unconfirmed at "+this.address.phase);
          this.address = undefined;
          if (this.presenting && !this.turn) {
            this.keyboard.holdForChange();
          } else {
            this.keyboard.redraw();
          }
          this.problem(id, "uncertain");
        }
      },10000);
      this.address={id,target,phase:"gesture",prior:"",moves:0,deadline};
      // Only a local TUI menu gesture. No Return accompanies this write.
      // pick() requires the live, matching native command completion first.
      this.put("/model");
      return "requested";
    }
    if(this.address || this.turn || this.closing)return "busy";
    if(command.kind==="close"){
      // Final task notifications can precede the CLI’s own wrap-up. Wait for a blank
      // editor without active jobs before requesting EOF. Never exit a running job.
      const timer=setTimeout(()=>{
        if(this.endRequest?.id===id){
          this.endRequest=undefined;
          this.closing=false;
          this.problem(id,"busy");
        }
      },15000);
      this.endRequest={id,timer};
      this.close();
      return "requested";
    }
    if(!idle(frame))return "busy";
    if(command.kind==="submit"||command.kind==="steer"||(command.kind==="defer"&&command.priority==="next")){
      const text=command.parts.join("");
      if(!safePaste(text))return "scope_mismatch";
      const handoff=Promise.withResolvers<void>();
      this.presenting=handoff;
      const present=(verdict:PromptReview|"io_error"):void=>{
        if(this.presenting!==handoff){return;}
        let reason=verdict;
        if(this.stopped&&verdict==="approved"){reason="io_error";}
        if(reason!=="approved"){
          this.shown();
          this.keyboard.keyboardChanged();
          this.observe({kind:"unavailable",id,isInput:true,reason});return;
        }
        if (this.address !== undefined || this.keyboard.hasChangeWaiter() || !idle(this.screen!.frame())) {
          void this.keyboard.waitForChange().then(()=>present("approved"));
          return;
        }
        this.turn={id,fingerprint:createHash("sha256").update(text).digest("hex")};
        this.keyboard.rootSent();
        this.put("\x1b[200~"+text+"\x1b[201~\r");
      };
      const review=this.routes.reviewPrompt(text);
      if(review===undefined){present("approved");}else{void review.then(present,()=>present("io_error"));}
      return "transferring";
    }
    return "no_transport";
  }
  close():void{
    this.closing=true;
    if(this.exiting)return;
    if(!this.term){this.finish();return;}
    if(!this.stopped && idle(this.screen!.frame()) && !this.screen!.frame().includes("task(s)")){
      this.exiting=true;
      this.put("\x04\x04");
      if(this.endRequest){
        const {timer,id}=this.endRequest;
        clearTimeout(timer);this.endRequest=undefined;
        this.observe({kind:"ack",id,facts:{requested:true}});
      }
    }
  }
}
export {InteractiveAgy};
