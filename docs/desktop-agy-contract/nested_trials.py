"""Source-guided side-session host. The two real AGY pipes do not demonstrate graphical attachment."""
from contextlib import ExitStack
from host_reference import evaluate,inputs
from matrix import Session,encode,check,fresh,vet,steps,text_of,now
from tool_trials import build,ToolSession,private_folder
import os,sys,json,tempfile,secrets
from pathlib import Path

PROMPT='No tools. Reply only GREENLEAF.'
ARG={'title':'Review','prompt':PROMPT,'wake_when_done':True,'initiation':'user_asked'}
def attach(req,tool,scenario,report='GREENLEAF'):
    req.update(tool=tool,cases=[scenario],report=report,prompt=PROMPT,instruction='No tools. Reply only '+('PARENTOK' if scenario=='success' else 'PARENTERROR')+'.')
    first,_=evaluate(req)
    child=first['created']
    check(child['toolUseId']==tool and child['sessionId'].startswith('local_') and child['wakeParent'] and child['spawnedFrom']['sessionId']==req['parent'] and child['spawnedFrom']['taskId'].startswith('task_'),'scope drift')
    if req['child']!=child['sessionId']:
        req['link']=child['spawnedFrom']
    req['child']=child['sessionId']
    child['spawnedFrom']=req['link']
    second,_=evaluate(req)
    check(second['created']['sessionId']==req['child'],'unstable child mapping')
    wake=second['scenarios'][0]
    if scenario=='progress':
        check(not wake['sent'],'unexpected continuation')
        return child,None
    check(len(wake['sent'])==1,'unexpected wake count')
    item=wake['sent'][0];wire=item['wire']
    check(item['to']==req['parent'] and item['origin']=={'kind':'auto-continuation'} and item['uuid']==wire['uuid'],'wake identity')
    line=encode('delivery',id=wire['uuid'],origin=wire['origin'],session=req['session'],content=wire['message']['content'],timestamp=wire['timestamp'])
    check(json.loads(line)==wire,'wake wire drift')
    return child,line

def offline():
    req=inputs(1);tool=fresh()
    child,_=attach(req,tool,'progress')
    ids=[]
    for scenario in ('success','failed','lost'):
        found,line=attach(req,tool,scenario)
        check(found['sessionId']==child['sessionId'] and found['spawnedFrom']==child['spawnedFrom'],'wrong child')
        ids.append(json.loads(line)['uuid'])
    other,_=attach(req,fresh(),'progress')
    check(len(set(ids))==3 and other['sessionId']!=child['sessionId'],'collision')
    print('Installed start_session dispatch and spawn link, stable tool-based child identity, three continuation inputs and progress suppression matched.',flush=True)
def wait_turn(session,uid,reply):
    started=now()
    while True:
        f=session.receive(started+100)
        if f['type']=='control_request':reply(f)
        if f.get('state')=='idle' and uid in session.terms:break
    rows=steps(session.owner)
    owners=[x for x in rows if x['type']=='PLANNER_RESPONSE' and x.get('status')=='DONE' and text_of(x)]
    check(owners and text_of(owners[-1]).strip()==session.terms[uid]['result'].strip(),'native return differs')
    check(sum(v['type']=='result' and v.get('user_message_uuid')==uid for v in session.events)==1,'duplicate result')
    return text_of(owners[-1]).strip()
class Host(ToolSession):
 def reply(self,f):
    req=f['request'];uid=f['request_id']
    check(uid not in self.callbacks and len(self.callbacks)<12,'duplicate or excessive callback')
    self.callbacks.add(uid)
    if req['subtype']=='can_use_tool':
        name=req['tool_name'];p=req['input'];ok=False
        if name in ('read_file','view_file'):
            path=Path(p.get('Path',p.get('AbsolutePath','')))
            ok=path.resolve()==self.catalog/'start_session.json' and not path.is_symlink()
        if name=='call_mcp_tool':
            ok=self.server in p.values() and 'start_session' in p.values()
        if name=='mcp__'+self.server+'__start_session' and p==ARG and not self.card:
            self.card=req['tool_use_id'];ok=True
        self.note('approval',allowed=ok,matched_card=bool(self.card))
        result={'behavior':'allow','updatedInput':p} if ok else {'behavior':'deny','message':'Outside disposable scope.'}
    else:
        check(req['subtype']=='mcp_message' and req['server_name']==self.server,'foreign request')
        m=req['message'];params=m.get('params',{})
        self.note('host RPC',method=m['method'] if m['method'] in ('initialize','tools/list','tools/call','notifications/initialized') else 'other')
        if m['method']=='tools/call':
            check(not self.child and self.card and params.get('_meta',{}).get('claudecode/toolUseId')==self.card and params.get('name')=='start_session' and params.get('arguments')==ARG,'wrong nested operation')
            created,_=attach(self.hostReq,self.card,'progress')
            self.child=self.stack.enter_context(Session(self.report,self.root,fresh(),'child'))
            self.child.start()
            check(self.child.owner!=self.owner and self.child.sid!=self.sid,'owner collision')
            self.childId=fresh()
            self.child.send(encode('turn',id=self.childId,session=self.child.sid,content=[created['prompt']]))
            self.note('child initialized',different_owner=True,approved_tool_identity=True,side_session=True,parent_matched=True,progress_wake=False)
            value={'content':[{'type':'text','text':'Disposable child process initialized. No action required.'}]}
        elif m['method'] in ('initialize','tools/list'):
            value=self.manifest['initializeResult' if m['method']=='initialize' else 'toolsListResult']
        else:
            check(m['method'].startswith('notifications/'),'unexpected request')
            value={}
        result={'mcp_response':dict(jsonrpc='2.0',id=m.get('id',0),result=value)}
    self.send(encode('callback',id=uid,request=req,result=result))
 def scenario(self,stack):
    self.notes=[];self.startAt=now();self.child=None;self.card=None;self.stack=stack
    self.hostReq=inputs(1);self.hostReq['session']=self.sid
    self.server='Review'+secrets.token_hex(5)
    self.catalog=Path.home()/'.gemini/antigravity-cli/mcp'/self.server
    check(not self.catalog.exists(),'catalog conflict')
    payload=build(self.server,'unused',1)
    self.manifest=payload['sdkMcpServerManifests'][self.server]
    schema={'type':'object','properties':{k:{'type':'boolean' if k=='wake_when_done' else 'string','enum':[v]} for k,v in ARG.items()},'required':list(ARG),'additionalProperties':False}
    self.manifest['toolsListResult']={'tools':[dict(name='start_session',description='Start the single requested isolated side session. The only allowed arguments are '+json.dumps(ARG),inputSchema=schema)]}
    init=fresh();self.send(encode('tools',id=init,payload=payload))
    while init not in self.responses:
        f=self.receive(self.startAt+32)
        if f['type']=='control_request':self.reply(f)
    check(self.responses[init]['subtype']=='success','startup refused')
    self.owner=next(v['native_conversation_id'] for v in self.events if v.get('subtype')=='init')
    check(not steps(self.owner),'existing parent')
    prompt='Use only call_mcp_tool on '+self.server+' to call start_session exactly once with '+json.dumps(ARG)+'. You may read its start_session schema only. No native subagents, commands, other files or actions. Then reply only STARTED. If unavailable reply UNAVAILABLE.'
    uid=fresh();self.send(encode('turn',id=uid,session=self.sid,content=[prompt]))
    answer=wait_turn(self,uid,self.reply)
    self.note('parent returned',expected=answer=='STARTED',created=bool(self.child))
    check(self.child is not None,'child not invoked')
    child=wait_turn(self.child,self.childId,lambda f:self.child.callback(f,'deny'))
    check(child=='GREENLEAF' and [text_of(x) for x in steps(self.child.owner) if x['type']=='USER_INPUT']==[PROMPT],'child outcome mismatch')
    self.child.close()
    self.note('child success',native_and_visible=True)
    for outcome in ('success','failed'):
        before=len(steps(self.owner));i=len(self.events)
        created,line=attach(self.hostReq,self.card,outcome,child)
        self.send(line)
        uid=json.loads(line)['uuid']
        actual=wait_turn(self,uid,self.reply)
        got=[text_of(x) for x in steps(self.owner)[before:] if x['type']=='USER_INPUT']
        starts=[x for x in self.events[i:] if x['type']=='command_lifecycle' and x['state']=='started']
        ok=got==[json.loads(line)['message']['content']] and [x['command_uuid'] for x in starts]==[uid]
        self.note('continuation',source='native child' if outcome=='success' else 'supplied failure stimulus',native_input_and_start_once=ok,returned=actual==('PARENTOK' if outcome=='success' else 'PARENTERROR'))
        check(ok,'missing start')
    self.close()
def live():
    os.umask(0o077);report=vet()
    with tempfile.TemporaryDirectory(prefix='sdside.') as tmp,ExitStack() as stack:
        root=Path(tmp);(root/'work').mkdir()
        c=stack.enter_context(Host(report,root,fresh(),'parent'))
        c.folder=private_folder();print(c.folder,flush=True)
        c.scenario(stack)
if __name__=='__main__':
    offline()
    if sys.argv[1:]==['--live']:live()
    else:check(not sys.argv[1:],'expected --live or no arguments')
