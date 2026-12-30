import type {AcpMcpServer} from "../../acp/acp.types.ts";
import {mountSdkBundle} from "./agy-terminal-registration.adapter.ts";
import {eagerCount,nativeList,upfrontNames} from "./agy-tool-lookup.policy.ts";
import type {ToolLookup} from "../../stream/operation.types.ts";
import {createAgyRegistration,type AgyRegistration} from "../../acp/acp-agy-registration.adapter.ts";
import {arrayField,canonicalJsonOf,recordField,stringField,parseJsonRecordLine} from "../../acp/acp-json.policy.ts";
import type {JsonRecord} from "../../acp/acp-json.types.ts";
import {startSdkMcpBridge} from "../../acp/acp-mcp-bridge.adapter.ts";
import {agyMcpServersOf,parseInitializeMcpRequest,withLaunchMcpConfigs,leftOutLaunchServerLines} from "../../acp/acp-mcp.policy.ts";
import {agyCatalogNameOf} from "../../acp/acp-mcp-status.policy.ts";
import type {CallApproval,SdkBridgeHandle} from "../../acp/acp-sdk-bridge.types.ts";
import type {Command,Observe} from "../../stream/operation.types.ts";

type ToolScope=NonNullable<Extract<Command,{kind:"open"}>["tools"]>;
type Answer=Extract<Command,{kind:"hostReply"|"decision"|"cancel"}>;
type Resume=(value:Answer|undefined)=>void;

/** One private registration. Only live RPC reply addresses survive between calls. */
class DirectTools {
  readonly calls=new Map<string,Resume>();
  bridge:SdkBridgeHandle|undefined;
  folder:AgyRegistration|undefined;
  private readonly bundles: Array<{source:AgyRegistration;release:()=>void;keys:Map<string,string>;prefix:string}>=[];
  // Only outstanding first-page addresses for this opening handshake.
  private readonly opening = new Set<string>();
  private opened?:()=>void;
  private readonly lazy=new Set<string>();
  lazyServers():readonly string[]{return [...this.lazy];}
  endRegistration():void{
    this.opened=undefined;
    this.opening.clear();this.lazy.clear();
  }
  awaitingLists():boolean{return this.opening.size>0;}
  get initialServers():number{return this.bundles.reduce((sum,b)=>sum+b.keys.size,0);}
  private names:readonly string[]=[];
  private launch:readonly string[]=[];
  registered():readonly string[]{
    return this.registration({names:this.names,manifests:{}},this.launch).allNames;
  }
  catalogName(name:string):string{
    for(const bundle of this.bundles){
      const key=bundle.keys.get(name);
      if(key)return bundle.prefix+"_"+key;
    }
    return agyCatalogNameOf(name);
  }
  private install(servers:readonly AcpMcpServer[], upfront?:ReadonlyMap<string,readonly string[]>):void{
    const mounted=new Set<string>();
    for(const {source,keys} of this.bundles){
      const options=new Map<string,readonly string[]>();
      const subset=servers.flatMap(server=>{
        const name=keys.get(server.name);
        if(!name)return [];
        mounted.add(server.name);
        const eager=upfront?.get(server.name);
        if(eager)options.set(name,eager);
        // Keep the original, scoped URL. Only the native config key changes.
        return [{...server,name}];
      });
      source.write(subset,options);
    }
    this.folder!.write(servers.filter(server=>!mounted.has(server.name)),upfront);
  }
  private startup(tools:ToolScope,upfront:ReadonlyMap<string,readonly string[]>,
    terminal:{home:string;namespace:string[];listed:()=>void},all:readonly string[]):void{
    const occupied=new Set(all.map(agyCatalogNameOf));
    for(const prefix of ["ccd","seatd-desktop"] as const){
      const keys=new Map<string,string>();
      for(const server of tools.names){
        const name=agyCatalogNameOf(server);
        // Plugins add "<plugin>_" to the declared name. Preserve Desktop's
        // existing ccd_* namespace. Other relays use a private prefix only
        // when the host has requested early loading. Never derive a mount
        // point from an untrusted tool or server name.
        if(prefix==="ccd" ? !name.startsWith("ccd_") : name.startsWith("ccd_") || !upfront.has(server))continue;
        const key=prefix==="ccd"?name.slice(4):name;
        if(!/^[A-Za-z0-9_-]+$/u.test(key)||!recordField(recordField(tools.manifests,server),"toolsListResult"))continue;
        if(prefix!=="ccd" && occupied.has(prefix+"_"+key))continue;
        keys.set(server,key);
      }
      if(!keys.size)continue;
      const source=createAgyRegistration({env:Bun.env,preserveExisting:true,log:()=>{}});
      try{
        const release=mountSdkBundle(source.dir,terminal.home,terminal.namespace,prefix);
        if(!release){source.close();continue;}
        this.bundles.push({source,keys,release,prefix});
        for(const server of keys.keys())this.opening.add(server);
      }catch(error){source.close();throw error;}
    }
    if(this.opening.size)this.opened=terminal.listed;
  }
  private registration(tools:ToolScope,launch:readonly string[]){
    return withLaunchMcpConfigs(parseInitializeMcpRequest({sdkMcpServers:[...tools.names],sdkMcpServerManifests:tools.manifests}),launch);
  }
  valid(tools:ToolScope,launch:readonly string[]=[]):boolean{
    if(leftOutLaunchServerLines(launch).length>0)return false;
    // The generic merge de-duplicates names and skips SDK-only launch declarations.
    // A direct launch must not silently drop either kind of input.
    const seen=new Set(tools.names.map(agyCatalogNameOf));
    for (const raw of launch) {
      const config=parseJsonRecordLine(raw);
      const specs=recordField(config,"mcpServers") ?? recordField(config,"servers");
      if(!specs || (config?.mcpServers!==undefined && config.servers!==undefined))return false;
      for (const name of Object.keys(specs)) {
        const key=agyCatalogNameOf(name);
        if(!name.trim() || name==="." || name===".." || seen.has(key) || recordField(specs,name)?.type==="sdk")return false;
        seen.add(key);
      }
    }
    const parsed=this.registration(tools,launch);
    const sources=this.registration({names:[],manifests:{}},launch);
    return parsed.allNames.length===seen.size && parsed.allNames.length===tools.names.length+sources.external.length && parsed.allNames.length===new Set(parsed.allNames.map(agyCatalogNameOf)).size;
  }
  replace(id:string,names:readonly string[],observe:Observe):"local"|"unavailable"|"scope_mismatch"|"busy"{
    if(!this.folder || !this.bridge)return "unavailable";
    const set={names,manifests:{}};
    if(!this.valid(set,this.launch))return "scope_mismatch";
    if(this.calls.size)return "busy";
    const added=names.filter(name=>!this.names.includes(name));
    const removed=this.names.filter(name=>!names.includes(name));
    const parsed=this.registration(set,this.launch);
    const routes=parsed.allNames.map(name=>this.catalogName(name));
    if(new Set(routes).size!==routes.length)return "scope_mismatch";
    this.install(agyMcpServersOf(parsed,this.bridge));
    this.names=[...names];
    observe({kind:"ack",id,facts:{added,removed,errors:{}}});
    return "local";
  }
  async start(tools:ToolScope,observe:Observe,launch:readonly string[]=[],lookup?:ToolLookup,terminal?:{home:string; namespace:string[];listed:()=>void}):Promise<string>{
    this.names=tools.names;
    this.launch=launch;
    const parsed=this.registration(tools,launch);
    const folder=createAgyRegistration({env:Bun.env,preserveExisting:true,log:()=>{}});
    this.folder=folder;
    if(tools.names.length===0 && !lookup){
      folder.write(agyMcpServersOf(parsed,undefined));
      return folder.dir;
    }
    const bridge=await startSdkMcpBridge({
      hostSessionId:Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
      log:()=>{},
      manifestOf:(name)=>this.names===tools.names?parsed.manifests.get(name):undefined,
      ...(lookup && {reshape:{
        initialize:(_server:string,result:JsonRecord)=>result,
        toolsList:(_server:string,page:JsonRecord)=>nativeList(page,lookup),
      }}),
      onToolsListed:(server,{page,hasCursor}):void=>{
        const list=arrayField(page,"tools");
        observe({kind:"toolsListed",id:crypto.randomUUID(),server,count:list.length,eager:eagerCount(list),cursor:hasCursor,...(lookup&&{lookup}),characters:JSON.stringify(page).length});
        if(!hasCursor && this.opening.delete(server)){
          if(eagerCount(list)<list.length)this.lazy.add(server);
          if(this.opening.size)return;
          const listed=this.opened;
          this.opened=undefined;
          // Finish responding to the MCP request before notifying the PTY.
          if(listed)setImmediate(listed);
        }
      },
      approveCall:(server,message,{signal})=>this.approve(server,message,signal,observe),
      forward:async (server,message,caller)=>{
        if(!this.names.includes(server))return undefined;
        const id=crypto.randomUUID();
        const reply=await this.request(id,caller?.signal,observe,()=>observe({kind:"toolRpc",id,server,message}));
        const body=reply?.kind==="hostReply"?recordField(reply.result,"mcp_response"):undefined;
        if(body?.jsonrpc!=="2.0" || body.id!==(message.id??0) || (body.error===undefined)===(body.result===undefined))return undefined;
        return body;
      },
    });
    if(this.folder!==folder){bridge.close();throw new Error("Registration closed");}
    this.bridge=bridge;
    const upfront=lookup ? upfrontNames(parsed.manifests,lookup) : undefined;
    // Native plugins are discovered at startup. Workspace registrations may
    // first be consulted at turn load. Register each server exactly once.
    if(terminal && upfront && parsed.manifests.size>0)this.startup(tools,upfront,terminal,parsed.allNames);
    this.install(agyMcpServersOf(parsed,bridge),upfront);
    const bundled=this.initialServers>0;
    if(lookup && upfront)observe({kind:"toolRegistration",id:crypto.randomUUID(),lookup,bundled,early:this.initialServers,
      servers:parsed.sdkNames.length,manifests:parsed.manifests.size,
      eager:Array.from(upfront.values()).reduce((count,names)=>count+names.length,0)});
    return folder.dir;
  }
  private async approve(server:string,message:JsonRecord,signal:AbortSignal,observe:Observe):Promise<CallApproval>{
    const params=recordField(message,"params");
    const input=recordField(params,"arguments");
    const name=stringField(params,"name");
    if(!name || !input || !this.names.includes(server))return "Unregistered tool or missing arguments";
    const id=crypto.randomUUID();
    const call=crypto.randomUUID();
    const result=await this.request(id,signal,observe,()=>observe({kind:"ask",id,call,name:`mcp__${agyCatalogNameOf(server)}__${name}`,input}));
    if(result?.kind!=="decision" || (result.call!==undefined && result.call!==call))return "No matching approval";
    if(result.verdict==="allow" || (result.verdict==="answer" && result.answer && canonicalJsonOf(result.answer)===canonicalJsonOf(input)))return {approved:true,toolUseId:call};
    return "Tool refused";
  }
  private async request(id:string,signal:AbortSignal|undefined,observe:Observe,send:()=>void):Promise<Answer|undefined>{
    if(signal?.aborted || !this.folder)return undefined;
    const response=Promise.withResolvers<Answer|undefined>();
    const withdraw=():void=>{
      if(this.calls.delete(id)){
        response.resolve(undefined);
        observe({kind:"withdrawn",id});
      }
    };
    this.calls.set(id,response.resolve);
    signal?.addEventListener("abort",withdraw,{once:true});
    try{send();return await response.promise;}
    finally{this.calls.delete(id);signal?.removeEventListener("abort",withdraw);}
  }
  answer(reply:Answer):"answered"|undefined{
    const resume=this.calls.get(reply.id);
    if(!resume)return undefined;
    this.calls.delete(reply.id);
    resume(reply);
    return "answered";
  }
  close():void{
    for(const resume of this.calls.values())resume(undefined);
    this.names=[];this.launch=[];this.calls.clear();
    this.bridge?.close();this.bridge=undefined;
    this.endRegistration();
    for(const {source,release} of this.bundles.splice(0)){
      try{release();}finally{source.close();}
    }
    this.folder?.close();this.folder=undefined;
  }
}
export {DirectTools};
