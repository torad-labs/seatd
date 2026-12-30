"""Independent per-scenario evidence checks for fresh native trials. Never read a previous run."""
import json
from pathlib import Path
from collections import Counter
import proof

def expect(fact, reason):
    if not fact:
        raise ValueError(reason)

def turn(note):
    name=note['case']
    if name=='Control matrix':
        return note.get('count')==110 and note.get('added_inputs')==0
    if name in ('combined','visible','reopened'):
        return note.get('status')=='journal reconciled' and note['results']==dict(combined=3,reopened=2,visible=3)[name] and note['journal']>note['attempts']
    if name=='Resume':
        return note.get('status')=='same owner ID, no replay on initialization'
    if note.get('result_count')!=1 or note.get('input_matches')!=1 or note.get('states')!=['running','idle']:
        return False
    if name=='Question stop':
        return (note.get('cooperative') is True and note.get('stop_causes')==['custom_hook'] and
                note.get('control_confirmed') and note.get('interrupt_requested') and note.get('followup_planner_steps')==0 and
                (note.get('trigger')!='visible question' or note.get('answer_withdrawn')))
    if not note.get('result_matches') or note.get('terminal')!='success' or note.get('status')!='owner matched':
        return False
    if name.startswith('Read isolated'):
        return note.get('read_confirmed') and note['callbacks']==['reviewed','scoped read','reviewed','cancelled']
    b=note.get('batch',{})
    n=5 if name=='Five held messages' else 2
    return (b.get('eligible_count')==b.get('native_input_count')==b.get('matched_receipts')==b.get('hook_submissions')==b.get('distinct_ids')==n and
            b['ordered_caller_pickup'] and b['exact_order'] and b['clicked'] and b['caller_kept_C'] and not b['late_C_at_owner']
            and not b['interrupt_count'] and b['one_original_terminal_only'] and not any(b['refusals_by_eligible_id'])
            and b['wire_order']==list('BDEFA' if n==5 else 'BA') and b['status']=='owner matched')

def active(folder,force):
    data=proof.load(folder,'outcomes.json')
    def row(value):return proof.one(data,'label',value)
    before=row('active before click')
    mid=row('second turn idle')
    final=row('natural exits')
    samples=[x['processes'] for x in (before,mid,final)]
    expect(len(set(before['tasks']))==2 and all(len(jobs)==2 for jobs in samples),'missing pair')
    for a,b,c in zip(*samples):
        expect(a['key']==b['key']==c['key'] and a['alive'] and not c['alive'] and c['finished'] and 0<a['pulses']<b['pulses']<=c['pulses']==76,'no worker continuity')
    expect(mid['initializations']==1 and mid['planner']['visible'] and mid['planner']['context'],'context not retained')
    changed=mid['model_changed']
    expect(changed==proof.one([x for x in data if x.get('label')=='addressed control'],'action','set_model')['admitted'],'picker and planner disagree')
    if force:
        sent=row('force outcome')
        expect(sent['owner_order']==['other','A','B'] and sent['receipts']==[[0,'started'],[1,'started']] and not sent['results'] and not sent['interrupts'],'force mismatch')
    return dict(still_running_at_next_planner=mid["same_progressing"],switched=changed,planner=mid['planner']['model'],workers=2,pulses=[[x['pulses'] for x in jobs] for jobs in samples],forced=force)

def resume(folder):
    rows=proof.load(folder,'model.json')
    expect([x['stage'] for x in rows]==['fresh','resumed'] and rows[1]['owner_preserved'] and rows[1]['prior']==1,'resume identity')
    expect([x['model'] for x in rows]==['gemini-4-neon-low','gemini-4-carbon-low'] and all(x['expected_answer'] and x['matched_result'] and x['received']==1 for x in rows),'resume context')
    return dict(owners=1,processes=2,answers=2,context=True)

def tasks(folder,child):
    outcome=proof.tasks(folder,child)
    ledger=proof.load(folder,'journal.json')
    events=proof.load(folder,'timeline.json')
    expect(len(ledger)==sum(r['channel']=='Binding' for r in events),'independent journal readback count')
    rows=proof.load(folder,'outcomes.json')
    def select(op,phase='observation'):
        return [json.loads(v['data']) for v in ledger if v['operation']==op and v['phase']==phase]
    started=select('taskStarted')
    ended=select('taskEnded')
    stops=select('stopTask','attempt')
    expect(len(stops)==2 and stops[0]==stops[1] and stops[0]['isByPerson'],'person button and repeated click')
    expect(len({x['target'] for x in started})==len({x['call'] for x in started})==2,'two unique task targets')
    pairs=lambda values:sorted((v['target'],v['call']) for v in values)
    expect(pairs(started)==pairs(ended),'task tool identity drift')
    expect(proof.one(ended,'outcome','stopped')['target']==stops[0]['target'],'stopped wrong task')
    expect(proof.one(ended,'outcome','completed')['target']!=stops[0]['target'],'sibling lost')
    outcome.update(journal_matched=len(ledger),capture_records=len(events),person_clicks=2)
    if child:
        expect(proof.one(rows,'label','withdrawn')['matching'],'wrong child decision withdrawn')
        expect([x.get('termination') for x in select('stopHook')].count('custom_hook')==1,'no unique scoped termination')
        outcome.update(native_stop='custom_hook',withdrawn=True)
        for name in ['set_model','set_task_model']:
            choice=proof.one([r for r in rows if r['label']=='control reply'],'action',name)
            outcome[name]=choice['success']
    return outcome

def evaluate(key,folder):
    methods=dict(picker=proof.models,peers=proof.peers,nested=proof.nested,shell=lambda p:tasks(p,False),child=lambda p:tasks(p,True),resume=resume,
                 print_model=lambda p:active(p,False),force=lambda p:active(p,True))
    if key in methods:return methods[key](folder)
    if key=='settings':
        evidence=proof.load(folder,'settings.json')
        expect(evidence['one_init'] and all(x['expected_answer'] and x['matched_result'] and x['received']==1 for x in (evidence['first'],evidence['second'])),'unmatched settings trial')
        first=evidence['first']['model'];second=evidence['second']['model']
        expect(first=='gemini-4-neon-low' and second in (first,'gemini-4-carbon-low'),'unexpected planner')
        return dict(changed=first!=second,first=first,second=second)
    if key=='wire_stop':
        events=proof.load(folder,'timeline.json')
        ledger=proof.load(folder,'journal.json')
        expect(len(ledger)==sum(r['channel']=='Binding' for r in events)>0,'missing journal rows')
        expect({r['channel'] for r in events}>={'Desktop write','Desktop receive','AGY hook request','AGY hook response','AGY stdin attempt','AGY stdout'},'missing evidence channels')
        expect([json.loads(r['data'])['termination'] for r in ledger if r['operation']=='stopHook']==['custom_hook'],'native stop reason')
        expect([json.loads(r['data'])['status'] for r in ledger if r['operation']=='terminal']==['success'],'wire result drift')
        return dict(native_result='success',termination='custom_hook',journal_matched=len(ledger),records=len(events))
    x=proof.tools(folder)
    if key=='refresh':expect(x['warmup'],'missing old catalog')
    return x
