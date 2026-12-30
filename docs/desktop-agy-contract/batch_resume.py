"""Focused continuation of recorded failures. All inference requires an explicit Helium-only gate."""
import os,sys,json,re,subprocess,shutil,time,hashlib
from pathlib import Path
from matrix import binary, Session, fresh, encode, now, repo,here
from batch_verify import expect
from run_output import result_file
MODEL="gemini-helium-low"

def load(f):return json.loads(f.read_bytes())
def root_stop(path,fixture):
    facts=dict(requested=MODEL,submitted=0)
    def finish(status,why):
        return dict(phase='live',name='Foreground Stop with Desktop cancellation flags',state=status,reason=why,facts=facts)
    try:
        root=path/'turn';root.mkdir()
        for name in ('work','agy','tmp'):(root/name).mkdir()
        home=Path.home()/'.gemini/antigravity-cli'
        marker=home/'cache/onboarding.json'
        expect(marker.is_file() and not marker.is_symlink(),'onboarding path')
        s=Session(None,root,fresh(),'session')
        s.env.update(PATH=str(fixture/'bin'),XDG_RUNTIME_DIR='/tmp',SEATD_HOME='/tmp/run')
        s.run=root/'tmp'
        s.args=['/usr/bin/bwrap','--ro-bind','/','/','--unshare-pid','--proc','/proc','--dev','/dev','--die-with-parent',
                '--bind',str(root/'tmp'),'/tmp','--bind',str(root/'agy'),str(home),'--ro-bind',str(marker),str(marker),
                '--bind',str(s.run),str(s.run),'--bind',str(s.work),str(s.work),'--chdir',str(s.work)]+s.args+['--model',MODEL]
        keys=[fresh(),fresh()]
        presses=[encode('foregroundStop',id=i,option=q) for i,q in zip(keys,('wake','queued'))]
        expect([json.loads(line)['request'] for line in presses]==[dict(subtype='interrupt',cancel_loop_wakeups=True),dict(subtype='interrupt',cancel_queued=True)],'button drift')
        with s:
            ack,_=s.control(s.controls['initialize'])
            init,=[v for v in s.events if v.get('subtype')=='init']
            facts['init_matches']=init.get('model')==MODEL and ack.get('subtype')=='success'
            if not facts['init_matches']:return finish('blocked','Native initialization did not name the pinned model. No input submitted.')
            owner=init['native_conversation_id']
            expect(re.fullmatch(r'[0-9a-f-]{36}',owner),'invalid address')
            f=root/'agy/brain'/owner/'.system_generated/logs/transcript_full.jsonl'
            def native():
                if not f.is_file():return []
                expect(f.resolve()==f,'transcript path')
                return [json.loads(l) for l in f.read_bytes().splitlines() if l.endswith(b'}')]
            expect(not native(),'not fresh')
            uid=fresh()
            s.send(encode('turn',id=uid,session=s.sid,content=['Use ask_question once. Ask Hue? with Red and Blue. No other tools.']))
            facts['submitted']=1
            called=False
            end=now()+65
            while uid not in s.terms or (called and any(i not in s.responses for i in keys)):
                event=s.receive(end)
                if event['type']=='control_request':
                    q=event['request']
                    if not called and q.get('subtype')=='can_use_tool' and q.get('tool_name')=='AskUserQuestion' and not q.get('agent_id'):
                        called=True
                        for line in presses:s.send(line)
                    else:s.callback(event,'deny')
            journal=s.ledger()
            rows=native()
            planners=[v.get('model') for v in rows if v['type']=='PLANNER_RESPONSE' and v.get('status')=='DONE' and v.get('source')=='MODEL']
            effective=bool(planners) and all(m==MODEL for m in planners)
            facts.update(planner=MODEL if effective else 'not verified',planners=len(planners),user_steps=sum(v['type']=='USER_INPUT' for v in rows),
              question=called,controls=[s.responses[i]['subtype'] for i in keys if i in s.responses],results=len(s.terms),
              stop_hooks=sum(j['operation']=='stopHook' and json.loads(j['data']).get('termination')=='custom_hook' for j in journal),
              native_interrupts=sum(j['operation']=='terminal' and json.loads(j['data']).get('status')=='interrupted' for j in journal),
              terminations=sum(j['operation']=='terminationSent' for j in journal),
              unsupported_effects=s.responses.get(keys[0],{}).get('response',{}).get('seatd_unavailable')==['cancel_loop_wakeups'])
            if not effective:return finish('blocked','Missing matching Helium Low planner. No further inference permitted.')
            valid=(called and facts['terminations']==1 and facts['stop_hooks']+facts['native_interrupts']>=1 and facts['user_steps']==1 and
              facts['results']==1 and facts['controls']==['success','error'] and facts['unsupported_effects'])
            return finish('pass' if valid else 'fail','One root termination. Wake and queue cancellation remain separate, unconfirmed effects.')
    except Exception as ex:
        import traceback
        facts['at']=[Path(x.filename).name+':'+str(x.lineno) for x in traceback.extract_tb(ex.__traceback__)]
        if str(ex) in ('unexpected EOF','Desktop client failed','button drift','unexpected control side effect','no matching frame before deadline','duplicate or unsolicited control reply','duplicate or foreign result'):facts['fault']=str(ex)
        return finish('fail',type(ex).__name__+' during scoped stop. No retries.')

def resume(args,path,api):
    prior=args.resume_from.resolve()
    expect(prior.parent==api.ROOT and prior.name.startswith('batch-') and prior.stat().st_uid==os.getuid() and not prior.stat().st_mode&0o077,'prior batch')
    pre=load(prior/'behavior.json')
    from batch_history import active_stages
    stages=active_stages(prior)
    old=load(prior/'end.json')
    start=api.manifest(args)
    expect(old['agy']==start['agy'] and old['bun']==start['bun'],'prior version change')
    if pre['drift']:
        # Keep an interrupted fixture repair in the history. Never credit a pass from a drifting run.
        before=load(prior/'start.json')
        changed={k for k in set(before['project'])|set(old['project']) if old['project'].get(k)!=before['project'].get(k)}
        expect(args.remaining==['native-steer'] and changed=={'docs/desktop-agy-contract/native-queue.ts'} and
               not any(r['state']=='pass' and 'reused' not in r for st in stages for r in st['cases']),'prior drift')
    api.dump(path/'start.json',start)
    delta=sorted(n for n in set(old['project'])|set(start['project']) if old['project'].get(n)!=start['project'].get(n))
    api.dump(path/'prior.json',dict(directory=str(prior),source=pre['digest'],requested=args.remaining,modified=delta,resumed=True))
    shutil.copyfile(prior/'offline.json',path/'offline.json')
    for st in stages:
        st.setdefault('reused',str(prior))
        for r in st['cases']:
            r.setdefault('reused',st['reused'])
            if r.get('image') and not Path(r['image']).is_absolute():r['image']=str(Path(r['reused'])/r['image'])
    def add(key,rows):
        stages.append(dict(stage=key,cases=rows))
        api.dump(path/'stages.json',stages)
        for row in rows:print(key,row['state'],row['reason'],row.get('facts',{}),flush=True)
    try:
        display=args.display_profile.resolve()
        expect(display.parent==api.ROOT and display.name.startswith('graphic-') and not display.stat().st_mode&0o077,'wrong fixture')
        if 'worker-picker-once' in args.remaining:
            expect(args.remaining==['worker-picker-once'],'single isolated scope only')
            from batch_scoped import continuation
            return continuation(args,path,api,stages,add,prior,delta)
        if args.remaining==['standard']:
            from batch_standard import continuation
            return continuation(args,path,api,stages,add,display)
        from batch_followthrough import final_evidence,side_evidence
        observations=final_evidence(prior,display,stages)+side_evidence(prior,display,stages)
        if observations:add('windows-readback',observations)
        if args.remaining==['native-steer']:
            from batch_steer import continuation
            return continuation(args,path,api,stages,add,display)
        if 'reconcile' in args.remaining:
            expect(args.remaining==['reconcile'],'reconciliation must be read-only')
        elif 'withdrawal' in args.remaining:
            expect(args.remaining==['withdrawal'],'withdrawal is offline only')
            name='agy-direct-withdraw.integration.test.ts'
            checked=api.scenario(path,'bun-'+name,'offline',['bun','test',str(repo/'apps/pipe/src/drivers/agy'/name)])
            add('bun-'+name,checked['cases'])
        elif 'root' in args.remaining:
            assert len(args.remaining)==1
            expect(not any(v['name']=='Foreground Stop with Desktop cancellation flags' and v['state']=='pass' for s in stages for v in s['cases']),'already successful')
            name='agy-direct-stop-click.integration.test.ts'
            prior_case=next((st for st in stages if st['stage']=='foreground-codec' and all(x['state']=='pass' for x in st['cases'])),None)
            if prior_case and not any(n.endswith('.ts') for n in delta):case=prior_case
            else:case=api.scenario(path,'bun-'+name,'offline',['bun','test',str(repo/'apps/pipe/src/drivers/agy'/name)])
            if case is not prior_case:add('foreground-codec',case['cases'])
            meta=load(args.roster/'roster.json')
            ready=all(r['state']=='pass' for r in case['cases']) and all(MODEL in meta[k]['helium'] and meta[k]['roster_exit']==0 for k in ('isolated','current'))
            if ready:add('helium-stop',[root_stop(path,display)])
            else:add('helium-stop',[api.row('live','Foreground Stop with Desktop cancellation flags','blocked','Codec or roster gate failed')])
        else:
            meta=load(args.roster/'roster.json')
            expect(all(MODEL in meta[k]['helium'] for k in ('current','isolated')),'missing model')
            inference=any(tag not in ['profile','cleanup'] for tag in args.remaining)
            if inference:
                expect(any(x['name']=='Foreground Stop with Desktop cancellation flags' and x.get('facts',{}).get('planner')==MODEL for st in stages for x in st['cases']),'Helium trial not verified')
            tags=['root' if tag=='ui-stop' else tag for tag in args.remaining]
            from batch_history import reconcile
            current,_=reconcile(prior,stages)
            labels=dict(burst='Idle peer burst',peer='Idle peer message',root='Root Stop',listing='Desktop-hosted list_sessions call',shell='Stop and sibling',side='Task attachment',ordinary='Ordinary Send Now',question='Grouped Send Now')
            if 'burst' in tags:
                expect(any(x['name']=='Idle peer message' and x['state']=='pass' and x.get('planner')==MODEL for x in current),'no verified single-message UI route')
                name='agy-direct-peer-next.integration.test.ts'
                stage='bun-'+name
                if not any(s['stage']==stage and all(r['state']=='pass' for r in s['cases']) for s in stages) or any(k.endswith('.ts') for k in delta):
                    flags=['-t','two peers during a pending host review'] if any(s['stage']==stage and any(x['state']=='pass' and x['name'].startswith('fifteen directed') for x in s['cases']) for s in stages) else []
                    checked=api.scenario(path,stage,'offline',['bun','test',*flags,str(repo/'apps/pipe/src/drivers/agy'/name)])
                    add(stage,checked['cases'])
                    if not all(v['state']=='pass' for v in checked['cases']):return 1
            for tag in tags:
                if tag in labels:expect(not any(x['phase']=='ui' and x['name']==labels[tag] and x['state']=='pass' for x in current),'already successful UI case')
            if inference and not any(st.get('stage')=='isolated-desktop' and all(x['state']=='pass' for x in st['cases']) for st in stages):
                name='agy-direct-desktop-click.integration.test.ts'
                case=api.scenario(path,'bun-'+name,'offline',['bun','test',str(repo/'apps/pipe/src/drivers/agy'/name)])
                add('isolated-desktop',case['cases'])
                if not all(x['state']=='pass' for x in case['cases']):return 1
            assert len(tags)==len(set(tags))
            test=api.scenario(path,'windows','ui',api.PYTHON+['batch_windows.py',str(display),*tags])
            add('windows',test['cases'])
    finally:
        end=api.manifest(args);api.dump(path/'end.json',end)
        add('continuation-source',[api.row('offline','Resume source integrity','pass' if start==end else 'fail','Source and fixture digests compared around this continuation')])
        from batch_report import render
        render(path)
    return int(any(v['state']=='fail' for s in stages for v in s['cases'] if not v.get('reused')))
