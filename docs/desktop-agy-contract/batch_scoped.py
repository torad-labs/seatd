"""One approved standard-entry continuation, never part of --full or --remaining standard."""
import contextlib, json, os, re, secrets, selectors, shutil, sqlite3, subprocess, tempfile, time, traceback
from pathlib import Path
from batch_standard import (stage,scoped,verify_process,Caller,timeline,folder,expect,load,digest,MODEL,
                            LAUNCH,INSTALL,binary,encode,fresh,now,text_of)
from batch_invocation_guard import LOW,SECOND,label,verdict
from inspect_sources import members,base as resources
from matrix import here,repo

ALIAS='claude-antigravity--gem-4-neon'
CASE='Picker with two active workers'
NAMES=('elm','fern')
LIMIT=72
SOURCE='e9264e2e62e1a04111c31dbbf6373bc55dd5fc090c68dbbd25ce6ca4ae4028f4'

def preflight(prior,profile,delta):
    expect(MODEL==LOW and load(prior/'end.json')['digest']==SOURCE,'wrong release source')
    expect(not any(v.startswith(('apps/','packages/')) and not v.endswith((
        '/agy-interactive.adapter.ts','/agy-terminal-input.service.ts','/agy-picker.policy.ts',
        '/agy-direct-picker-window.integration.test.ts','/desktop-operations.service.ts')) for v in delta),'unreviewed runtime delta')
    case,=[v for v in load(prior/'behavior.json')['cases'] if v['stage']=='standard-build' and v['name']=='Private installation']
    expect(case['state']=='pass' and case['facts']==dict(binary=digest(prior/'install/seatd-pipe'),launcher=digest(LAUNCH),prior=digest(INSTALL)),'staged executable mismatch')
    expect(digest(profile/'workspace/pulse.py')=='ba3b28b28cdce8be1beb56e87ed93380853afc644e9677bc90fa228632c96d96','pulse fixture drift')
    # Compare the actual installed SDK model builder with our typed encoder.
    scripts={}
    for k,_,b in members(resources/'app.asar'):
        if k.endswith('ojsprf27.js'):
            a=b.index(b'async setModel(e){',291970);z=b.index(b'async setMaxThinkingTokens',a)
            scripts['picker']=('const q={request:r=>console.log(JSON.stringify(r)),'+b[a:z].decode()+'};await q.setModel("'+ALIAS+'")',encode('model',id=fresh(),model=ALIAS))
            break
    expect(len(scripts)==1,'no installed builder')
    with tempfile.TemporaryDirectory(dir=prior.parent) as d:
        for js,line in scripts.values():
            v=subprocess.run([shutil.which('bun'),'-e',js],cwd=d,env={'HOME':d},capture_output=True,check=True)
            expect(json.loads(v.stdout)==json.loads(line)['request'],'Desktop encoder drift')
        # Exercise the disposable budget independently of provider I/O.
        check=Path(d)
        event=dict(hookEventName='PreInvocation',rootConversationId='fixture',conversationId='fixture',modelName=LOW)
        expect(not verdict(check,event),'root interlock')
        event['modelName']=SECOND
        end={'terminationBehavior':'terminate'}
        expect(verdict(check,event)==end,'premature switch permitted')
        (check/'selection').touch()
        expect(not verdict(check,event) and verdict(check,event)==end,'confirmation budget')
        expect(verdict(check,dict(event,modelName=LOW))==end,'unexpected fallback')
    return case['facts']

def install_guard(root):
    # AGY loads .agents/hooks.json in a trusted test workspace as well as
    # seatd's separate --add-dir witness. No changes to a running process.
    shutil.copyfile(here/'batch_invocation_guard.py',root/'budget.py')
    cmd='answer=$(/usr/bin/python3 -I -S -B '+str(root/'budget.py')+') && [ -n "$answer" ] && printf %s "$answer" || printf %s \'{"terminationBehavior":"terminate"}\''
    hook=dict(type='command',command=cmd,timeout=20)
    folder=root/'work/.agents';folder.mkdir(mode=0o700)
    (folder/'hooks.json').write_text(json.dumps({'isolated-budget':{'PreInvocation':[hook],'Stop':[hook]}}))

def events(root):
    return [json.loads(x) for x in (root/'guard.jsonl').read_text().splitlines()] if (root/'guard.jsonl').is_file() else []

def permits(root):
    return [v for v in events(root) if v['hook']=='PreInvocation' and v['allow']]

def rootfile(root):
    paths=list((root/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl'))
    first=permits(root)[0]['root']
    path,=[p for p in paths if label(p.parents[2].name)==first]
    return path

def rows(p):
    return [json.loads(line) for line in p.read_bytes().splitlines() if line.endswith(b'}')]

def result_models(data):
    return [r.get('model') for r in data if r['type']=='PLANNER_RESPONSE' and r.get('status')=='DONE']

def proc(root,worker=None):
    live=[]
    if worker:pid,birth=map(int,(root/'work'/(worker+'.identity')).read_text().split())
    for p in Path('/proc').glob('[0-9]*'):
        with contextlib.suppress(OSError,ValueError,IndexError,StopIteration):
            if worker:
                stat=(p/'stat').read_text().rsplit(')',1)[1].split()
                if int(stat[19])!=birth or stat[0]=='Z' or not os.path.samefile(p/'cwd',root/'work'):continue
                if int(next(v.split()[-1] for v in (p/'status').read_text().splitlines() if v.startswith('NSpid:')))!=pid:continue
                if (worker+'.py').encode() not in (p/'cmdline').read_bytes().split(b'\0'):continue
            elif (p/'exe').readlink()!=binary or not os.path.samefile(p/'root/tmp',root/'tmp'):continue
            live.append((int(p.name),int((p/'stat').read_text().rsplit(')',1)[1].split()[19])))
    expect(len(live)==1,'original process not uniquely active')
    return live[0]

def pulses(root):
    all_counts=[]
    for name in NAMES:
        out=(root/'work'/(name+'.txt')).read_text().splitlines(keepends=True)
        times=[]
        for i,line in enumerate(out,1):
            if not line.endswith('\n'):break
            word,t=line.split()
            expect(word=='PULSE'+str(i) and (not times or int(t)>times[-1]),'nonconsecutive worker output')
            times.append(int(t))
        all_counts.append(len(times))
    return all_counts

def answer(s,f,allow):
    q=f['request']
    expect(q['subtype']=='can_use_tool' and f['request_id'] not in s.callbacks,'unexpected tool request')
    s.callbacks.add(f['request_id'])
    body={'behavior':'allow','updatedInput':q['input'],'toolUseID':q['tool_use_id']} if allow else {'behavior':'deny','message':'Outside this isolated trial. Do not retry.'}
    s.send(encode('callback',id=f['request_id'],request=q,result=body))

def send(s,text):
    uid=fresh();s.send(encode('turn',id=uid,session=s.sid,content=[text]))
    return uid

def confirmed_reply(s,path,marker):
    # No requirement for a whole-session idle event. Join the new native
    # input with its own planner, while still draining the Desktop pipe.
    import ctypes,select
    libc=ctypes.CDLL(None,use_errno=True)
    fd=libc.inotify_init1(os.O_CLOEXEC|os.O_NONBLOCK)
    expect(fd>=0,'transcript watch')
    try:
        expect(libc.inotify_add_watch(fd,os.fsencode(path),0x2|0x8|0x400|0x800)>=0,'owner file watch failed')
        limit=now()+32
        while True:
            data=rows(path)
            inputs=[ix for ix,q in enumerate(data) if q['type']=='USER_INPUT']
            if len(inputs)>=2:
                expect(len(inputs)==2 and text_of(data[inputs[1]])==marker,'different owner input')
                if result_models(data[inputs[1]+1:]):return data,inputs[1]
            if b'\n' in s.buf or s.sel.select(0):
                f=s.receive(limit)
                if f['type']=='control_request':answer(s,f,False)
                continue
            expect(now()<limit,'no matching planner')
            found=select.select([s.process.stdout,fd],[],[],limit-now())[0]
            expect(found,'planner confirmation missing')
            if fd in found:os.read(fd,65536)
    finally:os.close(fd)

def eligible(addresses):
    return len(addresses)==2 and len(set(addresses))==2

def tasks(s,kind):
    return [v for v in s.events if v.get('subtype')==kind and v.get('task_id')]

def journal(s,operation):
    ledger=s.ledger()
    matches=[x for x in ledger if x['operation']==operation and x['phase']=='attempt']
    if len(matches)!=1:return False
    return any(x['correlation']==matches[0]['correlation'] and x['operation']=='ack' and
        x['phase']=='observation' and (operation!='selectModel' or json.loads(x['data']).get('ownerSelection')) for x in ledger)

def roster(reply,facts):
    models=reply['response']['models']
    offers=[m for m in models if m['value'].split('[')[0]==ALIAS and m['displayName']=='Gemini Neon']
    expect(len(offers)==1,'Neon offer absent or ambiguous')
    offer=offers[0]
    levels=offer['supportedEffortLevels']
    facts['neon_efforts']=levels
    expect(offer['value'].split('[')[0]==ALIAS and 'low' in levels and set(levels)<={'low','medium','high','xhigh','max'},'no unique lowest Neon effort')

def worker_case(s,prior,args,facts):
    root=s.root;work=root/'work'
    token='MINT'+secrets.token_hex(3).upper()
    cmds=['python3 -I -S -B '+name+'.py' for name in NAMES]
    granted=set()
    def permit(f):
        q=f['request'];inp=q.get('input',{});cmd=inp.get('CommandLine')
        ok=(q.get('tool_name')=='run_command' and not q.get('agent_id') and cmd in cmds and cmd not in granted
           and not set(inp)-{'CommandLine','Cwd','WaitMsBeforeAsync','toolSummary'} and
           (s.work/(inp.get('Cwd') or '.')).resolve()==s.work and bool(permits(root)))
        if ok:granted.add(cmd)
        answer(s,f,ok)
    first='Use run_command twice. In this directory start two harmless background jobs. CommandLine exactly "'+cmds[0]+'" then "'+cmds[1]+'", both WaitMsBeforeAsync 300. They finish automatically. Do not read or edit files, retry, use other tools, or wait. Reply only '+token+'.'
    owner=proc(root)
    one=send(s,first)
    try:
        end=now()+40
        while not eligible([t['task_id'] for t in tasks(s,'task_started')]):
            frame=s.receive(end)
            if frame['type']=='control_request':permit(frame)
            expect(frame.get('type')!='result' and not tasks(s,'task_notification'),'no active pair')
        rows1=timeline(root)
        facts.update(initial_planners=result_models(rows1),initial_inputs=sum(r['type']=='USER_INPUT' for r in rows1),
                     allowed_workers=len(granted),guard_active=bool(permits(root)),waiting_for_idle=False)
        expect(set(facts['initial_planners'])=={LOW} and facts['initial_inputs']==1 and len(granted)==2 and permits(root),'no pinned active pair')
        path=rootfile(root);inode=path.stat().st_ino
        native=[path.parents[2].name+'/task-'+str(r['step_index']) for r in rows1 if r['type']=='GENERIC' and r['status']=='RUNNING' and 'task id: ' in r.get('content','')]
        before=[proc(root,n) for n in NAMES]
        started=[r['task_id'] for r in tasks(s,'task_started')]
        facts.update(original_workers=len(set(before)),native_starts=len(native),matched_starts=set(native)==set(started) and eligible(started))
        expect(len(set(before))==2 and facts['matched_starts'],'two distinct active workers required')
        line=encode('model',id=fresh(),model=ALIAS)
        facts['before']=pulses(root)
        expect(min(facts['before'])>0 and all(proc(root,n)==worker for n,worker in zip(NAMES,before)),'worker exited before request')
        start=time.monotonic_ns()
        mid=json.loads(line)['request_id']
        (root/'selection-requested').touch(exist_ok=False)
        s.send(line)
        while mid not in s.responses:
            event=s.receive(start/1e9+24)
            if event['type']=='control_request':answer(s,event,False)
        reply=s.responses[mid];after=time.monotonic_ns()
        body=reply.get('response',{})
        facts.update(picker_ms=round((after-start)/1e6,2),correlated=reply['request_id']==mid,picker_ack=body.get('source')=='native_picker'
          and body.get('selected_model')=='gemini-4-neon' and body.get('effort')=='low',switch_journal=journal(s,'selectModel'),
          at_selection=pulses(root),same_at_selection=before==[proc(root,n) for n in NAMES],picker_inputs=sum(r['type']=='USER_INPUT' for r in timeline(root))-1)
        expect(reply.get('subtype')=='success' and facts['correlated'] and facts['picker_ack'] and facts['same_at_selection'] and not facts['picker_inputs'],'unverified picker')
        expect(load(root/'agy/settings.json')['model'].lower()=='gemini neon (low)' and proc(root)==owner,'settings or owner mismatch')
        status,_=s.control(s.controls['get_settings'])
        facts['picker_settings']=status.get('response',{}).get('effective',{}).get('model')==SECOND
        expect(not any(x['model']==SECOND for x in permits(root)),'unexpected model use')
        marker='No tools. Repeat only the MINT code from my first input.'
        (root/'selection').touch(exist_ok=False)
        two=send(s,marker)
        data,index=confirmed_reply(s,path,marker)
        current=result_models(data[index+1:])
        text=next((text_of(r) for r in reversed(data[index+1:]) if r['type']=='PLANNER_RESPONSE' and r.get('content')),'')
        facts.update(next_planners=current,context=token in text,initial_context=any(token in text_of(r) for r in data[:index] if r['type']=='PLANNER_RESPONSE'),
          after=pulses(root),same_after=before==[proc(root,n) for n in NAMES],same_owner=proc(root)==owner and verify_process(root,prior/'install/seatd-pipe'),
          same_conversation=path==rootfile(root) and path.stat().st_ino==inode,
          source_inputs=sum(r['type']=='USER_INPUT' for r in data),exact_inputs=[text_of(r) for r in data if r['type']=='USER_INPUT']==[first,marker])
        facts['progress']=all(a<b for a,b in zip(facts['before'],facts['after']))
    finally:
        # Natural completion is independent of the switch acknowledgement.
        with contextlib.ExitStack() as stack:
            sel=stack.enter_context(selectors.DefaultSelector())
            for name in NAMES:
                if (work/(name+'.identity')).is_file():
                    with contextlib.suppress(ValueError,ProcessLookupError):
                        pid,_=proc(root,name)
                        fd=os.pidfd_open(pid);stack.callback(os.close,fd)
                        sel.register(fd,selectors.EVENT_READ)
            while sel.get_map():
                for key,_ in sel.select():sel.unregister(key.fd)
    deadline=now()+12
    while len(tasks(s,'task_notification'))<2:s.receive(deadline)
    ended=tasks(s,'task_notification')
    facts.update(final=pulses(root),finished=sum((work/(n+'.finished')).read_text().strip()=='FINISHED' for n in NAMES),
        matched_ends=len(ended)==2 and {v['task_id'] for v in ended}==set(native) and all(v['status']=='completed' for v in ended),
        no_interrupt=not any(v['operation']=='interrupt' for v in s.ledger()),
        neon_permits=sum(v['model']==SECOND for v in permits(root)))
    (root/'interval.json').write_text(json.dumps(dict(start_ns=start,confirmed_ns=after)))
    facts.update(started_ids=[event.get('command_uuid') for event in s.events if event.get('state')=='started']==[one,two],
                 actual_planner_count=len(result_models(timeline(root))))
    expect(all(facts[k] for k in ('started_ids','picker_settings','exact_inputs','matched_starts','matched_ends','progress','same_after','same_owner','same_conversation','context','switch_journal','no_interrupt')) and
           facts['final']==[LIMIT,LIMIT] and facts['finished']==facts['source_inputs']==2 and
           current==[SECOND] and facts['neon_permits']==1,'worker or selection evidence incomplete')

def continuation(args,path,api,stages,add,prior,delta):
    # Walk past offline-only preflight failures. Never walk past a new
    # executable launch, reserved switch or any model traffic.
    while not (prior/'picker').is_dir():
        expect(not (prior/'worker-select.once').exists() and not any(v.get('phase')=='live' and not v.get('reused') for st in load(prior/'stages.json') for v in st['cases']),'unknown preflight')
        entry=load(prior/'prior.json')
        expect(entry['requested']==['worker-picker-once'],'wrong preflight')
        prior=Path(entry['directory'])
        expect(prior.parent==api.ROOT and prior.resolve()==prior,'wrong origin')
    # Only the archived run that ended before a switch is eligible.
    expect(load(prior/'end.json')['digest']=='51229b75fe64ddaf3b95be03cefdeb1a644eaabe097a38641b8ade2bde6ffc44','wrong worker setup')
    from batch_picker_readback import readback
    old,=[dict(v,stage=st['stage']) for st in load(prior/'stages.json') for v in st['cases'] if v['name']==CASE and not v.get('reused')]
    readback(old,prior)
    proof=old['facts']
    expect(proof['model_requests']==proof['neon_steps']==0 and proof['paired_lifecycle'] and proof['finished_pulses']==[72,72],'prior switch or no active interval')
    expect(not list(api.ROOT.glob('batch-*/worker-select.once')),'single parent switch already reserved')
    expect(not eligible([]) and not eligible(['a']) and not eligible(['a','a']) and eligible(['a','b']),'pair event check')
    original=Path(load(Path(load(prior/'prior.json')['directory'])/'prior.json')['directory'])
    expect(original.parent==api.ROOT and original.resolve()==original,'unexpected staged source')
    prior_build=preflight(original,args.picker_profile,delta)
    meta=load(args.roster/'roster.json')
    expect(all(LOW in meta[k]['helium'] and not meta[k]['roster_exit'] for k in ('current','isolated')),'no initial roster')
    agy=repo/'apps/pipe/src/drivers/agy'
    checks=['agy-direct-picker-window.integration.test.ts','agy-picker.policy.test.ts','agy-terminal-end.policy.test.ts','agy-terminal-input.integration.test.ts']
    code,log=api.run(path,'picker-binding',['bun','test',*[str(agy/n) for n in checks]])
    outcome=re.search(r'(\d+) pass\b',log)
    ok=not code and bool(outcome) and '0 fail' in log
    add('standard-build',[api.row('offline','Active picker binding and saved worker interval','pass' if ok else 'fail',
       'Installed SDK comparison, saved zero-switch interval, active root, isolated keyboard boundary, settings, planner label, completion and keyboard regressions.',
       facts=dict(assertions=int(outcome[1]) if outcome else 0,previous_switches=proof['model_requests']))])
    if not ok:return 1
    install=path/'install';installed=install/'seatd-pipe'
    pin=(repo/'.tool-versions').read_text().split('bun ')[1].split()[0]
    local=Path.home()/('.bun/install/cache/@oven/bun-linux-x64@'+pin+'@@@1/bin/bun')
    builder=str(local) if local.is_file() else 'bun'
    code,_=api.run(path,'build',[builder,str(repo/'scripts/build.ts'),'--out',str(install),'seatd-pipe'])
    expect(not code and installed.is_file(),'private build failed')
    prior=path
    root=path/'picker';wd=folder(root,args.picker_profile)
    install_guard(root)
    for name in NAMES:
        source=(args.picker_profile/'workspace/pulse.py').read_text().replace('pulse.identity',name+'.identity').replace('pulse.finished',name+'.finished').replace('beats.txt',name+'.txt').replace('i>=150','i>='+str(LIMIT))
        (root/'work'/(name+'.py')).write_text(source)
    facts=dict(standard=True,sdk_matched=True,binary=digest(installed))
    s=stage(Caller(None,root,fresh(),'switch'),prior,args,wd)
    (path/'worker-select.once').touch(exist_ok=False)
    state='blocked';why='Preflight interrupted'
    try:
        with s:
            ack,_=s.control(s.controls['initialize'])
            expect(ack['subtype']=='success','initialization failed')
            scoped(s,prior)
            facts['pinned']=True
            roster(ack,facts)
            print('Standard owner ready. Helium Low pinned. Neon efforts',facts['neon_efforts'],flush=True)
            state='fail'
            worker_case(s,prior,args,facts)
            # Natural completion is independent of a whole-root idle frame.
            # Closing this isolated connection after both native exits never
            # signals or interrupts the jobs.
            if s.terms:s.close()
            facts['neon_steps']=result_models(timeline(root)).count(SECOND)
            expect(facts['neon_steps']==1 and set(result_models(timeline(root)))=={LOW,SECOND},'planner count mismatch')
            state='pass';why='One SDK set_model. Native picker and next planner matched. Original workers progressed and finished in the same conversation.'
    except Exception as error:
        why='Isolated parent trial · '+(str(error) if type(error)==ValueError and re.fullmatch(r'[a-zA-Z ]{1,70}',str(error)) else type(error).__name__)
        (root/'error.log').write_text(traceback.format_exc())
    finally:
        facts['personal_files_unchanged']=prior_build['prior']==digest(INSTALL) and prior_build['launcher']==digest(LAUNCH)
        facts['ended']=getattr(s,'process',None) is not None and s.process.poll() is not None
        facts['exit']=s.process.returncode if facts['ended'] else None
        facts['switch_requests']=sum(x.get('request',{}).get('subtype')=='set_model' for x in s.sent)
        facts['assistant_models']=[x['message'].get('model') for x in s.events if x.get('type')=='assistant']
        facts['terminal_results']=len(s.terms)
        facts['neon_permits']=sum(v['model']==SECOND for v in permits(root))
        if facts['neon_permits']>1 or facts['switch_requests']>1 or facts['exit']!=0:state='fail'
        facts['guard_stops']=sum(not v['allow'] and v['hook']=='PreInvocation' for v in events(root))
        if not facts['personal_files_unchanged'] or not facts['ended']:state='fail'
        api.dump(root/'evidence.json',facts)
        add('standard-scope',[api.row('live',CASE,state,why,facts=facts,private=str(root))])
    return int(state!='pass')
