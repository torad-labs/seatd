"""Reduce selected test-owned observations to public counters. Never ingest a wire log."""
import argparse,json
from pathlib import Path
from viewer import here

def load(folder,name):
    d=folder/name
    assert folder.is_dir() and folder.stat().st_mode&0o077==0 and d.is_file() and not d.is_symlink()
    if name.endswith('.jsonl'):return [json.loads(line) for line in d.read_text().splitlines()]
    return json.loads(d.read_bytes())
def one(rows,field,value):
    selected,=[x for x in rows if x.get(field)==value]
    return selected
def models(folder):
    rows=load(folder,'results.jsonl')
    controls=[x for x in rows if x['stage']=='control']
    assert [x['requested'] for x in controls]==['missing','carbon','neon']
    assert not controls[0]['success'] and controls[0]['failure']=='seatd [scope_mismatch'
    assert all(c['inputs_before']==c['inputs_after']==n for n,c in enumerate(controls))
    assert all(c['success'] and c['stored'] and c['source']=='native_picker' and c['selected']=='gemini-4-'+c['requested'] for c in controls[1:])
    replies=[v for v in rows if v['stage']=='answer']
    expected=['gemini-4-neon-low','gemini-4-carbon-low','gemini-4-neon-low']
    assert [x['model'] for x in replies]==expected
    assert all(x['expected_model'] and x['visible'] and x['context'] and x['inputs']==n and x['starts']==1 for n,x in enumerate(replies,1))
    snapshots=[one(rows,'stage',n) for n in ('before','picker','after','switched back','exits')]
    for row in snapshots:
        assert row['tools']==snapshots[0]['tools'] and len(row['tools'])==2
        assert [v['key'] for v in row['jobs']]==[v['key'] for v in snapshots[0]['jobs']]
        assert len(set(v['key'] for v in row['jobs']))==2
    assert all(v['alive'] and not v['finished'] for s in snapshots[:-1] for v in s['jobs'])
    assert all(not v['alive'] and v['finished'] for v in snapshots[-1]['jobs'])
    pulses=[[v['pulses'] for v in s['jobs']] for s in snapshots]
    assert all(0<a<=b<c<d<e==96 for a,b,c,d,e in zip(*pulses))
    tasks=one(rows,'stage','native task IDs')
    assert tasks['identified'] and tasks['started']==tasks['ended']==tasks['distinct']==2
    assert one(rows,'stage','closed')['journal']==['open','selectModel','submit','decision','decision','selectModel','submit','selectModel','submit','close']
    return dict(planners=expected,original_workers=2,pulses=pulses,stages=['before','picker','after','switched back','natural exit'],distinct_tasks=2,matched_task_events=4,permissions=2,extra_inputs=0,retained_context=True,unlisted='seatd scope mismatch before dispatch',shutdown='exit observed')
def tools(folder):
    rows=load(folder,'tools.json')
    catalog=[v for v in rows if v['event']=='catalog']
    assert [v['expected'] for v in catalog]==[32,8248] and catalog[-1]['suffix']
    assert all(v['schema_equal'] and v['actual']==v['expected'] and v['actual_digest']==v['expected_digest'] for v in catalog)
    result=one(rows,'event','result')
    assert result['calls']==1 and result['matched_result'] and result['native_tool_result'] and result['native_answer']
    if any(row['event']=='external' for row in rows):
        assert 'match' in one(rows,'event','external')['methods']
    else:
        call=one(rows,'event','call')
        assert call['exact'] and call['approved_card']
    return dict(description_lengths=[32,8248],schema_equal=True,digest_equal=True,matched_native_result=True,exact_suffix_calls=1,methods=[v['method'] for v in rows if v['event']=='rpc' and v['method'] in ('initialize','tools/list','tools/call')],warmup=any(v.get('old_catalog_present') and v['returned'] for v in rows))
def peers(folder):
    for n in (1,15):
        r=load(folder,f'delivery-{n}.json')
        assert r['eligible']==r['received']==r['native_answers']==len(set(r['owner_steps']))==n
        assert r['order']==r['sender_acks']==r['results']==list(range(n)) and r['errors']==r['remaining']==0
        assert r['matched_planner']==[True]*n
    return dict(separate_runs=[1,15],receipts=16,ordered=True,matched_answers=16,remaining=0,errors=0)
def nested(folder):
    rows=load(folder,'tools.json')
    start=one(rows,'event','child initialized')
    assert start['different_owner'] and start['approved_tool_identity'] and start['parent_matched'] and start['side_session'] and not start['progress_wake']
    assert one(rows,'event','child success')['native_and_visible']
    cont=[r for r in rows if r['event']=='continuation']
    assert [r['source'] for r in cont]==['native child','supplied failure stimulus']
    assert all(v['native_input_and_start_once'] and v['returned'] for v in cont)
    return dict(tool='start_session',native_children=1,host='installed methods on supplied dependencies',correlated=True,success_wakes=1,supplied_failure_wakes=1,progress_wakes=0)
def tasks(folder,agent):
    data=load(folder,'outcomes.json')
    rows=[r for r in data if r['label']=='task row']
    assert len(rows)==4 and all(r['task_type']==('local_agent' if agent else 'local_bash') for r in rows)
    assert sorted(r['status'] for r in rows if r['status'])==['completed','stopped']
    assert not one(data,'label','stale click')['accepted'] and one(data,'label','terminal')['parent_visible']
    assert any(r.get('person') and r.get('success') and r.get('stopped') for r in data)
    common=dict(started=2,stopped=1,completed=1,parent_visible=True,stale_accepted=False)
    if agent:
        views=[r for r in data if r['label']=='child data']
        assert len(views)==2 and all(r['addresses'] and r['unique'] and r['tool_match'] and r['no_cross'] and not r['hidden'] for r in views)
        assert any(r['tool_marker'] and r['text_exact'] for r in views)
        common.update(frames=[v['block_types'] for v in views],duplicate_rows=0,cross_child_rows=0)
    else:
        a=one(data,'label','both running at click')
        b=one(data,'label','after original turn')
        c=one(data,'label','next turn')
        assert a['target']<=b['target']==c['target']<32 and 0<a['sibling']<b['sibling']==42 and b['signal']==1 and b['natural']==0
        common.update(target=[a['target'],b['target'],c['target']],sibling=[a['sibling'],b['sibling'],c['sibling']])
    return common
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    reducers=dict(picker=models,peers=peers,nested=nested,shell=lambda d:tasks(d,False),child=lambda d:tasks(d,True))
    for k in ['sdk','forward','dynamic','refresh','stdio','http']:reducers[k]=tools
    for k in reducers:parser.add_argument('--'+k,type=Path,required=True)
    args=vars(parser.parse_args())
    facts={k:run(args[k]) for k,run in reducers.items()}
    (here/'observations.json').write_text(json.dumps(facts,indent=2)+'\n')
    print(len(facts),'source groups matched')
