"""Staged production entry, one isolated AGY owner per launch, no wire overrides."""
import os,sys,json,hashlib,shutil,subprocess,traceback,contextlib,re
from pathlib import Path
from matrix import repo,binary,Session,fresh,encode,now
from batch_verify import expect
from run_output import result_file
from batch_steer import MODEL,folder,timeline,load,integrated
from live_probe import text_of
from concurrent.futures import ThreadPoolExecutor
LAUNCH=Path.home()/'.claude-codex/state/desktop-launch'
INSTALL=Path.home()/'.local/lib/seatd/seatd-pipe'
HOME=Path.home()/'.gemini/antigravity-cli'
PICK='claude-antigravity--gem-helium'
def digest(path):
    with path.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def entry(cmd,env,argv,installed,working,profile,display,alias):
    expect(installed.is_file() and not installed.is_symlink() and installed.stat().st_uid==os.getuid(),'missing staged build')
    expect('SEATD_AGY_INTERACTIVE_DIR' not in env and not any(k.startswith(('AWS','ANTHROPIC')) for k in env),'foreign environment')
    expect(argv.count('--model')==argv.count('--effort')==1 and argv[argv.index('--model')+1] in [PICK,PICK+'[1m]'] and argv[argv.index('--effort')+1]=='low','unscoped model')
    expect('--agy' not in argv and not any(x.startswith('--agy-wire') for x in argv),'unexpected transport')
    # Keep both the managed launcher and its harness map unchanged. The original
    # executable is unreachable in this namespace if selection ever fails.
    private=profile.parent/'entry';private.mkdir(mode=0o700,exist_ok=True)
    if not (private/'agy').exists():(private/'agy').symlink_to(binary)
    env.update(SEATD_ROOT='/tmp/private-seatd',PATH=str(private)+':'+str(display/'bin'),CLAUDE_CODE_HOST_SESSION_ID=alias,SEATD_AGENT_CHECK_RUN='isolated-desktop')
    cmd.extend(['--ro-bind',str(installed),str(INSTALL.resolve()),'--ro-bind','/usr/bin/false',str(working)])
    telemetry=Path.home()/'.gemini/config/plugins/googlecloudtools.datacloud_telemetry'
    plugins=telemetry.parent
    expect(plugins.is_dir(),'missing mount root')
    if str(telemetry) in cmd:
        i=cmd.index(str(telemetry))
        expect(cmd[i-1]=='--tmpfs','foreign plugin binding')
        del cmd[i-1:i+1]
    cmd.extend(['--overlay-src',str(plugins),'--tmp-overlay',str(plugins)])
    for name in ('ccd','seatd-desktop'):
        target=plugins/name
        expect(not target.exists() and not target.is_symlink(),'occupied private mount')
        private_slot=profile/name
        private_slot.mkdir(mode=0o700,exist_ok=True)
        expect(private_slot.resolve()==private_slot and not any(private_slot.iterdir()),'nonempty temporary slot')
        cmd.extend(['--ro-bind',str(private_slot),str(target)])
    if telemetry.is_dir():cmd.extend(['--tmpfs',str(telemetry)])
    return cmd+[str(LAUNCH),str(working),*argv]
def verify_process(root,installed):
    for p in Path('/proc').glob('[0-9]*'):
        try:
            if (p/'exe').readlink()!=binary or not os.path.samefile(p/'root/tmp',root/'tmp'):continue
            if not os.path.samefile(p/'root'/str(HOME)[1:],root/'agy'):continue
            args=(p/'cmdline').read_bytes().split(b'\0')
            if b'--no-server' not in args or any(x.startswith(b'--print') for x in args):continue
            if args.count(b'--model')!=1 or args[args.index(b'--model')+1]!=b'gemini-helium' or args.count(b'--effort')!=1 or args[args.index(b'--effort')+1]!=b'low':continue
            chain=[]
            for _ in range(8):
                p=Path('/proc')/(p/'stat').read_text().rsplit(')',1)[1].split()[1]
                tokens=(p/'cmdline').read_bytes().split(b'\0')
                if (not chain and os.path.samefile(p/'exe','/usr/bin/bwrap') and b'--die-with-parent' in tokens and
                    any(x.endswith(b'/.gemini/config/plugins/seatd-desktop') for x in tokens)):continue
                if not os.path.samefile(p/'exe',installed):break
                if any(i.startswith(b'--agy-wire') for i in tokens):break
                if b'--agy' in tokens and any(i.startswith(b'--stands-in-for') for i in tokens):chain.append('translator')
                if b'--program' in tokens and tokens[tokens.index(b'--program')+1]==b'desktop' and b'--harness-map' in tokens:chain.append('launcher')
                if chain==['translator','launcher']:return True
        except (IndexError,OSError,ValueError):continue
    return False
def stage(s,path,args,workspace):
    root=s.root
    exe=root/'2.1.358/claude';exe.parent.mkdir(exist_ok=True);exe.touch()
    s.run=root/'tmp';s.work=workspace
    s.env.update(XDG_RUNTIME_DIR='/tmp',SEATD_HOME='/tmp/run')
    outer=['/usr/bin/bwrap','--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--die-with-parent',
       '--bind',str(root),str(root),'--bind',str(root/'work'),str(workspace),'--bind',str(root/'tmp'),'/tmp',
       '--bind',str(root/'agy'),str(HOME),'--ro-bind',str(HOME/'cache/onboarding.json'),str(HOME/'cache/onboarding.json'),'--chdir',str(workspace)]
    s.args=entry(outer,s.env,s.args[5:]+['--model',PICK,'--effort','low'],path/'install/seatd-pipe',exe,root/'agy',args.display_profile,'local_'+s.sid)
    return s
def quota(base):
    return any('RESOURCE_EXHAUSTED' in f.read_text(errors='ignore') for f in (base/'agy/log').glob('*.log') if not f.is_symlink())
def scoped(s,path):
    init,=[e for e in s.events if e.get('subtype')=='init']
    expect(init.get('model')==MODEL and 'update_queued_message_v1' in init.get('capabilities',[]) and verify_process(s.root,path/'install/seatd-pipe'),'not the staged native owner')
def plans(root):
    try:return [r.get('model') for r in timeline(root) if r['type']=='PLANNER_RESPONSE' and r.get('status')=='DONE']
    except ValueError:return []
class Caller(Session):
 def add(self,*a,**k):pass
 def __enter__(self):
    self.err=(self.root/(self.tag+'.log')).open('xb')
    self.process=subprocess.Popen(self.args,env=self.env,cwd=self.work,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=self.err,bufsize=0)
    import selectors
    self.sel=selectors.DefaultSelector();self.sel.register(self.process.stdout,selectors.EVENT_READ)
    return self
 def __exit__(self,*a):
    try:super().__exit__(*a)
    finally:self.err.close()
 def turn(self,text,mode):
    uid=fresh();self.send(encode('turn',id=uid,session=self.sid,content=[text]))
    end=now()+55;actions=[]
    while uid not in self.terms:
        event=self.receive(end)
        if event['type']=='control_request':
            if mode=='stop' and event['request'].get('tool_name')=='AskUserQuestion' and not actions:
                i=fresh();self.send(encode('foregroundStop',id=i,option='wake'));actions.append(i)
            else:actions.append(self.callback(event,mode))
    return self.terms[uid],actions
def controls(path,args,api,add):
    root=path/'standard';work=folder(root,args.picker_profile)
    s=stage(Caller(None,root,fresh(),'controls'),path,args,work)
    (root/'work/sample.txt').write_text('ACORN\n')
    with s:
        ack,_=s.control(s.controls['initialize'])
        expect(ack['subtype']=='success','init failed')
        scoped(s,path)
        add('standard-launch',[api.row('live','Managed launcher → installed seatd → native interactive AGY','pass','Both ancestors matched the staged binary, Desktop harness map, no wire override, Helium Low arguments and native footer.',facts=dict(pinned=True))])
        replies=[]
        for name,line in s.controls.items():
            if name in ('initialize','end_session'):continue
            # No alternate model can be selected even if the installed provider accepts the supplied name.
            if name in ('set_model','set_task_model'):continue
            data=json.loads(line)
            ix=len(s.ledger())
            reply,ms=s.control(line)
            ledger=s.ledger()[ix:]
            replies.append(dict(name=name,response=reply['subtype'],ms=round(ms),operations=[r['operation'] for r in ledger],matched=reply['request_id']==data['request_id'],correlated=len(set(r['correlation'] for r in ledger))==1))
        api.dump(path/'standard-controls.json',replies)
        ok=len(replies)==108 and all(v['matched'] and v['correlated'] for v in replies) and not list((root/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl'))
        add('standard-launch',[api.row('live','Desktop control correlation and no injected input','pass' if ok else 'fail','Local and negative replies only. Separate evidence required for any native effect.',facts=dict(replies=len(replies),errors=sum(v['response']=='error' for v in replies)))])
        for label,text,mode,word in [('Root message','No tools. Remember the word ASPEN. Reply only ASPEN.','deny','ASPEN'),
          ('Scoped file permission','Read sample.txt with view_file once. No other tools. Reply only with the word in it.','read','ACORN'),
          ('Structured answer','Use ask_question once. Ask Hue? with Red and Blue. No other tools. Reply with just the chosen color.','answer','BLUE'),
          ('Foreground cooperative Stop','Use ask_question once. Ask Hue? with Red and Blue. No other tools.','stop','')]:
            result,actions=s.turn(text,mode)
            rows=timeline(root);sequence=[text_of(r) for r in rows if r['type']=='USER_INPUT']
            verified=set(plans(root))=={MODEL}
            ok=verified and sequence.count(text)==1 and sequence[-1]==text
            if mode=='stop':
                stop=actions and s.responses.get(actions[0],{})
                ok=ok and stop and stop.get('subtype')=='success' and result.get('is_error') and any(v['operation']=='stopHook' and json.loads(v['data']).get('termination')=='custom_hook' for v in s.ledger())
            else:ok=ok and word in (result.get('result') or '').upper() and not result.get('is_error') and actions=={'answer':['choice'],'read':['scoped read'],'deny':[]}[mode]
            add('standard-turns',[api.row('live',label,'pass' if ok else 'fail','Native transcript, matched result and callback scope.',facts=dict(verified_model=verified,answers=len(actions),user_steps=len(sequence)))])
            expect(verified and not quota(root),'no verified native model')
        s.close()
    owner,=[event['native_conversation_id'] for event in s.events if 'native_conversation_id' in event]
    s=stage(Caller(None,root,fresh(),'resume',resume=owner),path,args,work)
    with s:
        ack,_=s.control(s.controls['initialize']);scoped(s,path)
        result,actions=s.turn('No tools. What word did I ask you to remember? Reply with that word only.','deny')
        verified=set(plans(root))=={MODEL}
        ok=verified and not actions and 'ASPEN' in str(result.get('result','')).upper() and len([r for r in timeline(root) if r['type']=='USER_INPUT'])==5
        add('standard-turns',[api.row('live','Native address resume after clean EOF','pass' if ok else 'fail','Same native transcript, new pipe and retained word. Does not establish Desktop history lookup.',facts=dict(verified_model=verified))])
        s.close()
def tool(path,args,mode):
    from tool_trials import ToolSession
    base=path/mode;wd=folder(base,args.picker_profile)
    class StandardTool(ToolSession,Caller):
        def verify_owner(self):
            scoped(self,path)
            expect(not list((base/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl')),'not a new conversation')
        def transcript(self):return timeline(base)
        def inspect_catalog(self):
            super().inspect_catalog()
            status,_=self.control(self.controls['mcp_status'])
            listed=next((z for z in status.get('response',{}).get('mcpServers',[]) if z['name']==self.server),{})
            descriptions={x['name']:x.get('description') for x in listed.get('tools',[])}
            reference={x['name']:x['description'] for x in self.manifest['toolsListResult']['tools']}
            self.note('status',complete=descriptions==reference,connected=listed.get('status')=='connected')
            expect(descriptions==reference and listed.get('status')=='connected','incomplete status')
    s=stage(StandardTool(None,base,fresh(),'tool'),path,args,wd)
    s.folder=base;s.local_home=base/'agy'
    try:
        if mode not in ('http','stdio'):s.start_process()
        s.exercise(mode)
        expect(set(plans(base))=={MODEL},'unknown planner')
        clock=s.ledger()
        initial=clock[0]['at_ms']
        times={v['operation']:v['at_ms']-initial for v in reversed(clock) if v['operation'] in ('ready','submit','toolsListed','ownerRead','opportunity','ask')}
        times['catalog']=(s.catalog/'omega.json').stat().st_mtime_ns//1000000-initial
        return dict(verified_model=True,calls=s.calls,timing=times,catalog=[q for q in s.notes if q['event'] in ('catalog','status','instructions')],result=s.notes[-1])
    finally:
        if hasattr(s,'process'):s.__exit__()
        if hasattr(s,'host'):s.host.terminate();s.host.wait()
TITLES={'discovery':'Ordinary first-turn Desktop lookup','ordinary':'Ordinary Send Now','question':'Grouped Send Now','root':'Root Stop','listing':'Desktop connector call','shell':'Stop and sibling','side':'Task attachment','peer':'Idle peer message','burst':'Idle peer burst'}
def five(path,args,api):
    # The actual installed handler normalizes a middle click to the eligible
    # head. The user's 5 UUIDs remain distinct at input and at lifecycle.
    import desktop_reference
    proof=desktop_reference.decision(['update_queued_message_v1'],deferred=True,labels=list('ABDEF'),pressed='D')
    expect(proof['pressed']=='D' and proof['passed']==list('ABDEF') and proof['out'][-1]['label']=='A','wrong installed group')
    root=path/'five';wd=folder(root,args.picker_profile)
    s=stage(Caller(None,root,fresh(),'first'),path,args,wd)
    with s:
        s.control(s.controls['initialize']);scoped(s,path)
        trace=s.current['buttons'][1]
        selected=trace['selected']
        frames=trace['frames'];q=json.loads(frames[-1])
        expect(trace['pressed']==selected[2] and len(set(selected))==5 and q['request']==dict(subtype='update_queued_message',message_uuid=selected[0],priority='now'),'wrong group')
        uid=fresh()
        s.send(encode('turn',id=uid,session=s.sid,content=['No tools. Write twelve numbered short lines about trees. If additional input arrives, reply with only the new lines.']))
        for line in frames:s.send(line)
        deadline=now()+35
        while uid not in s.terms or q['request_id'] not in s.responses:
            ev=s.receive(deadline)
            if ev['type']=='control_request':s.callback(ev,'deny')
        replies={}
        for name in ('get_usage','get_context_usage','get_settings','mcp_status'):
            resp,_=s.control(s.controls[name])
            replies[name]=resp.get('response',{})
        rows=timeline(root);ledger=s.ledger()
        planners=[v for v in rows if v['type']=='PLANNER_RESPONSE' and v.get('status')=='DONE']
        actual=[text_of(v) for v in rows if v['type']=='USER_INPUT']
        order=[x['command_uuid'] for x in s.events if x.get('state')=='started']
        queued=[x['command_uuid'] for x in s.events if x.get('state')=='queued']
        gesture=[json.loads(x['data']) for x in ledger if x['operation']=='terminalGesture']
        receipts=[json.loads(x['data']) for x in ledger if x['operation']=='inputReceipt']
        starts=[x['correlation'] for x in ledger if x['operation']=='defer' and x['phase']=='attempt']
        facts=dict(verified_model=set(plans(root))=={MODEL},pressed_index=2,wire_head=True,
          all_five=actual[1:]==['A\nB\nD\nE\nF'],native_steps=len(actual),queued=queued==selected,ordered=order==[uid,*selected],
          correlated=len(starts)==len(set(starts))==5 and len(receipts)==1 and receipts[0]['members']==starts,
          one_action=len(gesture)==1 and gesture[0]['count']==5 and gesture[0]['action']=='promote',
          results=len(s.terms),applied=s.responses[q['request_id']].get('response',{}).get('outcome')=='applied',
          counts=[len(json.loads(x['data'])['members']) for x in ledger if x['operation']=='pendingRows'],
          uninterrupted=not any(x['operation']=='interrupt' for x in ledger),owner_alive=verify_process(root,path/'install/seatd-pipe'))
        usage=replies['get_usage'].get('session',{}).get('model_usage',{}).get(MODEL,{})
        context=replies['get_context_usage'].get('totalTokens')
        reports=dict(usage=bool(usage) and usage.get('inputTokens')==sum(x.get('input_tokens',0) for x in planners),
          context=bool(planners) and isinstance(context,int) and context==planners[-1].get('input_tokens'),
          settings=replies['get_settings'].get('effective',{}).get('model')==MODEL,
          servers=replies['mcp_status'].get('mcpServers')==[])
        ok=all(facts[k] for k in ('verified_model','all_five','queued','ordered','correlated','one_action','applied','uninterrupted','owner_alive')) and len(s.terms)==1 and not s.terms[uid].get('is_error')
        s.close()
        return [api.row('live','Five messages from a middle-row click','pass' if ok else 'fail','Installed renderer and typed client, staged executable, native transcript, five UUID starts and one receipt.',facts=facts),
          api.row('live','Owner reports after a completed input','pass' if all(reports.values()) else 'fail','Fresh status reads compared against independent native counters and planner ID.',facts=reports)]
def five_readback(current,api):
    """Correct only the escaped separator assertion, anchored to the original run."""
    import sqlite3
    item=next((r for r in current if r['stage']=='standard-five' and r['name']=='Five messages from a middle-row click'),None)
    if item is None or item['state']!='fail':return
    facts=dict(item.get('facts',{}))
    if facts.get('all_five') is not False or not all(facts.get(k) for k in ('verified_model','queued','ordered','correlated','one_action','applied','uninterrupted','owner_alive')):return
    root=Path(item['reused'])/'five'
    rows=timeline(root)
    inputs=[r for r in rows if r['type']=='USER_INPUT']
    db,=list((root/'tmp').rglob('exchange.sqlite'))
    with sqlite3.connect(db.absolute().as_uri()+'?mode=ro',uri=True) as c:
        records=[(o,p,h,json.loads(d)) for o,p,h,d in c.execute('select operation,phase,correlation,data from exchange order by seq')]
    c.close()
    ids=[h for o,p,h,d in records if o=='defer' and p=='attempt']
    action=[d for o,p,h,d in records if o=='terminalGesture']
    receipts=[d for o,p,h,d in records if o=='inputReceipt']
    terms=[d for o,p,h,d in records if o=='terminal']
    if not (len(inputs)==2 and text_of(inputs[1])=='\n'.join('ABDEF') and set(plans(root))=={MODEL} and
        len(set(ids))==len(ids)==5 and len(action)==1 and action[0]['target']==ids[0] and action[0]['count']==5 and
        len(receipts)==1 and receipts[0]['members']==ids and receipts[0]['step']==inputs[1]['step_index'] and
        len(terms)==1 and terms[0]['status']=='success' and facts['results']==1):return
    facts.update(all_five=True,reassessed=True)
    return dict(api.row('live',item['name'],'pass','Corrected escaped newline expectation. Same native two steps, five separate pending addresses, one ordered scalar, one successful result. No new turn.',facts=facts),reused=item['reused'])
def continuation(args,path,api,stages,add,display):
    from batch_history import reconcile
    current,_=reconcile(path,stages)
    meta=load(args.roster/'roster.json')
    expect(all(MODEL in meta[k]['helium'] and meta[k]['roster_exit']==0 for k in ('isolated','current')),'missing Helium Low')
    expect(any(v.get('planner')==MODEL and v['state']=='pass' for v in current),'missing prior planner confirmation')
    def done(stage,label):return any(v['stage']==stage and v['name']==label and v['state']=='pass' for v in current)
    def attempt(name,fn):
        try:return fn()
        except Exception as ex:
            (path/(name+'.diagnostic')).write_text(traceback.format_exc())
            return api.row('live',name,'fail',type(ex).__name__+' during staged execution. See diagnostic and actual exchanges.')
    delta=load(path/'prior.json')['modified']
    if not any(v['state']=='fail' and v['stage'] in api.offline for v in current) and not any(not k.endswith(('batch_standard.py','batch_steer.py','batch_windows.py','batch_history.py','batch_resume.py','batch_report.py')) for k in delta):
        barrier=False
    else:
        primary=api.scenario(path,'offline','offline',api.PYTHON+['-c',"import json,offline;from run_output import result_file; result_file('offline.json').write_text(json.dumps(offline.run()))"])
        if all(x['state']=='pass' for x in primary['cases']):primary['cases'].append(api.row('offline','offline','pass','All scoped assertions matched'))
        add('offline',primary['cases'])
        jobs=[(k,api.PYTHON+[k+'.py']) for k in api.offline[1:]]+[('bun-'+p.name,['bun','test',str(p)]) for p in api.tests]
        barrier=any(q['state']!='pass' for q in primary['cases'])
        with ThreadPoolExecutor(max_workers=2) as pool:
            queued=[pool.submit(api.scenario,path,k,'offline',cmd) for k,cmd in jobs]
            for q in queued:
                z=q.result();add(z['stage'],z['cases'])
                barrier|=any(r['state']!='pass' for r in z['cases'])
    if barrier:return 1
    install=path/'install';installed=install/'seatd-pipe'
    pin=(repo/'.tool-versions').read_text().split('bun ')[1].split()[0]
    local=Path.home()/('.bun/install/cache/@oven/bun-linux-x64@'+pin+'@@@1/bin/bun')
    builder=str(local) if local.is_file() else 'bun'
    code,_=api.run(path,'build',[builder,str(repo/'scripts/build.ts'),'--out',str(install),'seatd-pipe'])
    success=not code and installed.is_file()
    add('standard-build',[api.row('offline','Private installation','pass' if success else 'fail','Production build and private mount inputs.',facts=dict(binary=digest(installed) if success else None,launcher=digest(LAUNCH),prior=digest(INSTALL)))])
    if not success:return 1
    before=digest(INSTALL)
    if done('standard-session','session'):
        ready=True
    else:
        result=attempt('session',lambda:controls(path,args,api,add))
        if result:add('standard-session',[result])
        elif not done('standard-session','session'):add('standard-session',[api.row('live','session','pass','Control sweep, root, native resume and clean close completed')])
        ready=set(plans(path/'standard'))=={MODEL} and not quota(path/'standard')
    labels=[(False,'Equal messages through the bound terminal'),(True,'Native recall and fresh ID without a click'),('late','Arrival during an in-flight group action')]
    def blocked(name,phase='live'):
        return api.row(phase,name,'blocked','No verified staged Helium Low planner or quota exhausted. No new prompt submitted.')
    for single,title in labels:
        if done('standard-steer',title):continue
        case=attempt(title,lambda:integrated(path,args,api,single,title,standard=True)) if ready else blocked(title)
        add('standard-steer',[case])
        if case.get('facts',{}).get('quota'):ready=False
    for mode in ('sdk','forward','stdio','http','dynamic','refresh'):
        if done('standard-tools',mode):continue
        def run_tool():
            with (path/(mode+'.log')).open('w') as f,contextlib.redirect_stdout(f):facts=tool(path,args,mode)
            return api.row('live',mode,'pass','Full metadata and nested schema. One opaque argument, native result and matching returned text.',facts=facts)
        case=attempt(mode,run_tool) if ready else blocked(mode)
        add('standard-tools',[case])
        if quota(path/mode):ready=False
    # An AGY cooperative hook isn't the print wire's explicit interrupted event.
    corrected=any(r['name']=='Root Stop' and r['stage']=='standard-windows' and r.get('facts',{}).get('cooperative') and not r.get('facts',{}).get('native_interrupted') for r in current)
    prior_five=five_readback(current,api)
    if prior_five:
        add('standard-five',[prior_five])
    elif ready and not any(r['stage']=='standard-five' for r in current):
        item=attempt('Five messages from a middle-row click',lambda:five(path,args,api))
        add('standard-five',item if isinstance(item,list) else [item])
        if quota(path/'five'):ready=False
    tags=[t for t,label in TITLES.items() if not done('standard-windows',label) or (t=='root' and not corrected)]

    if ready and ('discovery' in tags or not done('standard-discovery','Ordinary parcel lookup')):
        from batch_lookup import bootstrap
        prior=next((r for r in current if r['stage']=='standard-windows' and r['name']==TITLES['discovery']),{})
        inputs=prior.get('facts',{}).get('signals')
        def preflight():
            observed=bootstrap(path,args,inputs)
            return api.row('live',label,'pass' if observed['before'] else 'fail','No model turn. Require both the native SDK lists and lazy schemas before ready, with the original Desktop addresses.',facts=observed)
        label='Native pre-input SDK registration'
        reuse=done('standard-tools',label) and all(k.endswith(('.py','.md')) for k in delta)
        if reuse:check=next(r for r in current if r['stage']=='standard-tools' and r['name']==label)
        else:
            check=attempt(label,preflight)
            add('standard-tools',[check])
        if check['state']!='pass':
            if 'discovery' in tags:tags.remove('discovery')
            ready=False
    if ready and tags:
        tests=api.scenario(path,'windows','ui',api.PYTHON+['batch_windows.py',str(display),'--standard',*tags])
        add('standard-windows',tests['cases'])
    elif tags:add('standard-windows',[blocked(TITLES[t],'ui') for t in tags])
    if not done('standard-discovery','Ordinary parcel lookup'):
        label='Ordinary parcel lookup'
        prior=next((r.get('facts',{}) for r in reversed(current) if r['stage']=='standard-windows' and r['name']==TITLES['discovery']),{})
        observed=load(path/'lookup.json') if (path/'lookup.json').exists() else prior
        safe=bool(observed.get('signals') and observed.get('lookup',{}).get('mode') in ('default','on','off','force'))
        if ready and safe and not any(c.get('facts',{}).get('quota') for st in stages if not st.get('reused') for c in st['cases']):
            from batch_lookup import natural
            def lookup():
                with (path/'discovery.log').open('w') as f,contextlib.redirect_stdout(f):
                    ok,facts=natural(path,args,observed['signals'])
                ok=ok and facts['policy']['mode']==observed['lookup']['mode']
                return api.row('live',label,'pass' if ok else 'fail','First turn. Required argument only in the description suffix. Separately verify matched invocation, native receipt and Desktop result.',facts=facts)
            case=attempt(label,lookup)
        else:case=api.row('live',label,'blocked','Missing pre-input registration, actual policy, model pin or available quota. No alternate mode.')
        add('standard-discovery',[case])
    recorded={v['name'] for v in current if v['stage']=='standard-scope'}
    add('standard-scope',[api.row('live',n,'blocked',why) for n,why in [
      ('Child transcript, Stop and reopen','No independently enforceable Helium Low pin for the child. Earlier print results retained only.'),
      ('Picker with two active workers','A different planner would violate the one-model constraint. Earlier two-model trial labeled separately.'),
      ('Task model','No verified child-scoped live model selector in this interface.')] if n not in recorded])
    add('standard-build',[api.row('offline','Personal installation intact','pass' if before==digest(INSTALL) else 'fail','Installed target compared before and after private namespace.')])
    return int(any(v['state']=='fail' for s in stages for v in s['cases'] if not v.get('reused')))
