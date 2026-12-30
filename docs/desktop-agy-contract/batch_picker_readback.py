"""Read-only evidence for the two distinct parent control windows."""
import json,sqlite3,re
from contextlib import closing
from pathlib import Path

def readback(row,source):
    if (row['stage'],row['name'],row['state'])!=('standard-scope','Picker with two active workers','fail'):return
    requested=row['reason']=='Isolated parent trial · unverified picker'
    if not requested and row['reason']!='Isolated parent trial · original process not uniquely active':return
    directory=source/'picker'
    if not (directory/'guard.jsonl').is_file():return
    db,=(directory/'tmp').glob('seatd-exchange-*/exchange.sqlite')
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro&immutable=1',uri=True)) as conn:
        ledger=[dict(seq=n,ms=ms,op=op,phase=phase,detail=json.loads(info),alias=alias)
                for n,ms,op,phase,info,alias in conn.execute('select seq, at_ms-(select min(at_ms) from exchange), operation, phase, data, correlation from exchange order by seq')]
    def select(op):return [e for e in ledger if e['op']==op and e['phase'] in ('observation','attempt','outcome')]
    if len(select('selectModel'))!=int(requested) or len(select('stopHook'))!=2 or len(select('taskStarted'))!=2 or len(select('taskEnded'))!=2:return
    a,b=select('stopHook')
    starts=select('taskStarted')
    ends=select('taskEnded')
    key=lambda e:(e['detail']['target'],e['detail']['call'])
    if (a['detail']!={'termination':'natural','idle':False} or b['detail']!={'termination':'natural','idle':True}
        or not starts[-1]['seq']<a['seq']<ends[0]['seq']<ends[-1]['seq']<b['seq']
        or {key(e) for e in starts}!={key(e) for e in ends} or len({key(e) for e in starts})!=2
        or not all(e['detail']['outcome']=='completed' for e in ends)):return
    terminal,=select('terminal')
    last=terminal['detail']['step']
    transcript,=(directory/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl')
    rows=[json.loads(line) for line in transcript.read_bytes().splitlines()]
    hooks=[json.loads(line) for line in (directory/'guard.jsonl').read_bytes().splitlines()]
    stops=[h for h in hooks if h['hook']=='Stop']
    assert len(stops)==2 and all(h['reason']=='NO_TOOL_CALL' for h in stops)
    inputs=[r for r in rows if r['type']=='USER_INPUT']
    plans=[r for r in rows if r['type']=='PLANNER_RESPONSE' and r['status']=='DONE']
    tasks=[r for r in rows if r['type']=='GENERIC' and r['status']=='RUNNING']
    assert len(inputs)==len(select('submit'))==1 and len(tasks)==2
    assert len(plans)==3 and [p['model'] for p in plans]==[h['model'] for h in hooks if h['hook']=='PreInvocation' and h['allow']]==['gemini-helium-low']*3
    early=plans[1];word=early['content'].strip()
    assert not early.get('tool_calls') and re.fullmatch(r'MINT[A-F0-9]{6}',word) and word in inputs[0]['content']
    assert plans[-1]['step_index']==last and terminal['seq']>b['seq']
    owner=transcript.parents[2].name
    for task in tasks:
        address=owner+'/task-'+str(task['step_index'])
        assert 'task id: '+address+'\n' in task['content']
        assert sum(r['type']=='SYSTEM_MESSAGE' and 'sender='+address+' ' in r['content'] and 'Command exited with code 0.' in r['content'] for r in rows)==1
    shown=[];total=[];ids=set()
    for name in ('elm','fern'):
        work=directory/'work'
        ids.add((work/(name+'.identity')).read_text().strip())
        assert (work/(name+'.finished')).read_text().strip()=='FINISHED'
        beats=(work/(name+'.txt')).read_text().splitlines()
        assert all(line.split()[0]=='PULSE'+str(i) for i,line in enumerate(beats,1))
        times=[int(line.split()[1]) for line in beats]
        assert times==sorted(set(times)) and times[0]<stops[0]['ns']<times[-1]<stops[1]['ns']
        shown.append(sum(t<stops[0]['ns'] for t in times));total.append(len(times))
    assert len(ids)==2
    if requested:
        control,=select('selectModel')
        failed,=[e for e in select('unavailable') if e['alias']==control['alias']]
        assert a['seq']<control['seq']<failed['seq']<ends[0]['seq']
        assert failed['detail']=={'reason':'uncertain','source':'seatd','cause':'unknown_outcome'}
        assert not select('ack') and not select('interrupt')
        assert 'interactive picker unconfirmed at gesture' in (directory/'switch.log').read_text()
        assert json.loads((directory/'agy/settings.json').read_bytes())['model']=='Gemini Helium (Low)'
        assert row['facts']['correlated'] and row['facts']['same_at_selection']
        assert row['facts']['neon_permits']==row['facts']['picker_inputs']==0
        assert all(x<y<z for x,y,z in zip(row['facts']['before'],row['facts']['at_selection'],total))
        row['facts'].update(gesture_unconfirmed=True,acknowledged=False,model_requests=1,
          binding_attempt_ms=control['ms'],uncertain_ms=failed['ms'],extra_user_steps=0)
    row['original_reason']=row['reason']
    row['reason']='The caller waited for result and idle. The standard adapter held the result until both commands finished. No set_model request reached the binding. No Neon invocation.'
    if requested:
        row['reason']='One set_model arrived during two running shell commands. The native picker gesture was unconfirmed. The caller received a correlated seatd error. Both workers finished. No extra user input or Neon inference.'
    facts=row['facts']
    facts.update(offline_readback=True,early_context=True,early_planner_step=early['step_index'],terminal_step=last,
                 workers=len(ids),pulses_at_first_stop=shown,finished_pulses=total,paired_lifecycle=True,
                 submit_count=len(select('submit')),model_requests=len(select('selectModel')),neon_steps=0,
                 interrupt_requests=len(select('interrupt')),first_stop_idle=False,last_stop_idle=True,
                 elapsed_ms=[[e['op'],e['ms']] for e in ledger if e['phase'] in ('observation','attempt','outcome') and
                             e['op'] in {'ready','submit','ownerRead','taskStarted','stopHook','selectModel','unavailable','taskEnded','terminal'}])
    row['planner']='gemini-helium-low'
