"""Independent, pinned Desktop SDK method calls. The transport is a local capture only."""
from desktop_reference import code
from desktop import alljs,sdk
import subprocess,shutil,tempfile,json,re
from functools import lru_cache
@lru_cache(maxsize=1)
def snippets():
    code()
    js=next(s for f,k,o,s in alljs() if sdk in k)
    def span(start,end):return js[start:end].decode()
    fragments=[
      span(256483,js.index(b'var wg=',256483)),span(312458,js.index(b'function s_',312458)),
      'const '+span(256984,js.index(b',Og=',256984))+';',
      'const og='+span(250841,js.index(b';',250841))+';',
      'class SDK{',
      span(271486,js.index(b'async*readSdkMessages',271486)),
      span(284462,js.index(b'async captureSdkMcpServerManifests',284462)),
      span(264974,js.index(b'close(){',265044)),span(290208,291250),
      span(292050,295414),span(295414,298076),span(301583,302847),span(302916,304168),span(304360,js.index(b"async accountInfo",305631)),'}']
    # Capture crosses only this.request. No transport write, auth service or model is available.
    offsets={m[1].decode():m.start() for m in re.finditer(rb'async (\w+)\(',js)}
    ui=next(s for f,k,o,s in alljs() if "index.chunk-hy9j" in k)
    for name,lo,stop in [('E',4501,b',D='),('B',9777,b',Ne='),('Ne',9880,b',V='),('we',8406,b',I='),('Le',10563,b';async'),('Ve',11713,b';async'),('Ge',12758,b';async'),('Ye',13716,b',Xe='),('it',14892,b';async'),('ut',16772,b';async'),('ht',17928,b',gt='),('xt',19460,b';async')]:
        start=ui.index(name.encode()+b'=',lo-12,lo+60);end=ui.index(stop,start,start+600)
        fragments.append('const '+ui[start:end].decode()+';')
        offsets['UI.'+name]=start
    return '\n'.join(fragments),offsets
def sdk_cases(callbacks):
    src,offsets=snippets()
    env='''const X=()=>{}, q=JSON.stringify, Z=(_,fn)=>fn(), e={UNMATCHED_CONTROL_RESPONSES_MAX:80}, $g=Symbol(), Rp=X, ie=X,k=()=> "declined", Gg=class extends Error {};
    const captures={}, session="00000000-0000-4000-8000-000000000001",a="00000000-0000-4000-8000-000000000002",task="task-7",server="local-example",path="review.txt";
    const args={
      askRemoteControl:[{serverName:server,message:"Example?",mode:"form",requestedSchema:{type:"object",properties:{}}},{requestId:"item-7"}],
      setMcpServers:[{}],enableRemoteControl:[false],claimSession:[{}],stopTask:[task],backgroundTasks:["call-7"],shutDownForHostClosing:[],sendQueuedNow:[a],
      setPermissionMode:["default"],setMcpPermissionModeOverride:[server,"default"],setChromeBrowserHints:[{hostPlatform:"linux",localDeviceIds:[]}],setPromptSuggestionsPaused:[true],notePromptDraftActivity:[],
      setModel:["example-model"],setMaxThinkingTokens:[256],applyFlagSettings:[{}],getSettings:[],getHooksListing:[],getTaskOutput:[task],listPermissionRules:[],updateSettings:["localSettings",{}],rewindFiles:[a,{dryRun:true}],cancelAsyncMessage:[a],updateQueuedMessage:[a,{priority:"now"}],seedReadState:[path,12],setCwd:[".",{trustAccepted:false}],
      submitFeedback:["offline",{attach_transcript:false,save_locally:false}],submitSurveyFeedback:[{description:"offline",surface:"desktop"}],reportUnderNotice:[{report:{},surface:"desktop"}],renameSession:["offline",session],generateSessionTitle:["offline",{persist:false}],askSideQuestion:["Example?"],launchUltrareview:["offline"],messageRated:[{messageUuid:a,sentiment:"positive",surface:"desktop"}],
      reconnectMcpServer:[server],toggleMcpServer:[server,false],readMcpResource:[server,"file:///review.txt"],enableChannel:[server],mcpAuthenticate:[server,"https://example.invalid/"],mcpClearAuth:[server],mcpSubmitOAuthCallbackUrl:[server,"https://example.invalid/"],claudeAuthenticate:[false],claudeOAuthCallback:["",""],claudeOAuthWaitForCompletion:[],
      getMcpStatus:[{withConfigErrors:true}],getContextUsage:[],usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET:[],getSpendTags:[],setSpendTags:[[]],getMemoryDialog:[],getSkillsDialog:[],getStatus:[],exportConversation:[],getChromeDialog:[],getChromeBrowsers:[],selectChromeBrowser:["example-device"],getSandboxDialog:[],readFile:[path,{maxBytes:32}],getPlan:[],reloadPlugins:[{refuseIfBusy:true}],reloadSkills:[],reloadOutputStyles:[]
    };
    const sdk=new SDK, ignored=Symbol();
    sdk.sdkMcpServers=new Map();
    captures.initialize={method:'buildInitializeRequest',request:sdk.buildInitializeRequest()};
    for(const [method,values] of Object.entries(args)){
      sdk.request=request=>{captures[request.subtype]={method,request};throw ignored};
      try{await sdk[method](...values)}catch(error){if(error!==ignored)throw error}
    }
    const address={client:"client",module:"demo",plugin:"demo",component:"panel",instance_id:"slot"},view={width:800,height:600};
    for(const [name,request] of Object.entries({
      we:we({surface:"desktop",client_id:"client",viewport:view}),Ne:Ne({address,phase:"render",reason:"offline"}),
      Le:Le({plugin:"demo"}),Ve:Ve({address,element:"button",event:"click"}),
      Ge:Ge({...address,handle:"field",kind:"text",key:"query",value:"offline"}),Ye:Ye({address,data:{}}),
      it:it({plugin:"demo",key:"submit",handle:"button",press_id:"press-1"}),
      ut:{subtype:"ui_prompt_edit",...ut({text:"offline",cursor:7},"client")},
      ht:ht({...address,client_id:"client",surface:"desktop",props:{},viewport:view}),
      xt:xt({...address,handle:"field",key:"choice",value:"one"})})){
        captures[request.subtype]={method:"UI."+name,request}
    }
    const replies={};const empty=()=>({});
    Object.assign(sdk,{cancelControllers:new Map,answeredRequestIds:new Set,initializeHasBeenWritten:true,canUseTool:()=>({behavior:'deny',message:'offline'}),handleHookCallbacks:()=>({continue:false}),
      workSecretAnswerer:{sessionId:session,refresh:()=>null},getOAuthToken:()=>null,getHostAuthToken:()=>null,
      onUserDialog:()=>({action:'cancel'}),sdkMcpServers:new Map([[server,{transport:{onmessage:X}}]]),
      uiHost:{copy:()=>({copied:false}),view:empty,promptRead:()=>({text:""}),promptFill:empty,promptPaint:empty,promptSuggest:empty,readSelection:()=>({selection:""})}});
    for(const c of cases){
      replies[c.name]=null;
      sdk.transport={write:line=>{replies[c.name]=JSON.parse(line)}};
      await sdk.handleControlRequest({type:'control_request',request_id:c.id,request:{subtype:c.name,...c.payload}});
    }
    console.log(JSON.stringify({captures,replies}));
    '''
    with tempfile.TemporaryDirectory() as work:
        r=subprocess.run([shutil.which('bun'),'-'],input='const cases='+json.dumps(callbacks)+';\n'+src+'\n'+env,cwd=work,env={'HOME':work},capture_output=True,text=True)
    if r.returncode:
        err=re.search(r'(?:SyntaxError|ReferenceError|TypeError|error): [^\n]+',r.stderr)
        raise RuntimeError(err[0][:100] if err else 'SDK fixture failed')
    out=json.loads(r.stdout)
    for x in out['captures'].values():x.update(offset=offsets.get(x['method'],284462),bundle='hy9j' if x['method'].startswith('UI.') else 'ojsprf27')
    return out
if __name__=='__main__':
    out=sdk_cases([]);print(len(out['captures']),out['captures']['initialize'])
