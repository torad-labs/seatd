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
            break
    import shutil
    snippet='const Kf=()=>0;const o={messaged:new Map(),deps:{held:()=>undefined},request:(s,i,r)=>r,'+method+'};console.log(JSON.stringify(await o.stop("caller",{subtype:"stop_task",task_id:"sample"},true)));'
    with tempfile.TemporaryDirectory() as home:
        answer=subprocess.run([shutil.which('bun'),'-e',snippet],cwd=home,env={'HOME':home},capture_output=True,check=True)
    check(json.loads(answer.stdout)==json.loads(encode('task',action='stop',id=fresh(),target='sample',person=True))['request'],'stop drift')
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
        if t in ['view_file','read_file','AskUserQuestion']:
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
        else:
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
        self.case=case;self.t0=now();self.notes=[];self.targets={};self.granted=set();self.rows=[]
        self.send(encode('turn',id=fresh(),session=self.sid,content=[{'pair':PAIR,'shell':PARENT,'child':CHILD}[case]]))
        while True:
            f=self.receive(self.t0+105)
            if f['type']=='control_request':self.invoke(f)
            if f['type']=='control_response':
                r=f['response'];action,person=self.targets.get(r['request_id'],('other',False))
                self.note('control reply',action=action,**pulseCounts(self.work),person=person,success=r['subtype']=='success',pulse='PULSE' in str(r.get('response',{})),stopped=r.get('response',{}).get('stopped') is True)
            if f['type']=='system' and 'task_id' in f:
                if f.get('subtype')=='task_started':self.rows.append(f['task_id'])
                self.note('task row',status=f.get('status'),event=f.get('subtype'),task_type=f.get('task_type'),id_alias=alias(f['task_id']))
            if f['type']=='result':self.note('terminal',failed=f.get('is_error'),parent_visible='PARENT' in str(f.get('result')),pulses=beats(self))
            if self.terms and f.get('state')=='idle':break
        owner=steps(self.owner)
        if case=='pair':
            self.note('after original turn',**pulseCounts(self.work))
            if self.rows and any(name=='stop' for name,person in self.targets.values()) and marker(self.work,'ended.txt'):
                reply,_=self.control(encode('task',action='stop',id=fresh(),target=self.rows[0],person=True))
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

        self.note('owner',types=[v.get('type') for v in owner],row_count=sum('task_id' in v for v in self.events),tools=len(self.granted),child_visible=any('CHILDORBIT' in str(r) for r in self.events),tool_marker=any('MOONSTONE' in str(r) for r in self.events))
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
            c=Trial(report,root,fresh(),case);c.folder=folder
            c.args[1]=str(plugin(root/'pipe/src',folder))
            if case=='pair':c.args.extend(['--model',START])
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
    if sys.argv[1:] not in ([],['--baseline'],['--child'],['--shell'],['--pair']):raise SystemExit('use --baseline for two turns')
    run(len(sys.argv)==2, [sys.argv[1][2:]] if sys.argv[1:] in (['--child'],['--shell'],['--pair']) else ['shell','child'])
