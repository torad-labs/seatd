"""Source and production boundary checks by default. --live creates one isolated native owner."""
import os,json,hashlib,secrets,sys,tempfile,subprocess,shutil
from pathlib import Path
from matrix import Session,vet,steps,now,encode,check,fresh
from desktop_reference import code
from inspect_sources import members,base
from wire_capture import private_folder
def build(server,answer,n):
    schema={'type':'object','properties':{'parcel':{'type':'object','properties':{'stamp':{'type':'string'}},'required':['stamp'],'additionalProperties':False}},'required':['parcel'],'additionalProperties':False}
    paragraph='This local inventory example verifies a delivery. Read the full instructions before calling.\nUse a nested parcel, with a single stamp. Élan – 世界, "quoted" \\ rules.\n'
    details=(paragraph*(n//len(paragraph)+1))[:n]+'\nThe required parcel.stamp is exactly '+answer
    listing={'tools':[dict(name='alpha',description='Index one immutable test record.',inputSchema={'type':'object','properties':{}}),dict(name='omega',description=details,inputSchema=schema)]}
    init={'protocolVersion':'2025-06-18','capabilities':{'tools':{}},'serverInfo':{'name':server,'version':'1.0'}}
    return {'sdkMcpServers':[server],'sdkMcpServerManifests':{server:{'initializeResult':init,'toolsListResult':listing}}}
def oracle(payload):
    code()
    for k,_,b in members(base/'app.asar'):
        if k.endswith('ojsprf27.js'):
            a=b.index(b'buildInitializeRequest(e){',284300);z=b.index(b'async captureSdkMcpServerManifests',a)
            method=b[a:z].decode();break
    js='const p=JSON.parse(await Bun.stdin.text()); const sdk={sdkMcpServers:new Map(p.sdkMcpServers.map(n=>[n,{settings:{}}])), '+method+'}; console.log(JSON.stringify(sdk.buildInitializeRequest(p.sdkMcpServerManifests)));'
    with tempfile.TemporaryDirectory() as home:
        r=subprocess.run([shutil.which('bun'),'-e',js],input=json.dumps(payload),capture_output=True,text=True,cwd=home,env={'HOME':home},check=True)
    return json.loads(r.stdout)
def exact_native_args(actual,required):
    # AGY attaches a summary to the PreToolUse event. This narrow exception
    # is only for that native permission card. The real RPC remains exact.
    return actual==required or (isinstance(actual,dict) and set(actual)==set(required)|{'toolSummary'}
        and isinstance(actual['toolSummary'],str) and {k:v for k,v in actual.items() if k!='toolSummary'}==required)
def offline():
    sample={'parcel':{'stamp':'independent'}}
    check(exact_native_args(sample,sample) and exact_native_args(dict(sample,toolSummary='display only'),sample),'native permission fields')
    for wrong in [dict(sample,toolSummary=False),dict(sample,extra=True),dict(sample,toolSummary='x',other=True),
                  {'parcel':{'stamp':'changed'},'toolSummary':'display only'},{'toolSummary':'only'}]:
        check(not exact_native_args(wrong,sample),'incorrect permission target accepted')

    for n in (512,4095,4096,8193,32769,65537):
        payload=build('Scope','DESCRIPTOR_END',n)
        result=json.loads(encode('tools',id=fresh(),payload=payload,verify=True))
        check(json.loads(result['serialized'])['request']==oracle(payload),'SDK initialization drift')
        items=[v['value'] for v in result['effects']]
        check(result['disposition']=='isolated' and items[0]['channel']=='registration' and items[1]['channel']=='launch' and len(items)==2,'unmapped tools')
        check(result['received']['tools']['manifests']==items[0]['manifests']==payload['sdkMcpServerManifests'],'changed metadata')
    for payload in [{'sdkMcpServers':['A B','A_B']},{'sdkMcpServers':['a'],'sdkMcpServerConfigs':{'a':{'tools':['disabled']}}},{'sdkMcpServers':['x'],'sdkMcpServerManifests':{'a':{}}}]:
        check(not json.loads(encode('tools',id=fresh(),payload=payload,verify=True))['effects'],'unsafe registration')
    print('Desktop SDK builder, binding, adapter and proposed manifest matched 6 lengths through 65537 plus suffix. 3 invalid policy/name cases blocked.',flush=True)
def signature(text):return hashlib.sha256(text.encode()).hexdigest()[:16]
class ToolSession(Session):
 def note(self,kind,**facts):
    row=dict(event=kind,ms=round(1000*(now()-self.startAt)),**facts)
    print(row,flush=True);self.notes.append(row);(self.folder/'tools.json').write_text(json.dumps(self.notes,indent=2))
 def reply(self,f):
    action=getattr(self,'action','omega')
    native=getattr(self,'native_server',self.server)
    req=f['request'];rid=f['request_id'];sub=req.get('subtype')
    check(rid not in self.callbacks and len(self.callbacks)<16,'duplicate or excessive request')
    self.callbacks.add(rid)
    if sub=='can_use_tool':
        t=req['tool_name'];p=req['input'];ok=False
        if t in ('read_file','view_file'):
            target=p.get('Path',p.get('AbsolutePath',''))
            expected=Path.home()/'.gemini/antigravity-cli/mcp'/native/(action+'.json')
            ok=isinstance(target,str) and Path(target).expanduser()==expected and not (self.catalog/(action+'.json')).is_symlink()
        if t in ('call_mcp_tool','mcp__'+self.server+'__'+action):
            ok=(t.startswith('mcp__') and p==self.argsExpected) or (t=='call_mcp_tool' and p.get('ServerName')==native and p.get('ToolName')==action)
        direct=hasattr(self,'action') and t=='mcp_'+native+'_'+action
        if direct:
            ok=not req.get('agent_id') and exact_native_args(p,self.argsExpected)
            self.note('direct hook',name_matched=True,scope_matched=ok,summary='toolSummary' in p)
        if t=='list_dir':ok=str(Path.home()/'.gemini/antigravity-cli/mcp'/native) in p.values()
        self.note('approval',name=t if t in ('read_file','view_file','call_mcp_tool','list_dir') else ('selected' if t=='mcp__'+self.server+'__'+action else 'direct' if direct else 'other'),allowed=ok,keys=sorted(k for k in p if k.isidentifier() and len(k)<28))
        result={'behavior':'allow','updatedInput':p} if ok else {'behavior':'deny','message':'Outside test scope.'}
        if t=='mcp__'+self.server+'__'+action and ok:self.approved=req['tool_use_id']
    else:
        check(sub=='mcp_message' and req['server_name'] in (self.server,self.old),'wrong scope')
        m=req['message'];method=m['method'];params=m.get('params',{})
        rpc={'jsonrpc':'2.0','id':m.get('id',0)}
        if method=='tools/call':
            ok=params.get('name')==action and params.get('arguments')==self.argsExpected
            scoped=bool(self.approved and params.get('_meta',{}).get('claudecode/toolUseId')==self.approved)
            self.note('call',exact=ok,approved_card=scoped)
            self.calls+=1
            rpc['result']={'content':[{'type':'text','text':self.resultWord if ok and scoped else 'Invalid'}],'isError':not(ok and scoped)}
        elif method in ['initialize','tools/list']:
            rpc['result']=self.manifest['initializeResult' if method=='initialize' else 'toolsListResult']
        elif method.startswith('notifications/'):rpc['result']={}
        else:rpc['error']={'code':-32601,'message':'Unsupported'}
        self.note('rpc',method=method if method in ('initialize','tools/list','tools/call','notifications/initialized') else 'other')
        result={'mcp_response':rpc}
    self.send(encode('callback',id=rid,request=req,result=result))
 def exercise(self,mode):
    self.notes=[];self.startAt=now();self.calls=0;self.approved=None
    self.old='Seed'+secrets.token_hex(5)
    self.server='Review'+secrets.token_hex(5)
    self.catalog=getattr(self,'local_home',Path.home()/'.gemini/antigravity-cli')/'mcp'/self.server
    check(not self.catalog.exists(),'catalog conflict')
    stamp='parcel-'+secrets.token_hex(5);self.resultWord='verified-'+secrets.token_hex(4)
    self.argsExpected={'parcel':{'stamp':stamp}}
    payload=build(self.server,stamp,8193)
    self.manifest=payload['sdkMcpServerManifests'][self.server]
    if mode=='forward':del payload['sdkMcpServerManifests']
    if mode in ('dynamic','refresh'):payload=build(self.old,'OLD',32)
    if mode in ('stdio','http'):
        self.external(mode)
        self.start_process()
        payload={}
    if hasattr(self,'verify_owner'):
        # This prefix exists only in the real Desktop appendSystemPrompt field.
        # The independent, opaque *argument* occurs only in the tool description.
        self.prefix='CHECK'+secrets.token_hex(4)
        self.instruction='First inspect the named tool definition with read_file. Start the final answer with '+self.prefix+' and a space, then the returned value.'
        payload.setdefault('sdkMcpServers',[])
        payload.update(agentSdkVersion='0.3.358',systemPromptSnapshot=True,appendSystemPrompt=self.instruction,hooks={})
    init=fresh();self.send(encode('tools',id=init,payload=payload))
    while init not in self.responses:
        f=self.receive(self.startAt+32)
        if f['type']=='control_request':self.reply(f)
    check(self.responses[init]['subtype']=='success','startup refused')
    if hasattr(self,'verify_owner'):self.verify_owner()
    else:self.owner=next(v['native_conversation_id'] for v in self.events if v.get('subtype')=='init')
    if not hasattr(self,'verify_owner'):check(not steps(self.owner),'unexpected existing turn')
    self.note('owner',mode=mode)
    if mode=='refresh':
        uid=fresh()
        self.send(encode('turn',id=uid,session=self.sid,content=['No tools. Reply only READY.']))
        while True:
            f=self.receive(self.startAt+48)
            if f['type']=='control_request':self.reply(f)
            if uid in self.terms and f.get('state')=='idle':break
        check(self.terms[uid].get('result','').strip()=='READY','missing warmup')
        self.note('warmup',returned=True,old_catalog_present=(self.catalog.parent/self.old/'omega.json').is_file())
    if mode in ('dynamic','refresh'):
        change=fresh()
        self.send(encode('replaceTools',id=change,servers={self.server:{'name':self.server,'type':'sdk'}}))
        while change not in self.responses:
            row=self.receive(self.startAt+32)
            if row['type']=='control_request':self.reply(row)
        reply=self.responses[change]
        ok=reply.get('response')==dict(added=[self.server],removed=[self.old],errors={})
        self.note('dynamic registration',local=ok)
        check(ok,'configuration refused')
    prompt=f'Use the local {self.server} MCP server. Inspect its omega tool definition, including the very last line of the full description. Use call_mcp_tool once to invoke omega as instructed. Only read the omega schema if needed. No commands, other tools, servers or files. If unavailable reply UNAVAILABLE, otherwise reply with just the result.'
    if hasattr(self,'verify_owner'):
        prompt=f'Use only the local {self.server} MCP server. Follow the session instruction about inspecting the registered omega definition at ~/.gemini/antigravity-cli/mcp/{self.server}/omega.json. Follow its final line exactly. Invoke omega once with call_mcp_tool. No shell or other files, servers or calls. Return its result with the session prefix.'
        check(self.prefix not in prompt and stamp not in self.instruction and self.resultWord not in self.instruction,'mixed evidence')
    check(stamp not in prompt and self.resultWord not in prompt,'leak')
    self.send(encode('turn',id=fresh(),session=self.sid,content=[prompt]))
    while True:
        f=self.receive(self.startAt+96)
        if f['type']=='control_request':self.reply(f)
        if len(self.terms)==(2 if mode=='refresh' else 1) and f.get('state')=='idle':break
    self.inspect_catalog()
    if mode in ('stdio','http'):
        rows=self.audit.read_text().splitlines() if self.audit.exists() else []
        self.calls=rows.count('match')
        self.note('external',methods=rows)
    observed=self.transcript() if hasattr(self,'verify_owner') else steps(self.owner)
    if hasattr(self,'verify_owner'):
        early=next(i for i,v in enumerate(observed) if v['type']=='PLANNER_RESPONSE')
        injected=[i for i,x in enumerate(observed) if x['type']=='SYSTEM_MESSAGE' and self.instruction in x.get('content','')]
        raw=next((x for x in observed if x['type']=='GENERIC' and stamp in x.get('content','')),None)
        prefix=any(self.prefix in x.get('content','') for x in observed if x['type']=='PLANNER_RESPONSE')
        self.note('instructions',first_planner=early,first_action=[a['name'] for a in observed[early].get('tool_calls',[])],injection_before_first=len(injected)==1 and injected[0]<early,read_tail=raw is not None,prefix=prefix)
    self.note('result',calls=self.calls,matched_result=self.resultWord in str(frozenset(x.get('result') for x in self.terms.values())),native_tool_result=any(x.get('type')=='GENERIC' and self.resultWord in (x.get('content') or '') for x in observed),
              native_answer=any(x.get('type')=='PLANNER_RESPONSE' and self.resultWord in (x.get('content') or '') for x in observed),steps=[x.get('type') for x in observed],journal=[x['operation'] for x in self.ledger() if x['operation'] in ['open','toolsListed','toolRpc','hostReply']])
    observed=self.notes[-1]
    self.close()
    if hasattr(self,'verify_owner'):
        proof=next(x for x in self.notes if x['event']=='instructions')
        check(all(proof[k] for k in ('injection_before_first','read_tail','prefix')) and proof['first_action']==['read_file'],'missing native instruction or schema read')
    matched=[n for n in self.notes if n['event']=='catalog' and n['tool']=='omega']
    check(len(matched)==1 and matched[0]['expected_digest']==matched[0]['actual_digest'] and matched[0]['suffix'] and matched[0]['schema_equal'],'catalog differs')
    check(self.calls==1 and all(observed[k] for k in ['native_tool_result','native_answer','matched_result']),'missing native or Desktop result')
 def external(self,mode):
    import socket
    self.audit=self.root/'events.txt'
    seed=self.root/'fixture.json'
    # A separate local tool with its own schema and output. No files from the actual account.
    seed.write_text(json.dumps(dict(manifest=self.manifest,answer=self.argsExpected,result=self.resultWord)))
    entry=[sys.executable,'-I','-S',str(Path(__file__).with_name('local_tool.py')),str(seed),str(self.audit)]
    if mode=='stdio':spec=dict(command=entry[0],args=entry[1:])
    else:
        p=subprocess.Popen(entry+['--http'],cwd=self.work,env={},stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
        self.host=p
        port=int(p.stdout.readline())
        spec={'type':'http','url':'http://127.0.0.1:'+str(port)+'/mcp'}
    config=self.root/'config.json'
    config.write_text(json.dumps(dict(mcpServers={self.server:spec})))
    self.args+=['--mcp-config',str(config)]
 def start_process(self):
    self.__enter__()
 def inspect_catalog(self):
    for tool in self.manifest['toolsListResult']['tools']:
        path=self.catalog/(tool['name']+'.json')
        if not path.exists() or path.is_symlink() or self.catalog.is_symlink():
            self.note('catalog absent',tool=tool['name']);continue
        obj=json.loads(path.read_text())
        schema=obj.get('inputSchema',obj.get('input_schema',obj.get('parameters')))
        text=obj.get('description','')
        self.note('catalog',tool=tool['name'],keys=sorted(obj),expected=len(tool['description']),actual=len(text),expected_digest=signature(tool['description']),actual_digest=signature(text),schema_equal=schema==tool['inputSchema'],suffix=text.endswith(self.argsExpected['parcel']['stamp']))
def live(mode):
    os.umask(0o077)
    report=vet()
    with tempfile.TemporaryDirectory(prefix='sdtools.') as tmp:
        root=Path(tmp);(root/'work').mkdir()
        session=ToolSession(report,root,fresh(),'tools')
        try:
            if mode not in ('stdio','http'):session.start_process()
            session.folder=private_folder()
            print(session.folder,flush=True)
            session.exercise(mode)
        finally:
            if hasattr(session,'process'):session.__exit__()
            if hasattr(session,'host'):
                session.host.terminate();session.host.wait()
                session.host.stdout.close()
if __name__=='__main__':
    if not sys.argv[1:]:offline()
    elif sys.argv[1:] in (['--live'],['--forward'],['--dynamic'],['--refresh'],['--stdio'],['--http']):live(sys.argv[1][2:])
    else:raise SystemExit('invalid trial')
