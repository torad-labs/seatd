"""Drive one approved disposable interactive profile through the real Desktop binding."""
from matrix import Session,check,encode,fresh,vet,now
from active_model import sdk
from wire_capture import private_folder
from pathlib import Path
import sys,os,json,secrets,subprocess,selectors,threading
from live_probe import text_of
from picker import evidence
PICK="claude-antigravity--gem-4-"
def live(base,active):
    os.umask(0o077)
    sdk()
    report=vet()
    run=private_folder();print(run,flush=True)
    workspace=(base/'workspace').resolve()
    profile=base/'agy'
    check(workspace.is_dir() and workspace.name.startswith('.seatd-picker-') and profile.stat().st_mode&0o077==0,'wrong profile')
    check(json.loads((profile/'settings.json').read_text())['trustedWorkspaces']==[str(workspace)],'wrong trust scope')
    (run/'work').symlink_to(workspace)
    (run/'workspace').symlink_to(workspace)
    (run/'agy').symlink_to(profile)
    c=Session(report,run,fresh(),'attach')
    c.args=[v.replace('--agy-wire=direct','--agy-wire=interactive') for v in c.args]+['--model',PICK+'neon','--effort','low']
    c.env.update(SEATD_AGY_INTERACTIVE_DIR=str(profile),SEATD_SCREEN_LIBRARY=str(Path.home()/'.local/lib/seatd/libseatd_screen.so'))
    seen=set((profile/'brain').iterdir())
    def summary(label,**details):
        print(label,details,flush=True)
        with (run/'results.jsonl').open('a') as f:print(json.dumps(dict(stage=label,**details)),file=f)
    def logs():
        for line in c.process.stderr:
            if line.startswith(b'seatd-pipe: interactive '):print(line.decode().strip(),flush=True)
    def records():
        paths=[f for f in (profile/'brain').glob('*/.system_generated/logs/transcript_full.jsonl') if f.parents[2] not in seen]
        check(len(paths)<=1,'extra owner')
        return [json.loads(v) for f in paths for v in f.read_text().splitlines()]
    def count():
        return sum(r['type']=='USER_INPUT' for r in records())
    def switch(model):
        n=count()
        reply,_=c.control(encode('model',id=fresh(),model=PICK+model))
        body=reply.get('response',{})
        summary('control',requested=model,success=reply['subtype']=='success',selected=body.get('selected_model'),source=body.get('source'),
            failure=reply.get('error','').split(']')[0][:32],inputs_before=n,inputs_after=count(),stored=json.loads((profile/'settings.json').read_bytes()).get('model')=='Gemini '+model.title()+' (Low)')
        check(n==count(),'switch created a chat message')
        if model!='missing':check(body.get('selected_model')=='gemini-4-'+model,'picker not confirmed')
        else:check(reply['subtype']=='error','invented model')
    c.process=subprocess.Popen(c.args,cwd=c.work,env=c.env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,bufsize=0)
    c.sel=selectors.DefaultSelector();c.sel.register(c.process.stdout,selectors.EVENT_READ)
    threading.Thread(target=logs,daemon=True).start()
    try:
        ack,_=c.control(c.controls['initialize'])
        check(ack['subtype']=='success','terminal initialization failed')
        summary('opened',inputs=count())
        switch('missing')
        if active=='simple':
            uid=fresh()
            c.send(encode('turn',id=uid,session=c.sid,content=['No tools. Reply only RED.']))
            start=now()
            while True:
                frame=c.receive(start+25)
                if frame.get('state')=='idle' and uid in c.terms:break
            summary('planner test',match=c.terms[uid].get('result')=='RED')
            switch('carbon')
        elif active:
            exercise(c,switch,records,summary,workspace,run)
        else:
            switch('carbon');switch('neon')
        if active is True:
            # Read the test workers' actual completion records, independently of their local pidfd exits.
            start=now()
            while sum(v.get('subtype')=='task_notification' for v in c.events)<2:
                c.receive(start+16)
            get=lambda kind:[v.get('task_id') for v in c.events if v.get('subtype')==kind]
            starts=get('task_started');ends=get('task_notification')
            tasks=[s['content'].split('task id: ')[1].splitlines()[0] for s in records() if s['type']=='GENERIC' and 'task id: ' in s.get('content','')]
            summary('native task IDs',started=len(starts),ended=len(ends),distinct=len(set(tasks)),identified=starts==tasks and sorted(starts)==sorted(ends))
            check(len(set(tasks))==len(starts)==len(ends)==2 and starts==tasks and sorted(starts)==sorted(ends),'task events not matched')
        c.close()
        summary('closed',journal=[r['operation'] for r in c.ledger() if r['phase']=='attempt'])
    finally:
        c.__exit__()
        c.process.stderr.close()
def exercise(c,switch,records,summary,workspace,run):
    from wire_capture import alias
    import contextlib
    files={}
    token='MINT'+secrets.token_hex(3).upper()
    for stem in ['Tea','Lake']:
        name=stem+secrets.token_hex(2)
        script=(workspace/'pulse.py').read_text().replace('beats.txt',name+'.txt').replace('pulse.identity',name+'.identity').replace('pulse.finished',name+'.finished').replace('i>=150','i>=96')
        check(name+'.identity' in script and 'i>=96' in script,'pulse script drift')
        with (workspace/(name+'.py')).open('x') as f:f.write(script)
        files['python3 -I -S -B '+name+'.py']=name
    granted=set()
    def processes():
        items=[]
        for name in files.values():
            log=workspace/(name+'.txt')
            identity=workspace/(name+'.identity')
            if not identity.exists() or not log.exists():continue
            pid,born=map(int,identity.read_text().split())
            livepid=None
            for proc in Path('/proc').glob('[0-9]*'):
                with contextlib.suppress(OSError,StopIteration,ValueError):
                    if (proc/'cwd').readlink()!=workspace or int((proc/'stat').read_text().split()[21])!=born:continue
                    actual=int(next(s.split()[-1] for s in (proc/'status').read_text().splitlines() if s.startswith('NSpid:')))
                    if pid==actual:livepid=int(proc.name);break
            pulses=log.read_text().splitlines()
            check(all(l.split()[0]=='PULSE'+str(i) for i,l in enumerate(pulses,1)),'nonconsecutive output')
            items.append((livepid,dict(key=alias(str((pid,born))),pulses=len(pulses),alive=livepid is not None,finished=(workspace/(name+'.finished')).exists())))
        return items
    def sample(stage):
        jobs=[v for _,v in processes()]
        summary(stage,jobs=jobs,tools=[r.get('step_index') for r in records() if r['type']=='GENERIC'])
        return jobs
    def turn(prompt,model,first=False):
        uid=fresh()
        c.send(encode('turn',id=uid,session=c.sid,content=[prompt]))
        t0=now()
        while True:
            f=c.receive(t0+50)
            if f['type']=='control_request':
                q=f['request'];inp=q.get('input',{});cmd=inp.get('CommandLine')
                ok=first and q.get('tool_name')=='run_command' and cmd in files and cmd not in granted and not set(inp)-{'CommandLine','WaitMsBeforeAsync','toolSummary','Cwd'} and (workspace/inp.get('Cwd','.')).resolve()==workspace
                if ok:granted.add(cmd)
                summary('permission',allowed=ok)
                body={'behavior':'allow','updatedInput':inp,'toolUseID':q['tool_use_id']} if ok else {'behavior':'deny','message':'Outside disposable workspace'}
                c.send(encode('callback',id=f['request_id'],request=q,result=body))
            if f.get('state')=='idle' and uid in c.terms:break
        planner=[r for r in records() if r['type']=='PLANNER_RESPONSE' and r.get('content')][-1]
        value=text_of(planner).strip()
        summary('answer',model=planner.get('model'),expected_model=planner.get('model')==model,context=token in value,visible=value==c.terms[uid].get('result','').strip(),inputs=sum(r['type']=='USER_INPUT' for r in records()),starts=sum(f.get('command_uuid')==uid and f.get('state')=='started' for f in c.events))
        check(planner.get('model')==model and token in value and value==c.terms[uid].get('result','').strip(),'answer mismatch')
    try:
        one,two=list(files)
        turn('Use run_command twice. In this directory start two harmless background jobs. CommandLine exactly '+one+' then '+two+', both WaitMsBeforeAsync 300. They finish automatically. Do not read or edit files, use other tools, or wait. Reply only '+token+'.','gemini-4-neon-low',True)
        before=sample('before')
        check(len(before)==2 and all(x['alive'] for x in before),'no active pair')
        switch('carbon')
        sample('picker')
        turn('No tools. Repeat just the code beginning with MINT from my first input.','gemini-4-carbon-low')
        after=sample('after')
        check([x['key'] for x in after]==[x['key'] for x in before] and all(y['alive'] and y['pulses']>x['pulses'] for x,y in zip(before,after)),'task continuity failed')
        switch('neon')
        turn('No tools. Repeat exactly the same MINT code once more.','gemini-4-neon-low')
        sample('switched back')
    finally:
        with selectors.DefaultSelector() as sel:
            fds=[]
            for pid,_ in processes():
                if pid:
                    with contextlib.suppress(ProcessLookupError):
                        fd=os.pidfd_open(pid);fds.append(fd);sel.register(fd,selectors.EVENT_READ)
            while sel.get_map():
                for key,_ in sel.select():sel.unregister(key.fd)
            for fd in fds:os.close(fd)
        sample('exits')
if __name__=='__main__':
    check(len(sys.argv)==3 and sys.argv[1] in ('--picker','--active','--simple'),'explicit mode and profile required')
    live(Path(sys.argv[2]).resolve(),'simple' if sys.argv[1]=='--simple' else sys.argv[1]=='--active')
