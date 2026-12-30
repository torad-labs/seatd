"""Only the coordinated continuation can start these test-owned native processes."""
import json,os,shutil,subprocess,sys,traceback
from pathlib import Path
from matrix import repo,here,binary
from batch_verify import expect
from live_probe import text_of
MODEL='gemini-helium-low'
def load(p):return json.loads(p.read_bytes())
def folder(base,profile):
    workspace=(profile/'workspace').resolve()
    expect(profile.parent==base.parents[1] and profile.name.startswith('stop-') and not profile.stat().st_mode&0o077,'private profile')
    expect(workspace.name.startswith('.seatd-picker-') and workspace.parent==Path.home()/'Documents/dev' and workspace.stat().st_uid==os.getuid(),'wrong workspace')
    expect(load(profile/'agy/settings.json').get('trustedWorkspaces')==[str(workspace)],'no approved project')
    base.mkdir(parents=True,mode=0o700)
    for n in ('work','agy','agy/brain','tmp'):(base/n).mkdir(mode=0o700)
    (base/'agy/settings.json').write_text(json.dumps(dict(model='Gemini Helium (Low)',trustedWorkspaces=[str(workspace)])))
    return workspace
def timeline(base):
    paths=list((base/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl'))
    expect(len(paths)==1,'no unique conversation')
    return [json.loads(line) for line in paths[0].read_bytes().splitlines() if line.endswith(b'}')]
def reference(path,args,api):
    base=path/'native'
    work=folder(base,args.picker_profile)
    env={k:os.environ[k] for k in ('HOME','USER','DBUS_SESSION_BUS_ADDRESS','LANG','SEATD_BATCH_RESULTS','PATH') if k in os.environ}
    name='Native empty-editor promotion'
    with (path/'reference.log').open('xb') as out:
        r=subprocess.run([shutil.which('bun'),str(here/'native-queue.ts'),str(base),str(binary),str(work),str(args.display_profile/'bin')],cwd=here,env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=out)
    events=[json.loads(l)['event'] for l in (base/'gestures.jsonl').read_bytes().splitlines()] if (base/'gestures.jsonl').exists() else []
    facts=dict(pin='pinned' in events,requests=events.count('next1')+events.count('next2'),presses=events.count('native_now'))
    if r.returncode or not facts['pin']:return api.row('live',name,'blocked','No verified native editor and Helium Low footer',facts=facts)
    rows=timeline(base)
    models=[r.get('model') for r in rows if r['type']=='PLANNER_RESPONSE' and r['status']=='DONE']
    inputs=[text_of(r) for r in rows if r['type']=='USER_INPUT' and r['status']=='DONE']
    facts.update(verified_model=bool(models) and set(models)=={MODEL},inputs=len(inputs),combined=inputs[1:]==['Include MAPLE.\nInclude WILLOW.'],steps=[r['type'] for r in rows])
    ok=facts['verified_model'] and facts['combined'] and facts['presses']==1
    return api.row('live',name,'pass' if ok else 'fail','Native PTY gesture and independent AGY transcript. One fresh, isolated owner.',facts=facts)
def continuation(args,path,api,stages,add,display):
    from batch_history import reconcile
    current,_=reconcile(path,stages)
    meta=load(args.roster/'roster.json')
    expect(all(MODEL in meta[k]['helium'] and meta[k]['roster_exit']==0 for k in ('isolated','current')) and any(v.get('planner')==MODEL and v['state']=='pass' for v in current),'missing verified Helium Low')
    def done(label):return any(v['name']==label and v['state']=='pass' for v in current)
    if not done('Native empty-editor promotion'):
        try:check=reference(path,args,api)
        except Exception as e:
            (path/'reference.diagnostic').write_text(traceback.format_exc())
            check=api.row('live','Native empty-editor promotion','blocked',type(e).__name__+' reading native reference')
        add('native-steer',[check])
        if check['state']!='pass':return 1
    def offline():
        import desktop_reference as ref
        from matrix_inputs import deck
        proof=ref.decision(['update_queued_message_v1'],deferred=True,equal=True)
        trace=group(deck())
        lines=list(map(json.loads,trace['frames']))
        expect([f['type'] for f in proof['out']]==['user','user','update_queued_message'] and
            [f.get('priority') for f in proof['out']]==['next','next','now'] and proof['out'][-1]['label']=='A','installed update decision')
        expect([f.get('priority') for f in lines[:-1]]==['next','next'] and
               lines[2]['request']==dict(subtype='update_queued_message',message_uuid=lines[0]['uuid'],priority='now') and
               lines[0]['uuid']!=lines[1]['uuid'] and lines[0]['message']==lines[1]['message'],'mock shape')
    fresh=load(path/'start.json')['project']
    old=load(Path(args.resume_from)/'end.json')['project']
    unchanged=lambda names:all(fresh.get(k)==old.get(k) for k in fresh.keys()|old.keys() if any(k.endswith(s) for s in names))
    proven=done('Installed priority-now projection') and unchanged(['desktop_reference.py','desktop-client.ts','_desktop-steering.ts'])
    try:
        if not proven:offline()
    except Exception as e:
        (path/'oracle.diagnostic').write_text(traceback.format_exc())
        add('steer-source',[api.row('offline','Installed priority-now projection','fail',type(e).__name__+' in native oracle')]);return 1
    if not proven:add('steer-source',[api.row('offline','Installed priority-now projection','pass','Installed renderer, manager, SDK and typed Desktop mock')])
    if not (done('Installed row button normalization') and unchanged(['desktop_reference.py','desktop-client.ts','_desktop-steering.ts','batch_steer.py'])):
        try:
            import desktop_reference as ref
            from matrix_inputs import deck
            data=deck()
            labels=list("ABDEF")
            results=[]
            for pos,test in zip((0,2,4),data['buttons'],strict=True):
                proof=ref.decision(['update_queued_message_v1'],deferred=True,labels=labels,pressed=labels[pos])
                frames=[json.loads(k) for k in test['frames']]
                expect(proof['pressed']==labels[pos] and proof['selected']==proof['snapshot']==proof['passed']==labels,'lost click scope')
                expect(proof['out'][-1]['type']=='update_queued_message' and proof['out'][-1]['label']==labels[0] and proof['out'][-1]['priority']=='now' and
                    [v['label'] for v in proof['out'][:-1]]==labels and test['selected'][pos]==test['pressed'] and
                    [k['uuid'] for k in frames[:-1]]==test['selected'] and frames[-1]['request']==dict(subtype='update_queued_message',priority='now',message_uuid=test['selected'][0]),'target mismatch')
                results.append(dict(clicked=pos,default=labels.index(proof['defaultRow']),size=len(labels),wire_head=0))
            prior=ref.decision(['update_queued_message_v1'],deferred=True,labels=['A','B'],pressed='B',accepted=True)
            expect(prior['passed']==['B'] and prior['out'][-1]['label']=='B','accepted prefix')
            add('steer-source',[api.row('offline','Installed row button normalization','pass','Installed click handler, together forwarding, LV group branch and SDK. Controlled row invocation, no claim all three buttons render.',facts=dict(buttons=results,accepted_prefix=True))])
        except Exception as ex:
            (path/'row.diagnostic').write_text(traceback.format_exc())
            add('steer-source',[api.row('offline','Installed row button normalization','fail',type(ex).__name__+' in group projection')]);return 1
    agy=repo/'apps/pipe/src/drivers/agy'
    barrier=False
    cases=['agy-terminal-input.integration.test.ts','agy-terminal-end.policy.test.ts','agy-steer-transfer.service.integration.test.ts',
      'agy-direct-desktop-click.integration.test.ts','agy-direct-peer-next.integration.test.ts','agy-direct-withdraw.integration.test.ts',
      'agy-direct-hooks.service.integration.test.ts','desktop-offline.adapter.integration.test.ts','desktop-operations.policy.integration.test.ts','exchange.sqlite.integration.test.ts']
    for name in cases:
        stage='bun-'+name
        file=(agy.parents[1]/'adapters/sqlite' if name.startswith('exchange.') else agy.parents[1]/'translators' if name.startswith('desktop-operations.') else agy)/name
        previous=[x for x in stages if x['stage']==stage and any(r['state']!='skipped' for r in x['cases'])]
        dependencies=[name,'operation.types.ts','desktop-operations.service.ts','desktop-operations.policy.ts','exchange.sqlite.ts','operation-binding.service.ts','desktop-wire.policy.ts','_desktop-steering.ts']
        if 'terminal' in name:dependencies+=['agy-terminal-input.service.ts','agy-terminal-end.policy.ts','agy-interactive.adapter.ts']
        else:dependencies+=['agy-steer-transfer.service.ts','agy-direct.adapter.ts','agy-direct-output.adapter.ts','agy-direct-hooks.service.ts']
        if previous and previous[-1]['cases'] and all(x['state']=='pass' for x in previous[-1]['cases']) and unchanged(dependencies):continue
        tests=api.scenario(path,stage,'offline',['bun','test',str(file)])
        add(stage,tests['cases'])
        barrier |= any(x['state']!='pass' for x in tests['cases'])
    if barrier:return 1
    retired=[]
    for r in current:
        if r['state']!='pass':continue
        if (r['stage']=='recheck' and r['name'] in ('Two messages','Equal independent IDs','Five held messages','combined') or
            r['stage']=='edges' and r['name'] in ('No question','Open question','visible') or
            r['name'].startswith(('one question and one invocation transfer the complete','only the exact unsent hook transfer'))):
            retired.append(r)
    for r in retired:
        add(r['stage'],[api.row(r['phase'],r['name'],'skipped','Historical hook-buffer result retired. Print has no native delayed group control. See separate PTY cases.')])
    failed=False
    for single,title in [(False,'Equal messages through the bound terminal'),(True,'Native recall and fresh ID without a click'),('late','Arrival during an in-flight group action')]:
        if any(v['name']==title and v['state']=='pass' and v.get('facts',{}).get('current_rows') for v in current):continue
        # Recover only the captured binding/transcript checks from a failed
        # reducer. Do not re-spend a completed turn or infer unsaved UI replies.
        prior=Path(args.resume_from)
        if not single and (prior/'terminal-False.diagnostic').exists() and "correlate.<locals>.<lambda>()" in (prior/'terminal-False.diagnostic').read_text():
            import sqlite3
            db,=(prior/'pipe/tmp').glob('seatd-exchange-*/exchange.sqlite')
            with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True) as cx:
                cx.row_factory=sqlite3.Row
                ledger=[dict(v) for v in cx.execute('select * from exchange order by seq')]
            facts=correlate(ledger)
            events=timeline(prior/'pipe')
            plans=[v['model'] for v in events if v['type']=='PLANNER_RESPONSE' and v['status']=='DONE']
            values=[text_of(v) for v in events if v['type']=='USER_INPUT' and v['status']=='DONE']
            click,=[v['correlation'] for v in ledger if v['operation']=='queueUpdate' and v['phase']=='attempt']
            facts.update(combined=values[1:]==['A\nA'],verified_model=bool(plans) and set(plans)=={MODEL},readback=True,
              matched_response=[json.loads(v['data']).get('outcome') for v in ledger if v['operation']=='ack' and v['correlation']==click]==['applied'],
              terminal=[json.loads(v['data']).get('status') for v in ledger if v['operation']=='terminal']==['success'])
            ok=all(facts[k] for k in ('correlated','combined','verified_model','matched_response','terminal'))
            check=api.row('live',title,'pass' if ok else 'fail','Recovered original SQLite and transcript after reducer error. Two UUIDs and one step. No raw Desktop frames retained or stale control sent here.',facts=facts)
            check['reused']=str(prior)
            add('interactive-steer',[check])
            if not ok:return 1
            continue
        try:result=integrated(path,args,api,single,title)
        except Exception as ex:
            (path/('terminal-'+str(single)+'.diagnostic')).write_text(traceback.format_exc())
            result=api.row('live',title,'fail',type(ex).__name__+' at terminal address')
        add('interactive-steer',[result])
        if result['state']!='pass':
            failed=True
            if not result.get('facts',{}).get('verified_model'):return 1
        if result.get('facts',{}).get('quota'):return 1
    tags=[t for t,title in [('ordinary','Ordinary Send Now'),('question','Grouped Send Now')] if not any(v['mode']=='ui · PTY' and v['name']==title and v['state']=='pass' for v in current)]
    if tags:
        test=api.scenario(path,'windows','ui',api.PYTHON+['batch_windows.py',str(display),'--terminal',*tags])
        for case in test['cases']:case.setdefault('facts',{})['transport']='pty'
        add('windows',test['cases'])
        if any(x['state']!='pass' for x in test['cases']):return 1
    return int(failed)
def group(data):
    return next(c for c in data['clicks'] if c['config']==dict(mode='deferred',capability=True,equal=True,accepted=False,late=False,removable=False))
def integrated(path,args,api,single,label,standard=False):
    from matrix import Session,encode,fresh,now
    import threading,selectors
    late=single=='late'
    single=single is True
    root=path/('late' if late else 'recall' if single else 'pipe')
    workspace=folder(root,args.picker_profile)
    sid=fresh()
    s=Session(None,root,sid,'wire')
    s.work=workspace
    if standard:
        from batch_standard import stage,scoped
        stage(s,path,args,workspace)
    else:
        s.args=[x.replace('--agy-wire=direct','--agy-wire=interactive') for x in s.args]+['--model','claude-antigravity--gem-helium','--effort','low']
        home=Path.home()/'.gemini/antigravity-cli'
        # The outer namespace gives the roster inspection a disposable home too.
        outer=root/'agy'
        s.args=['/usr/bin/bwrap','--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--die-with-parent',
                '--bind',str(root/'work'),str(workspace),'--bind',str(root/'tmp'),'/tmp','--bind',str(root),str(root),
                '--bind',str(outer),str(home),'--ro-bind',str(home/'cache/onboarding.json'),str(home/'cache/onboarding.json'),'--chdir',str(workspace)]+s.args
        s.run=root/'tmp'
        s.env.update(XDG_RUNTIME_DIR='/tmp',SEATD_HOME='/tmp/run',SEATD_AGY_INTERACTIVE_DIR=str(root/'agy'),SEATD_SCREEN_LIBRARY=str(Path.home()/'.local/lib/seatd/libseatd_screen.so'),PATH=str(args.display_profile/'bin'))
    trace=group(s.current)
    if late:trace=next(c for c in s.current['clicks'] if c['config']==dict(mode='deferred',capability=True,equal=False,accepted=False,late=False,removable=False))
    a,b=trace['selected'];frames=trace['frames']
    c=trace['late']
    uid=fresh(); click=json.loads(frames[-1])['request_id']
    primary=encode('turn',id=uid,session=sid,content=['No tools. Write twelve numbered short lines about trees. If additional input arrives, reply with only the new lines.'])
    facts=dict(launched=False,typed=False,current_rows=True)
    def finish(state,why):
        return api.row('live',label,state,why,facts=facts)
    def logs():
        for line in s.process.stderr:
            if line.startswith((b'seatd-pipe: interactive ',b'bwrap:',b'seatd-pipe: private exchange',b'error: ',b'seatd-pipe: unable',b'seatd-pipe: cannot')) and not any(v in line.lower() for v in (b'auth',b'credential',b'secret',b'bearer',b'password',b'token')):
                with (path/'keyboard.log').open('ab') as f:f.write(line[:125])
    s.process=subprocess.Popen(s.args,env=s.env,cwd=s.work,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,bufsize=0)
    s.sel=selectors.DefaultSelector();s.sel.register(s.process.stdout,selectors.EVENT_READ)
    threading.Thread(target=logs,daemon=True).start()
    def events():
        return [(e.get('state'),e.get('command_uuid')) for e in s.events if e.get('type')=='command_lifecycle']
    def receipt():
        ledger=s.ledger()
        facts['exchanges']=[x['operation']+'/'+x['phase'] for x in ledger]
        facts['terminals']=len(s.terms)
        if late:
            submissions=[v['correlation'] for v in ledger if v['operation']=='defer' and v['phase']=='attempt']
            receipts=[json.loads(v['data'])['members'] for v in ledger if v['operation']=='inputReceipt']
            pickups=[v['correlation'] for v in ledger if v['operation']=='pickup']
            actions=[json.loads(v['data']) for v in ledger if v['operation']=='terminalGesture']
            facts.update(row_counts=[len(json.loads(v['data'])['members']) for v in ledger if v['operation']=='pendingRows'],
                correlated=len(submissions)==len(set(submissions))==3 and receipts==[submissions[:2],submissions[2:]] and pickups==submissions,
                one_group=len(actions)==1 and actions[0]['count']==2 and actions[0]['action']=='promote' and actions[0]['target']==submissions[0],
                native_receipts=len(receipts),projected_pickups=len(pickups))
        elif not single:facts.update(correlate(ledger))
        else:
            submitted=[e['correlation'] for e in ledger if e['operation']=='defer' and e['phase']=='attempt']
            inputs=[json.loads(e['data'])['members'] for e in ledger if e['operation']=='inputReceipt']
            removed=[json.loads(e['data']) for e in ledger if e['operation']=='withdrawal' and e['phase']=='outcome']
            physical=[json.loads(e['data']) for e in ledger if e['operation']=='terminalGesture']
            counts=[len(json.loads(e['data'])['members']) for e in ledger if e['operation']=='pendingRows']
            facts.update(correlated=len(set(submitted))==len(submitted)==2 and inputs==[submitted[1:]] and len(removed)==1 and
                removed[0]['disposition']=='native_recalled' and removed[0]['target']==submitted[0] and len(physical)==1 and
                physical[0]['target']==submitted[0] and physical[0]['action']=='recall',row_counts=counts,issued=len(physical),receipts=len(inputs))
        facts['quota']=any('RESOURCE_EXHAUSTED' in f.read_text(errors='ignore') for f in (root/'agy/log').glob('*.log') if not f.is_symlink())
        facts['queued']=[v for k,v in events() if k=='queued']==([a,b,c] if late else [a,b])
        facts['ordered']=[v for k,v in events() if k=='started']==([uid,b] if single else [uid,a,b,c] if late else [uid,a,b])
        facts['outcome']=s.responses.get(click,{}).get('response',{}).get('outcome')
        try:rows=timeline(root)
        except ValueError:return
        plans=[v['model'] for v in rows if v['type']=='PLANNER_RESPONSE' and v.get('model') and v['status']=='DONE']
        inputs=[text_of(v) for v in rows if v['type']=='USER_INPUT' and v['status']=='DONE']
        facts.update(verified_model=bool(plans) and set(plans)=={MODEL},combined=inputs[1:]==(['A\nB','Reply C.'] if late else ['A\nA']),inputs=len(inputs))
    try:
        ack,_=s.control(s.controls['initialize'])
        facts['launched']=ack['subtype']=='success'
        init=[e for e in s.events if e.get('subtype')=='init']
        if not init or init[0].get('model')!=MODEL or ack.get('response',{}).get('capabilities')!=['update_queued_message_v1']:
            return finish('blocked','No authenticated Helium Low editor and promotion capability. No prompt.')
        if standard:scoped(s,path)
        facts['typed']=True
        if late:
            import time
            arrival=encode('turn',id=c,session=sid,content=['Reply C.'],next=True)
            for line in [primary,*frames,arrival]:s.send(line)
            wrote=time.time_ns()//1000000
            until=now()+30
            def settled():
                seen=[i for i,v in enumerate(s.events) if v.get('command_uuid')==c and v.get('state')=='started']
                return seen and click in s.responses and any(v['type']=='result' for v in s.events[seen[-1]+1:])
            while not settled() and not any(v.get('is_error') for v in s.terms.values()):
                x=s.receive(until)
                if x['type']=='control_request':s.callback(x,'deny')
            receipt()
            first=next((e['at_ms'] for e in s.ledger() if e['operation']=='inputReceipt'),None)
            facts['arrival_before_first_receipt_ms']=first-wrote if first else None
            ok=(all(facts.get(k) for k in ('combined','correlated','one_group','ordered','queued','verified_model')) and first and wrote<first and
                facts['outcome']=='applied' and 'interrupt/attempt' not in facts['exchanges'] and set(s.terms)<={uid,c} and uid in s.terms and
                not any(v.get('is_error') for v in s.terms.values()))
            return finish('pass' if ok else 'fail','Caller sent C immediately after the update, before the first owner receipt. Require one A+B receipt and a later C receipt.')
        if single:
            stop=fresh()
            cancel=encode('withdraw',id=stop,target=a)
            fresh_input=encode('turn',id=b,session=sid,content=['Reply WILLOW.'],next=True)
            s.send(primary);s.send(frames[0]);s.send(cancel)
            until=now()+24
            while stop not in s.responses and uid not in s.terms:
                x=s.receive(until)
                if x['type']=='control_request':s.callback(x,'deny')
            facts['recalled']=s.responses.get(stop,{}).get('response',{}).get('cancelled') is True
            if facts['recalled']:s.send(fresh_input)
            # Count real owner completions, not one result per pending UUID.
            # If the fresh pickup follows an earlier result, await its own completion.
            def completed():
                reads=[i for i,x in enumerate(s.events) if x.get("command_uuid")==b and x.get("state")=="started"]
                return uid in s.terms and (not facts['recalled'] or (reads and any(y['type']=='result' for y in s.events[reads[-1]+1:])))
            while not completed():
                x=s.receive(until)
                if x['type']=='control_request':s.callback(x,'deny')
            receipt()
            inputs=[text_of(v) for v in timeline(root) if v['type']=='USER_INPUT' and v['status']=='DONE']
            facts.update(removed_absent=inputs[1:]==['Reply WILLOW.'],ordered=[v for k,v in events() if k=='started']==[uid,b],
                natural='queueUpdate/attempt' not in facts['exchanges'],no_restart='interrupt/attempt' not in facts['exchanges'])
            ok=all(facts[k] for k in ('verified_model','recalled','removed_absent','ordered','queued','natural','no_restart','correlated')) and facts['row_counts']==[1,0,1,0] and set(s.terms)<={uid,b} and all(not v.get('is_error') for v in s.terms.values())
            if ok:
                stale,_=s.control(encode('withdraw',id=fresh(),target=b))
                facts['stale_error']=stale.get('subtype')=='error' and 'seatd [unavailable]' in stale.get('error','')
                ok=facts['stale_error']
            return finish('pass' if ok else 'fail','One real native recall, independent later UUID and natural pickup. No promotion gesture.')
        for line in [primary,*frames]:s.send(line)
        until=now()+24
        while (uid not in s.terms or click not in s.responses) and not any(t.get('is_error') for t in s.terms.values()):
            r=s.receive(until)
            if r['type']=='control_request':s.callback(r,'deny')
        receipt()
        if facts.get('correlated') and facts.get('combined') and facts.get('outcome')=='applied' and facts.get('ordered') and facts.get('queued') and facts.get('verified_model') and len(s.terms)==1 and not s.terms[uid].get('is_error'):
            stale,ms=s.control(encode('withdraw',id=fresh(),target=b))
            facts['stale_negative']=stale.get('subtype')=='error' and 'seatd [unavailable]' in stale.get('error','')
            if facts['stale_negative']:return finish('pass','Two UUIDs, one action. Exact combined native user step and ordered lifecycle, missing cancel address reported separately.')
        return finish('fail','Terminal, transcript, lifecycle or response mismatch')
    except Exception as ex:
        (path/'terminal.diagnostic').write_text(traceback.format_exc())
        return finish('fail',type(ex).__name__+' during interactive dispatch')
    finally:
        try:
            if list(s.run.glob('seatd-exchange-*/exchange.sqlite')):receipt()
        finally:s.__exit__();s.process.stderr.close()

def graphical(review,button,inputs,order,interrupts,waiting,journal):
    import re
    c=review.c
    visible=review.snap('post-pickup',(363,185,1057,824))
    starts=[i for i,s in c.lifecycle if s=='started']
    queued=[i for i,s in c.lifecycle if s=='queued']
    target=bool(len(c.inputs)==3 and len(c.updates)==1 and c.updates[0][1:]==(c.inputs[1],'now'))
    ack=bool(target and c.outcomes==[(c.updates[0][0],'applied')])
    steps=[e['data']['step'] for e in journal if e['operation']=='pickup']
    requested=[v['operation'] for v in journal if v['phase']=='attempt']
    promotion=[e['data'].get('count') for e in journal if e['operation']=='nativePromotion']
    alive=c.argv_matches()
    matched=len(c.inputs)==len(set(c.inputs))==3 and starts==c.inputs and queued==c.inputs[1:]
    distinct=inputs[1:]==['Include MAPLE.\nInclude WILLOW.']
    finished=not bool(re.search(r'Send\s*(?:2\s*)?now',visible,re.I))
    answered=any('MAPLE' in text_of(v) and 'WILLOW' in text_of(v) for v in c.native() if v.get('type')=='PLANNER_RESPONSE')
    clean=not any(k in requested for k in ('withdraw','interrupt','promoteByInterrupt'))
    facts=dict(transport='pty',button=bool(button),priorities=order,waiting=waiting,control_target=target,updates=len(c.updates),ack=ack,
         registered=c.offered,combined=distinct,owner_alive=alive,lifecycle=matched,inputs=len(inputs),command_starts=len(starts),queued=len(queued),
         promotion=promotion,steps=steps,interrupts=interrupts,clean=clean,button_gone=finished,both_words=answered,withdrawals=len(c.withdrawals),operations=requested)
    facts.update(correlate(c.addressed()))
    valid=bool(facts['correlated'] and button and c.offered and target and ack and distinct and matched and alive and finished and answered and clean and not interrupts and facts.get("early_end") and
        len(steps)==2 and steps[0]==steps[1] and promotion==[2] and len(c.received)==1)
    review.note(valid if button else 'blocked','Physical click, native queue, unchanged owner, addressed response, merged step, per-ID pickup and visible button removal',**facts)


def correlate(ledger):
    refs=lambda name,phase='observation':[r['correlation'] for r in ledger if r['operation']==name and r['phase']==phase]
    data=lambda name,phase='observation':[json.loads(r['data']) for r in ledger if r['operation']==name and r['phase']==phase]
    submitted=refs('defer','attempt')
    receipts=data('inputReceipt')
    shown=data('pendingInput')
    pickups=data('pickup')
    views=data('pendingRows')
    actions=data('terminalGesture')
    origin=next((r['at_ms'] for r in ledger if r['operation']=='queueUpdate'),ledger[0]['at_ms'])
    changes=[(r['operation'],r['at_ms']-origin) for r in ledger if r['operation'] in ('pendingRows','terminalGesture','inputReceipt','stopHook','terminal','pickup','nativePromotion')]
    evidence=data('terminal','outcome')
    early_end=len(evidence)==1 and evidence[0].get('evidence')=='stop_and_planner'
    valid=bool(len(actions)==1 and actions[0]['action']=='promote' and actions[0]['count']==2 and submitted and actions[0]['target']==submitted[0]
       and [v['members'] for v in views]==[submitted[:1],submitted,[]] and len(submitted)==len(set(submitted))==2 and refs('pendingInput')==submitted==refs('pickup')
       and [d['count'] for d in shown]==[1,2] and len(receipts)==1 and receipts[0]['members']==submitted
       and all(d['step']==receipts[0]['step'] and d['count']==2 and d['ordinal']==i for i,d in enumerate(pickups))
       and len(data('nativePromotion'))==1 and data('nativePromotion')[0]['target']==submitted[0])
    return dict(correlated=valid,current_rows=True,early_end=early_end,action_timeline_ms=changes,row_counts=[len(v['members']) for v in views],desktop_ids=len(set(submitted)),pending_row_counts=[x['count'] for x in shown],
        native_receipts=len(receipts),native_ids_in_transcript=False,projected_pickups=len(pickups))
