#!/usr/bin/env python3
"""One invocation for the Desktop → seatd → native AGY behavior review. Offline unless --full."""
import argparse, fcntl, hashlib, json, os, sys, tempfile, subprocess, shutil, re, signal, time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
sys.dont_write_bytecode=True
from edges import snapshot
from matrix import repo,here
from batch_verify import turn,evaluate,expect
from run_output import result_file

ROOT=Path('/var/tmp')/('seatd-wire-review-'+str(os.getuid()))
PYTHON=[sys.executable,'-B','-u']
offline=['offline','matrix_inputs','framing','wire_capture','task_trials','deliveries','nested_trials','tool_trials','active_model','model_trials']
tests=sorted((repo/'apps/pipe/src/drivers/agy').glob('agy-direct*test.ts'))+[repo/'apps/pipe/src/drivers/agy'/n for n in ('agy-desktop-gateway.policy.test.ts','agy-steer-transfer.service.integration.test.ts','agy-terminal-input.integration.test.ts','agy-terminal-end.policy.test.ts','desktop-offline.adapter.integration.test.ts')]
tests.extend(repo/'apps/pipe/src'/p for p in [
    'adapters/sqlite/exchange.sqlite.integration.test.ts',
    'translators/desktop-operations.policy.integration.test.ts',
    'drivers/agy/agy-picker.policy.test.ts',
    'acp/acp-bridge-config.policy.test.ts',
])
live=dict(recheck=['recheck.py','--live'],edges=['edges.py','--live'],shell=['task_trials.py','--pair'],child=['task_trials.py','--children'],
          print_model=['active_model.py','--live'],force=['active_model.py','--force'],resume=['model_trials.py','--resume'],
          settings=['settings_trial.py','--live'],wire_stop=['wire_capture.py','--stop'],
          picker=['picker_binding.py','--active'],sdk=['tool_trials.py','--live'],
          **{k:['tool_trials.py','--'+k] for k in ('forward','dynamic','refresh','stdio','http')},
          nested=['nested_trials.py','--live'],peers=['deliveries.py','--burst'])
def dump(path,x):
    tmp=path.with_suffix('.partial')
    tmp.write_text(json.dumps(x,indent=2,ensure_ascii=False)+'\n')
    tmp.replace(path)

def manifest(args):
    m=snapshot()
    extra=[here/(k+'.json') for k in ('desktop','operations','agy')]+[repo/'apps/pipe/package.json']
    for f in extra:m['project'][str(f.relative_to(repo))]=hashlib.sha256(f.read_bytes()).hexdigest()
    m['digest']=hashlib.sha256(json.dumps(m,sort_keys=True).encode()).hexdigest()
    m.update(worktree=str(repo),entry=str(repo/'apps/pipe/src/main.ts'),bun_path=shutil.which('bun'),harness=shutil.which('seatd-pipe'),workdir=str(here))
    deps=[repo/'apps/pipe/node_modules/@seatd/screen-engine',repo/'node_modules/@seatd/screen-engine']
    m['dependencies']=[str(f.resolve()) for f in deps if f.exists()]
    support={}
    def add(k,f):
        if f.is_file():
            with f.open('rb') as src:support[k]=hashlib.file_digest(src,'sha256').hexdigest()
    if args.picker_profile:
        add('libseatd_screen.so',Path.home()/'.local/lib/seatd/libseatd_screen.so')
        add('pulse.py',args.picker_profile/'workspace/pulse.py')
    if args.display_profile:
        target=args.display_profile.resolve()
        if target.parent==ROOT and target.name.startswith('graphic-'):
            for name in ('wrapper','host.py','start.py'):
                if not (target/name).is_symlink():add(name,target/name)
    for dep in deps:
        if dep.is_dir():
            for f in sorted((dep/'src').rglob('*.ts')):add('screen-engine/'+str(f.relative_to(dep)),f)
    m['fixture_and_library_hashes']=support
    return m

def row(phase,name,state,reason,**facts):
    return dict(phase=phase,name=name,state=state,reason=reason,**facts)

def run(path,key,args):
    log=path/(key+'.log')
    with log.open('xb') as out:
        with subprocess.Popen(args,cwd=here,stdin=subprocess.DEVNULL,stdout=out,stderr=subprocess.STDOUT) as proc:
            try:code=proc.wait()
            except BaseException:
                proc.terminate()
                raise
    dump(path/(key+'-exit.json'),dict(exit=code))
    return code,log.read_text(errors='replace')

def scenario(path,key,phase,args,*,reduce_only=False):
    start=time.monotonic()
    records=[]
    def record(name,state,reason,**details):
        records.append(row(phase,name,state,reason,**details))
    try:
        source_log=path/(key+'.log')
        if reduce_only:
            # A harness failure after a completed invocation must not resubmit work.
            # Re-read the private stage directory. Never infer a historical exit code.
            exit_path=path/(key+'-exit.json')
            log=source_log.read_text(errors='replace')
            code=json.loads(exit_path.read_bytes())['exit'] if exit_path.is_file() else None
            expect('Traceback (most recent call last)' not in log and '\nblocked ' not in log,'child failed')
        else:
            code,log=run(path,key,args)
        if phase=='offline':
            if key=='offline':
                source=json.loads((path/'offline.json').read_bytes())
                c=source['counts']
                expect(c['rows']==558 and c['calls']=={'execve':1} and c['clicks']==c['click_matches']==22 and not c['failed_assertions'] and not c['fidelity'].get('mismatch'),'offline evidence')
                for label,outcome in source['assertions'].items():record(label,'pass' if outcome else 'fail','offline assertion')
                for idx,item in enumerate(source['clicks']):
                    record('click-'+str(idx),'pass' if item['reference_matched'] else 'fail',item['label'])
            elif key=='framing':
                values=json.loads(log.splitlines()[-1])
                expect([v['bytes_including_lf'] for v in values[:-1]]==[4095,4096,4097,16384,262144,1048577] and values[-1]['exact'] and values[-1]['broken_at']==[0,512],'duplex fault coverage')
                for item in values:record('frame '+str(item.get('bytes_including_lf','duplex')),'pass','byte comparison',facts=item)
            elif key.startswith('bun-'):
                finds=re.findall(r'^\(pass\) (.*?)(?: \[[^\]]+ms\])?$',log,re.M)
                failed=re.findall(r'^\(fail\) (.*?)(?: \[.*?ms\])?$',log,re.M)
                for label in finds:record(label,'pass','focused Bun case')
                for label in failed:record(label,'fail','failed assertion; see captured stage log')
                expect(finds or failed,'no Bun assertions')
                if failed and code!=0:return dict(stage=key,elapsed=round(time.monotonic()-start,2),cases=records)
                expect(re.search(r'\b0 fail\b',log),'missing test summary')
            else:
                expect(log.strip(),'no assertion output')
            expect(code==0,'failed child')
            if not records:record(key,'pass','fixture and oracle assertions completed')
        elif key in ('recheck','edges'):
            data=json.loads((path/(key+'.json')).read_bytes())
            for note in data['notes']:
                ok=turn(note)
                record(note['case'],'pass' if ok else 'fail',note['status'],facts=note)
            expect(data['stage']=='Completed' and len(data['notes'])==(9 if key=='recheck' else 4),'incomplete owner evidence')
            if key=='recheck':
                expect(sum(k.startswith('desktop/controls/out/') for k in data['checks'])==112,'control count')
            expect(code==0,'incomplete subprocess')
        elif phase=='ui':
            for item in json.loads((path/('windows.json' if key=='windows' else 'ui.json')).read_bytes()):record(**item)
            expect(records and code==0,'UI incomplete')
        else:
            candidates=re.findall(re.escape(str(ROOT))+r'/stop-[a-z0-9_]+',log)
            expect(candidates,'missing private capture')
            folder=Path(candidates[0])
            stat=folder.stat()
            expect(folder.resolve()==folder and stat.st_uid==os.getuid() and not stat.st_mode&0o077,'private folder')
            expect((path/'start.json').stat().st_mtime<=stat.st_mtime<=source_log.stat().st_mtime+2,'not part of this run')
            expect(len(set(candidates))==1,'ambiguous capture')
            if not reduce_only:dump(path/(key+'-source.json'),dict(folder=str(folder)))
            facts=evaluate(key,folder)
            expect(code==0 or (reduce_only and code is None),'incomplete subprocess')
            scope='continuity through natural exit; planner outcome reported separately' if key in ('force','print_model') else 'native observations and matched return'
            if reduce_only:
                facts['reduced_after_runner_error']=True
                facts['historical_exit_code']=code
            record(key,'pass',scope,facts=facts,private=str(folder))
            if key=='settings':
                record('print settings reload','pass' if facts['changed'] else 'blocked','Only the planner model can establish reload of a disposable settings file')
            if key=='wire_stop':
                expect(log.rstrip().endswith('cooperative stop'),'unconfirmed native cooperative stop')
            if key=='shell':
                evidence=json.loads((folder/'outcomes.json').read_bytes())
                expect(any(n.get('action')=='output' and n.get('pulse') for n in evidence),'missing addressed output')
                record('targeted output','pass','witnessed marker before scoped Stop')
            if key=='child':
                record('set_task_model','blocked' if not facts['set_task_model'] else 'fail','No child-scoped native setter was verified on print')
                record('child transcript','pass','scoped tool result and visible sibling text; reopening separately requires Desktop')
            if key=='peers':
                for n in (1,15):record('idle directed delivery x'+str(n),'pass','unique owner steps and ordered starts, replies and host acknowledgments')
            if key=='nested':
                record('child completion','pass','installed host handler with supplied dependencies, real child and automatic parent continuation')
                record('child failure stimulus','pass','supplied failure and actual continuation, no model failure claimed')
                record('natural child failure','blocked','not induced by a real external failure')
            if key=='picker':
                record('switch back','pass','same owner, next planner, retained context and two original workers')
            if key=='refresh':
                record('tool refresh','pass','initial model turn, replacement, new listing, suffix matching and result')

            if key in ('print_model','force'):
                record('set_model on print','pass' if facts['switched'] else 'blocked','selected planner changed' if facts['switched'] else 'print owner retained its planner; picker is a separate launch mode')
    except Exception as exc:
        import traceback
        (result_file(key+'.reduction.diagnostic') if reduce_only else path/(key+'.diagnostic')).write_text(traceback.format_exc())
        record(key,'fail',type(exc).__name__+' while verifying '+key+'; inspect private stage diagnostics')
    return dict(stage=key,elapsed=round(time.monotonic()-start,2),cases=records)

def skipped(key,phase,reason,state='skipped'):
    return dict(stage=key,cases=[row(phase,key,state,reason)])

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--full',action='store_true',help='authorize the complete isolated live suite on the existing subscription')
    parser.add_argument('--picker-profile',type=Path)
    parser.add_argument('--display-profile',type=Path)
    parser.add_argument('--continue-window',action='store_true',help='resume an identified idle synthetic window after its question trial')
    parser.add_argument('--retry-from',type=Path,help='keep previous private stage evidence in view, with provenance')
    parser.add_argument('--only',nargs='+',choices=[*live,'desktop','windows'],help='rerun only these isolated live stages plus all fresh offline gates')
    parser.add_argument('--self-test' ,action='store_true')
    parser.add_argument('--windows',nargs='+',choices=['ordinary','root','child','shell','side','listing','question','picker','availability','captures','cleanup'],default=['ordinary','root','child','shell','side','listing','question','picker'])
    parser.add_argument('--roster-only',action='store_true',help='AGY models and usage only. Never starts a turn.')
    parser.add_argument('--resume-from',type=Path)
    parser.add_argument('--roster',type=Path)
    parser.add_argument('--remaining',nargs='+',choices=['root','profile','ui-stop','listing','side','shell','ordinary','question','cleanup','peer','burst','reconcile','withdrawal','native-steer','standard','worker-picker-once'])
    args=parser.parse_args()
    if args.full:parser.error('Historical non-Helium live modes disabled. Use --roster-only or run offline.')
    if args.continue_window and not (args.retry_from and args.only and 'desktop' in args.only):parser.error('continuing a private window requires its previous isolated report')
    if args.retry_from or args.only:
        if not args.full or not args.retry_from or not args.only:parser.error('rerun needs --full --retry-from PATH --only STAGE ...')
        prior=args.retry_from.resolve()
        expect(prior.parent==ROOT and prior.name.startswith('batch-') and prior.stat().st_uid==os.getuid() and not prior.stat().st_mode&0o077,'not a local prior batch')
        parent=json.loads((prior/'behavior.json').read_bytes())
    if not __debug__:raise RuntimeError('assertions required')
    os.umask(0o077)
    ROOT.mkdir(mode=0o700,exist_ok=True)
    expect(ROOT.resolve()==ROOT and ROOT.stat().st_uid==os.getuid() and not ROOT.stat().st_mode&0o077,'unsafe root')
    lock=(ROOT/'batch.lock').open('a')
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    path=Path(tempfile.mkdtemp(prefix='batch-',dir=ROOT))
    print(path,flush=True)
    os.environ['SEATD_BATCH_RESULTS']=str(path)
    os.environ['NO_COLOR']='1'
    os.environ.pop('PYTHONPATH',None)
    if args.resume_from:
        if not args.remaining or not args.display_profile or not args.roster:parser.error('resume needs --remaining, --roster and --display-profile')
        from batch_resume import resume
        return resume(args,path,sys.modules[__name__])
    if args.roster_only:
        from batch_roster import run as roster
        roster(path)
        return 0
    if args.full and args.picker_profile:
        pickroot=args.picker_profile.resolve()
        worker=pickroot/'workspace/pulse.py'
        if not (pickroot.parent==ROOT and pickroot.name.startswith('stop-') and
                worker.is_file() and not worker.is_symlink() and
                hashlib.sha256(worker.read_bytes()).hexdigest()=='ba3b28b28cdce8be1beb56e87ed93380853afc644e9677bc90fa228632c96d96'):
            args.picker_profile=None
    os.environ.pop('PYTHONOPTIMIZE',None)
    if args.self_test:
        a=scenario(path,'fault','offline',PYTHON+['-c','raise SystemExit(17)'])
        b=skipped('child','live','prerequisite')
        c=scenario(path,'success','offline',PYTHON+['-c','print(1)'])
        assert [r['cases'][0]['state'] for r in (a,b,c)]==['fail','skipped','pass']
        assert not turn(dict(case='Two messages',status='owner matched',result_count=0))
        print('Failure continuation, prerequisite skip, false green and independent success verified')
        return 0
    if args.retry_from:
        dump(path/'prior.json',dict(directory=str(prior),source=parent['digest'],requested=args.only))
    stages=[]
    def reuse(key):
        from batch_history import active_stages
        previous=active_stages(prior)
        if not any(x['stage']==key for x in previous):
            save(skipped(key,'live','not in the selected source batch; name explicitly with --only'))
            return
        stage,=[x for x in previous if x['stage']==key]
        diagnosis=prior/(key+'.diagnostic')
        if key in live and diagnosis.exists() and "'str' object has no attribute 'stat'" in diagnosis.read_text():
            corrected=scenario(prior,key,'live',None,reduce_only=True)
            corrected.update(elapsed=stage.get('elapsed'),original=stage['cases'])
            stage=corrected
        stage.setdefault('reused',str(prior))
        for r in stage['cases']:
            r.setdefault('reused',stage['reused'])
        save(stage)
    def save(stage):
        stages.append(stage)
        dump(path/'stages.json',stages)
        print(stage['stage'],dict(Counter(r['state'] for r in stage['cases'])),flush=True)
    def ok(stage):return all(c['state']=='pass' for c in stage['cases'])
    start=manifest(args);dump(path/'start.json',start)
    if args.retry_from:
        baseline=json.loads((prior/'end.json').read_bytes())
        expect(not parent['drift'],'cannot reuse measurements from a changing source tree')
        def production(m):
            return {k:v for k,v in m['project'].items() if not k.endswith(('.test.ts','.py'))}
        expect(baseline['agy']==start['agy'] and baseline['bun']==start['bun'] and production(baseline)==production(start),'product or contract changed; start a new full run')
    try:
        save(scenario(path,'offline','offline',PYTHON+['-c',"import json,offline;from run_output import result_file; result_file('offline.json').write_text(json.dumps(offline.run()))"]))
        valid=ok(stages[0])
        jobs=[(k,PYTHON+[k+'.py']) for k in offline[1:]]+[('bun-'+p.name,['bun','test',str(p)]) for p in tests]
        with ThreadPoolExecutor(max_workers=2) as pool:
            work=[pool.submit(scenario,path,k,'offline',cmd) if valid or k.startswith('bun-') or k not in ('matrix_inputs','wire_capture') else None for k,cmd in jobs]
            for (k,_),future in zip(jobs,work):save(future.result() if future else skipped(k,'offline','fresh offline gate failed'))
        ready=valid and all(ok(x) for x in stages if x['stage'] in ('matrix_inputs','wire_capture','framing'))
        for key,cmd in live.items():
            if args.only and key not in args.only:reuse(key)
            elif not args.full:save(skipped(key,'live','offline invocation','not run'))
            elif not ready:save(skipped(key,'live','failed reference or safety gate'))
            elif key=='picker' and not args.picker_profile:save(skipped(key,'live','requires approved isolated picker profile','blocked'))
            else:save(scenario(path,key,'live',PYTHON+cmd+([str(args.picker_profile.resolve())] if key=='picker' else [])))
        if args.only and 'desktop' not in args.only:reuse('desktop')
        elif not args.full:save(skipped('desktop','ui','offline invocation','not run'))
        elif not ready:save(skipped('desktop','ui','reference gate failed'))
        elif not args.display_profile or not (here/'batch_ui.py').is_file():save(skipped('desktop','ui','requires isolated display driver and private profile','blocked'))
        else:save(scenario(path,'desktop','ui',PYTHON+['batch_ui.py',str(args.display_profile.resolve())]+(['--continue-window'] if args.continue_window else [])))
        if args.only and 'windows' not in args.only:reuse('windows')
        elif not args.full:save(skipped('windows','ui','offline invocation','not run'))
        elif not ready:save(skipped('windows','ui','reference gate failed'))
        elif not args.display_profile:save(skipped('windows','ui','requires private display and profile','blocked'))
        else:save(scenario(path,'windows','ui',PYTHON+['batch_windows.py',str(args.display_profile.resolve()),*args.windows]))
    finally:
        end=manifest(args);dump(path/'end.json',end)
        save(dict(stage='provenance',cases=[row('offline','Source consistency','pass' if start==end else 'fail','all source and executable digests compared')]))
        from batch_report import render
        render(path)
    return int(any(c['state']=='fail' for stage in stages for c in stage['cases']))
if __name__=='__main__':sys.exit(main())
