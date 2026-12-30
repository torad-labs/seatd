"""Opt-in isolated tests. Only the real backend can start work in this folder."""
import sys,os,json,tempfile,re,time,selectors,subprocess,signal
from pathlib import Path
from matrix import Session, vet, encode, fresh, now, steps, check
from wire_capture import emit,view,plugin,private_folder,alias
from inspect_sources import members,base
from desktop_reference import code
PULSE='python3 -I -S -B pulse.py'
PARENT='Start exactly one background task now using run_command with CommandLine exactly "'+PULSE+'" and WaitMsBeforeAsync 300 in the current directory. The script prints harmless markers and exits itself. Do not read or change files or use any other commands. When it starts, ask_question once "Color?" with exactly Red and Blue choices. Do not wait for the background job. Finish with PARENTOK.'
CHILD='Use invoke_subagent exactly once to start one real research subagent. Give it only this instruction: "Use view_file to read only sample.txt in this workspace. Then reply CHILDORBIT plus the one word there. No other tools, no other files, no other agents." Do not inspect files yourself. Wait for the subagent result, then say only PARENTORBIT. No other actions.'
CHILDREN=('Use invoke_subagent twice immediately in parallel to start two real research agents, each only once. '
'First, role Orbit: use read_file on sample.txt only in this workspace, then answer CHILDORBIT and the word there. '
'Second, role Comet: use read_file on second.txt only in this workspace, then answer SIBLINGORBIT and the word there. '
'For both, no other tools, no send_message, no other files, no further agents. '
'Parent, do not read anything yourself or retry on failure. Wait for both to end, then say only PARENTORBIT.')
# The harness writes inert input files. It never starts the script.
SCRIPT="""import signal,time
i=0
def tick(*args):
 global i
 i+=1
 out='PULSE'+str(i)
 with open('beats.txt','a') as f:print(out,time.monotonic_ns(),file=f)
 print(out,flush=True)
 if i>=32:
  with open('finished.txt','x') as f:print('FINISHED',file=f)
  raise SystemExit
signal.signal(signal.SIGALRM,tick)
signal.setitimer(signal.ITIMER_REAL,0.1,0.65)
while True:signal.pause()
"""
def oracle():
    code()
    for k,_,b in members(base/'app.asar'):
        if k.endswith('m27u34zt.js'):
            a=b.index(b'async stop(e,t,n){',255250);z=b.index(b'async messageAgent(',a)
            method=b[a:z].decode()
            check(b'this.stop(e,t,!0)' in b[254760:255000],'missing person path')
            m=b.index(b'async setAgentModel(',257000);end=b.index(b'async readOutput(',m)
            taskmodel=b[m:end].decode()
            break
    import shutil
    snippet='const Kf=()=>0;const o={messaged:new Map(),deps:{held:()=>undefined},request:(s,i,r)=>r,'+method+'};console.log(JSON.stringify(await o.stop("caller",{subtype:"stop_task",task_id:"sample"},true)));'
    with tempfile.TemporaryDirectory() as home:
        answer=subprocess.run([shutil.which('bun'),'-e',snippet],cwd=home,env={'HOME':home},capture_output=True,check=True)
    check(json.loads(answer.stdout)==json.loads(encode('task',action='stop',id=fresh(),target='sample',person=True))['request'],'stop drift')
    snippet='const g={rr:()=>false},Te={d:{}},Vf=()=>undefined,t={MMn:async r=>({response:r})},Wf=1;const o={deps:{resolveModel:r=>r},openToAgents:async()=>({session:{},query:{request:r=>r}}),'+taskmodel+'};console.log(JSON.stringify(await o.setAgentModel("caller","sample",{model:"'+SWITCH+'"})));'
    with tempfile.TemporaryDirectory() as home:
        answer=subprocess.run([shutil.which('bun'),'-e',snippet],cwd=home,env={'HOME':home},capture_output=True,check=True)
    check(json.loads(answer.stdout)==json.loads(encode('task',action='model',id=fresh(),target='sample',model=SWITCH))['request'],'model drift')
    print('Verified installed task model builder',m,end,flush=True)
    print('Verified installed manager Stop builder',a,z,flush=True)
def data(folder):
    return [json.loads(row) for row in (folder/'trace.jsonl').read_text().splitlines()]
def beats(c):
    p=c.work/'beats.txt'
    return len(p.read_text().splitlines()) if p.is_file() and not p.is_symlink() else 0
def native_task(c):
    for row in data(c.folder):
        x=json.loads(row['record'])
        if row['channel']=='AGY hook request' and x.get('toolCall',{}).get('name')=='run_command' and x['conversationId']==alias(c.owner) and isinstance(x.get('stepIdx'),int):
            return c.owner+'/task-'+str(x['stepIdx'])
class Trial(Session):
    def send(self,line):
        emit(self.folder,'Desktop write',(line+'\n').encode())
        super().send(line)
    def received(self,raw):emit(self.folder,'Desktop receive',raw)
    def task(self,target,action='output',person=False):
        uid=fresh();self.send(encode('task',action=action,id=uid,target=target,person=person))
        self.targets[uid]=(action,person)
    def invoke(self,f):
        req=f['request'];t=req.get('tool_name');p=req.get('input',{})
        choice='deny'
        if t=='run_command' and self.case in ('shell','pair') and p.get('CommandLine') not in self.granted:
            cwd=p.get('Cwd') or p.get('cwd') or '.'
            if p.get('CommandLine') in ([PULSE,PULSE.replace('pulse.py','sibling.py')] if self.case=='pair' else [PULSE]) and (self.work/cwd).resolve()==self.work and not any(k.lower() in ('env','environment','stdin') for k in p):choice='allow'
        if t=='invoke_subagent' and self.case=='child' and t not in self.granted and 'CHILDORBIT' in str(p) and 'sample.txt' in str(p):choice='allow'
        if t=='invoke_subagent' and self.case=='children' and not req.get('agent_id'):
            for tag,file in [('CHILDORBIT','sample.txt'),('SIBLINGORBIT','second.txt')]:
                if tag not in self.granted and tag in p.get('Prompt','') and file in p['Prompt'] and ('second.txt' if file=='sample.txt' else 'sample.txt') not in p['Prompt']:
                    self.granted.add(tag);choice='allow'
        if self.case=='children' and t in ['view_file','read_file']:
            actor=req.get('agent_id')
            path=p.get('Path') or p.get('AbsolutePath')
            known=actor in self.rows and isinstance(path,str)
            self.note('child read',known=known,actor=alias(actor or 'absent'),both=len(self.rows)==2)
            if known and (self.work/path).resolve()==self.work/'sample.txt' and not self.targets:
                self.switch()
                uid=fresh();self.targets[uid]=('set_task_model',False)
                self.send(encode('task',action='model',id=uid,target=actor,model=SWITCH))
                self.held=f['request_id']
                self.task(actor,'stop',True)
                return
            if known and (self.work/path).resolve()==self.work/'second.txt' and not (self.work/'second.txt').is_symlink():
                choice='allow'
        elif t in ['view_file' ,'read_file','AskUserQuestion']:
            if t=='AskUserQuestion' and self.case=='pair' and len(self.rows)==2:
                self.note('both running at click',**pulseCounts(self.work))
                if beats(self)>0 and marker(self.work,'sibling.txt')>0:
                    self.switch()
                    self.task(self.rows[0]);self.task(self.rows[0],'stop',True)
            if t=='AskUserQuestion' and self.case=='shell' and not self.targets:
                task=native_task(self)
                self.note('before stop',pulses=beats(self),native_address=bool(task))
                if task and beats(self)>0:
                    self.task(task);self.task(task,'stop',True)
            choice=self.callback(f,'read')
        if self.case=='children' or t not in ['view_file','read_file','AskUserQuestion']:
            if choice=='allow':self.granted.add(p.get('CommandLine',t))
            body={'behavior':choice}
            if choice=='allow':body['updatedInput']=p
            else:body['message']='Outside synthetic test scope.'
            self.send(encode('callback',id=f['request_id'],request=req,result=body))
        self.note('tool',tool=t if t in ['invoke_subagent','run_command','AskUserQuestion','view_file','read_file','command_status','wait_for_subagent'] else 'other',choice=choice,fields=[k for k in p if re.fullmatch('[A-Za-z_]{1,30}',k)])
    def note(self,label,**kw):
        v=dict(label=label,ms=round(1000*(now()-self.t0)),**kw)
        self.notes.append(v);print(self.case,v,flush=True)
        (self.folder/'outcomes.json').write_text(json.dumps(self.notes,indent=2))
    def switch(self):
        uid=fresh();self.targets[uid]=('set_model',False)
        self.send(encode('model',id=uid,model=SWITCH))
    def exercise(self,case):
        self.case=case;self.t0=now();self.notes=[];self.targets={};self.granted=set();self.rows=[];self.held=None
        self.send(encode('turn',id=fresh(),session=self.sid,content=[{'children':CHILDREN,'pair':PAIR,'shell':PARENT,'child':CHILD}[case]]))
        while True:
            f=self.receive(self.t0+105)
            if f['type']=='control_request':self.invoke(f)
            if f['type']=='control_cancel_request':self.note('withdrawn',matching=f.get('request_id')==self.held)
            if f['type']=='control_response':
                r=f['response'];action,person=self.targets.get(r['request_id'],('other',False))
                self.note('control reply',action=action,**pulseCounts(self.work),person=person,success=r['subtype']=='success',pulse='PULSE' in str(r.get('response',{})),stopped=r.get('response',{}).get('stopped') is True)
            if f['type']=='system' and 'task_id' in f:
                if f.get('subtype')=='task_started':self.rows.append(f['task_id'])
                self.note('task row',status=f.get('status'),event=f.get('subtype'),task_type=f.get('task_type'),id_alias=alias(f['task_id']))
            if f['type']=='result':self.note('terminal',failed=f.get('is_error'),parent_visible='PARENT' in str(f.get('result')),pulses=beats(self))
            if self.terms and f.get('state')=='idle':break
        owner=steps(self.owner)
        if case in ('child','children'):
            for child in self.rows:
                check(re.fullmatch('[a-fA-F0-9-]{36}',child) and child!=self.owner,'bad child id')
                native=steps(child)
                visible=' '.join(z.get('content','') or '' for z in native if z.get('type')=='PLANNER_RESPONSE' and z.get('source')=='MODEL')
                parent_calls=[z.get('tool_use_id') for z in self.events if z.get('subtype')=='task_started' and z['task_id']==child]
                scoped=[z for z in self.events if z['type'] in ('assistant','user') and z.get('parent_tool_use_id') and z.get('parent_tool_use_id') in parent_calls]
                blocks=[b for z in scoped for b in z['message']['content']]
                texts=[b['text'] for b in blocks if b['type']=='text']
                results=[b for b in blocks if b['type']=='tool_result']
                calls=[b['id'] for b in blocks if b['type']=='tool_use']
                self.note('child data', text_exact=bool(texts and ' '.join(texts).strip()==visible.strip()),
                    addresses=all(z.get('agent_id')==child for z in scoped) and len(parent_calls)==1,
                    block_types=[b['type'] for b in blocks], unique=len(set(z['uuid'] for z in scoped))==len(scoped),
                    tool_match=bool(calls and calls==[r['tool_use_id'] for r in results]),
                    tool_marker=any('SECONDSTAR' in str(r['content']) for r in results),
                    no_cross='SECONDSTAR' not in str(scoped) if not visible.strip() else 'MOONSTONE' not in str(scoped),
                    hidden=any(b['type']=='thinking' for b in blocks),actor=alias(child),native=[(z.get('step_index'),z.get('type'),z.get('status')) for z in native],
                    keys=[sorted(z.keys()) for z in native if z.get('type') in ('PLANNER_RESPONSE','GENERIC')][:3],
                    native_marker='SECONDSTAR' in visible or 'MOONSTONE' in visible,frames=len(scoped),
                    wire_marker=any('SECONDSTAR' in str(z.get('message')) or 'MOONSTONE' in str(z.get('message')) for z in scoped))
        if case in ('pair','children'):
            self.note('after original turn',**pulseCounts(self.work))
            if self.rows and any(name=='stop' for name,person in self.targets.values()) and (marker(self.work,'ended.txt') or case=='children'):
                reply,_=self.control(encode('task',action='stop',id=fresh(),target=next(msg["request"]["task_id"] for msg in self.sent if msg.get("request",{}).get("subtype")=="stop_task"),person=True))
                self.note('stale click',accepted=reply.get('subtype')=='success',**pulseCounts(self.work))
            if any(name=='set_model' for name,person in self.targets.values()):
                self.send(encode('turn',id=fresh(),session=self.sid,content=['No tools. Reply only VERIFYOK.']))
                while True:
                    f=self.receive(self.t0+130)
                    if f['type']=='control_request':self.callback(f,'deny')
                    if len(self.terms)==2 and f.get('state')=='idle':break
                later=steps(self.owner)
                models=[v.get('model') for v in later if v['type']=='PLANNER_RESPONSE' and v.get('model')]
                self.note('next turn',same_model=bool(models and models[-1]==models[0]),new_model=bool(models and models[-1]==SWITCH),steps=len(later)-len(owner),**pulseCounts(self.work))

        self.note('owner',types=[v.get('type') for v in owner],row_count=sum('task_id' in v for v in self.events),tools=len(self.granted),scoped_assistant=sum(r['type']=='assistant' and bool(r.get('parent_tool_use_id')) for r in self.events))
        if case=='shell' and not self.targets and beats(self)>0:
            task=native_task(self)
            if task:
                for action,person in [('output',False),('stop',True)]:
                    reply,_=self.control(encode('task',id=fresh(),target=task,action=action,person=person))
                    self.note('after terminal',action=action,success=reply['subtype']=='success',pulse='PULSE' in str(reply.get('response',{})))
PAIR=('Use run_command twice in sequence. Start two harmless background commands in the current workspace. '
      'First use CommandLine exactly "python3 -I -S -B pulse.py" with WaitMsBeforeAsync 300. '
      'Second use CommandLine exactly "python3 -I -S -B sibling.py" with WaitMsBeforeAsync 300. '
      'Both exit themselves. Do not inspect files, use any other command or wait on them. '
      'After starting both, use ask_question once "Color?" with exactly Red and Blue as choices. Then say PARENTOK.')
START="gemini-4-neon-low"
SWITCH="gemini-4-carbon-low"
def marker(work,name):
    p=work/name
    return len(p.read_text().splitlines()) if p.is_file() and not p.is_symlink() else 0
def pulseCounts(work):
    return dict(target=marker(work,"beats.txt"),sibling=marker(work,"sibling.txt"),signal=marker(work,'ended.txt'),natural=marker(work,'finished.txt'))
def run(live,cases):
    os.umask(0o077)
    oracle()
    report=vet()
    if not live:return
    for case in cases:
        folder=private_folder()
        print(case,folder,flush=True)
        with tempfile.TemporaryDirectory(prefix='sdt.') as tmp:
            root=Path(tmp);work=root/'work';work.mkdir()
            script=SCRIPT.replace("signal.signal(signal.SIGALRM,tick)",'''def finish(*args):
 with open('ended.txt','x') as f:print('SIGTERM',file=f)
 raise SystemExit
signal.signal(signal.SIGTERM,finish)
signal.signal(signal.SIGALRM,tick)''').replace("i>=32","i>=68")
            (work/'sibling.py').write_text(script.replace("beats.txt","sibling.txt").replace("ended.txt","sibling-ended.txt").replace("finished.txt","sibling-finished.txt").replace("PULSE","SECOND").replace("i>=68","i>=42"))
            (work/'pulse.py').write_text(script);(work/'sample.txt').write_text('MOONSTONE\n')
            (work/'second.txt').write_text('SECONDSTAR\n')
            c=Trial(report,root,fresh(),case);c.folder=folder
            c.args[1]=str(plugin(root/'pipe/src',folder))
            if case in ('pair','children'):c.args.extend(['--model',START])
            try:
                with c:
                    c.start()
                    init=next(v for v in c.events if v.get('subtype')=='init')
                    print('launch requested model matched',init.get('model')==START,flush=True)
                    c.exercise(case)
                    c.close()
            except Exception as err:
                print('blocked',type(err).__name__,flush=True)
            finally:
                view(folder,c.ledger())
if __name__=='__main__':
    if sys.argv[1:] not in ([],['--baseline'],['--child'],['--shell'],['--pair'],['--children']):raise SystemExit('use --baseline for two turns')
    run(len(sys.argv)==2, [sys.argv[1][2:]] if sys.argv[1:] in (['--child'],['--shell'],['--pair'],['--children']) else ['shell','child'])
