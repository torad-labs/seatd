"""An idle parent can still own work. Never close the owner to force a model change."""
from task_trials import Trial,PAIR,SCRIPT,START,SWITCH,oracle,plugin,view,private_folder,alias
from inspect_sources import members,base
from matrix import deck,vet,check,now,steps,text_of,fresh,encode
from pathlib import Path
import sys,os,shutil,tempfile,selectors,secrets,subprocess,json
PICK='claude-antigravity--gem-4-carbon'
def sdk():
    oracle()
    for k,_,b in members(base/'app.asar'):
        if k.endswith('ojsprf27.js'):
            a=b.index(b'async setModel(e){',291970);z=b.index(b'async setMaxThinkingTokens',a);break
    js='const q={request:r=>console.log(JSON.stringify(r)),'+b[a:z].decode()+'};await q.setModel("'+PICK+'")'
    with tempfile.TemporaryDirectory() as td:
        r=subprocess.run([shutil.which('bun'),'-e',js],cwd=td,capture_output=True,check=True,env={'HOME':td})
    check(json.loads(r.stdout)==json.loads(encode('model',id=fresh(),model=PICK))['request'],'set_model drift')
    print('Installed setModel matched',a,z,flush=True)
def prepare(work):
    for name,output,mark in [('pulse','beats','PULSE'),('sibling','sibling','SECOND')]:
        script=SCRIPT.replace('i>=32','i>=76').replace('0.65','0.55').replace('beats.txt',output+'.txt').replace('PULSE',mark).replace('finished.txt',name+'.finished')
        script=script.replace('i=0',"""import os
from pathlib import Path
proc=Path('/proc/self/stat').read_text().split()
with open('NAME.identity','x') as log:print(os.getpid(),proc[21],file=log)
i=0""".replace('NAME',name))
        (work/(name+'.py')).write_text(script)
def facts(work):
    out=[]
    for name,output,mark in [('pulse','beats','PULSE'),('sibling','sibling','SECOND')]:
        file=work/(name+'.identity');log=work/(output+'.txt')
        if not file.is_file() or file.is_symlink() or log.is_symlink():continue
        pid,born=map(int,file.read_text().split())
        proc=Path('/proc')/str(pid)
        try:alive=int((proc/'stat').read_text().split()[21])==born and (proc/'cwd').resolve()==work
        except FileNotFoundError:alive=False
        ticks=log.read_text().splitlines() if log.exists() else []
        check(all(t.split()[0]==mark+str(i) for i,t in enumerate(ticks,1)),'nonconsecutive sequence')
        out.append(dict(key=alias(str((pid,born))),alive=alive,pulses=len(ticks),finished=(work/(name+'.finished')).exists()))
    return out
def natural(c):
    # Wait only for these two exact test-owned process identities. No process is signalled.
    with selectors.DefaultSelector() as events:
        fds=[]
        try:
            for name in ['pulse','sibling']:
                file=c.work/(name+'.identity')
                if not file.exists() or file.is_symlink():continue
                pid,born=map(int,file.read_text().split())
                try:
                    fd=os.pidfd_open(pid);fds.append(fd)
                    proc=Path('/proc')/str(pid)
                    if int((proc/'stat').read_text().split()[21])==born and (proc/'cwd').resolve()==c.work:
                        events.register(fd,selectors.EVENT_READ)
                except (FileNotFoundError,ProcessLookupError):continue
            while events.get_map():
                for key,_ in events.select():events.unregister(key.fd)
        finally:
            for fd in fds:os.close(fd)
def active(c,force):
    c.case='pair';c.t0=now();c.notes=[];c.targets={};c.granted=set();c.rows=[];c.held=None
    token='ICE'+secrets.token_hex(3).upper()
    at_click=[];eligible=[]
    def turn(prompt):
        uid=fresh()
        click=next(row for row in deck(session=c.sid,opener=uid)['clicks'] if row['config']==dict(mode='held',capability='update_queued_message_v1' in c.cap,accepted=False,equal=False,late=False,removable=False))
        c.send(encode('turn',id=uid,session=c.sid,content=[prompt]))
        while True:
            f=c.receive(c.t0+110)
            if f['type']=='control_request':
                if f['request'].get('tool_name')=='run_command':c.invoke(f)
                elif force and f['request'].get('tool_name')=='AskUserQuestion' and len(c.rows)==2 and not eligible:
                    eligible.extend(click['selected'])
                    c.note('force Send Now',processes=facts(c.work),distinct=len(set(eligible)))
                    for frame in click['frames']:
                        q=json.loads(frame)
                        if 'request_id' in q:c.targets[q['request_id']]=('notice',False)
                        c.send(frame)
                    c.callback(f,'read')
                else:c.callback(f,'deny')
            if f.get('subtype')=='task_started':
                check(f['task_id'].startswith(c.owner+'/task-') and f['task_id'] not in c.rows,'wrong owner or duplicate task')
                c.rows.append(f['task_id'])
                if len(c.rows)==2:
                    current=facts(c.work)
                    check(len(current)==2 and all(r['pulses'] and r['alive'] for r in current),'no simultaneous active tasks')
                    at_click.extend(current)
                    c.note('active before click',tasks=list(map(alias,c.rows)),processes=current)
                    change=fresh();c.targets[change]=('set_model',False)
                    c.send(encode('model',id=change,model=PICK))
                    for target in c.rows:c.task(target)
            if f['type']=='control_response':
                body=f['response']
                action=c.targets[body['request_id']][0]
                output=body.get('response',{}).get('output','')
                c.note('addressed control',action=action,admitted=body['subtype']=='success',marker='PULSE' if 'PULSE' in output else 'SECOND' if 'SECOND' in output else None,processes=facts(c.work))
            if uid in c.terms and f.get('state')=='idle':break
        planner=[v for v in steps(c.owner) if v['type']=='PLANNER_RESPONSE' and v.get('status')=='DONE' and text_of(v)][-1]
        messages=[text_of(v).strip() for v in steps(c.owner) if v['type']=='PLANNER_RESPONSE' and v.get('status')=='DONE' and text_of(v).strip()]
        return dict(model=planner.get('model'),context=any(token in m for m in messages) if len(c.terms)==1 else token in text_of(planner),visible=token in c.terms[uid].get('result',''),last_exact=text_of(planner).strip()==c.terms[uid].get('result','').strip(),parts=[len(m) for m in messages],started=sum(f.get('command_uuid')==uid and f.get('state')=='started' for f in c.events))
    instruction=PAIR.replace('Then say PARENTOK.','After the question, if you receive further inputs, include both in your response. Include the code '+token+'.') if force else PAIR.split('After starting')[0]+'Immediately reply with only '+token+'.'
    first=turn(instruction)
    if force:
        rows=steps(c.owner)
        users=[text_of(x) for x in rows if x['type']=='USER_INPUT']
        c.note('force outcome',eligible=len(eligible),owner_order=[x if x in ['A','B'] else 'other' for x in users],receipts=[(eligible.index(x['command_uuid']),x['state']) for x in c.events if x.get('command_uuid') in eligible],models=[r['model'] for r in rows if r['type']=='PLANNER_RESPONSE' and r.get('model')],results=sum(x.get('user_message_uuid') in eligible for x in c.events),interrupts=sum(v.get('request',{}).get('subtype')=='interrupt' for v in c.sent))
    before=facts(c.work)
    c.note('first turn idle',planner=first,tasks=list(map(alias,c.rows)),processes=before)
    if len(at_click)==2:
        check(all(rid in c.responses for rid in c.targets),'control unanswered')
        second=turn('No tools. Repeat the exact code beginning with ICE from my first input. Nothing else.')
        after=facts(c.work)
        c.note('second turn idle',planner=second,model_changed=first['model']==START and second['model']==SWITCH,processes=after,
            same_progressing=all(a['key']==b['key'] and b['pulses']>a['pulses'] and b['alive'] for a,b in zip(at_click,after,strict=True)),
            native_inputs=sum(s['type']=='USER_INPUT' for s in steps(c.owner)),initializations=sum(f.get('subtype')=='init' for f in c.events))
    natural(c)
    c.note('natural exits',processes=facts(c.work))
    c.close()
    c.note('closed after exits',notifications=[(alias(f['task_id']),f.get('status')) for f in c.events if f.get('subtype')=='task_notification'],native=[(v['step_index'],v['status']) for v in steps(c.owner) if v.get('type')=='GENERIC'])
def live(force):
    os.umask(0o077);report=vet()
    with tempfile.TemporaryDirectory(prefix='sdmodel.') as tmp:
        root=Path(tmp);work=root/'work';work.mkdir();prepare(work)
        c=Trial(report,root,fresh(),'model');c.folder=private_folder();print(c.folder,flush=True)
        c.args[1]=str(plugin(root/'pipe/src',c.folder))
        c.args.extend(['--model','claude-antigravity--gem-4-neon','--effort','low'])
        with c:
            try:
                c.start()
                print('native launch alias',next(v['model'] for v in c.events if v.get('subtype')=='init'),flush=True)
                active(c,force)
            finally:
                natural(c)
                if (c.folder/'trace.jsonl').exists():view(c.folder,c.ledger())
if __name__=='__main__':
    sdk()
    if sys.argv[1:] in (['--live'],['--force']):live(sys.argv[1]=='--force')
    else:check(not sys.argv[1:],'expected --live')
