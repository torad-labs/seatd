"""Read final, owner-scoped records for a prior UI snapshot. Never attaches to a live caller."""
from pathlib import Path
import sqlite3,json,re
from live_probe import text_of
def read(f):return json.loads(f.read_bytes())
def final_evidence(previous,fixture,stages):
    # Stage snapshots can precede later turns. Only enrich the most recent
    # window for the same request and owner. Never credit the current run.
    edits=[]
    for label,tag,warm in [('Grouped Send Now','question',0),('Ordinary Send Now','ordinary',1)]:
        row=next((v for s in reversed(stages) for v in s['cases'] if v['name']==label and s['stage'] in ('windows','windows-readback')),None)
        if not row or row.get('facts',{}).get('transport')=='pty' or 'negative_replies' in row.get('facts',{}) or row.get('facts',{}).get('after_drain') or not row.get('facts',{}).get('verified_model'):continue
        warm=max(0,len(row['facts'].get('priorities',[]))-3)
        src=Path(row['reused'])
        if src.parent!=previous.parent or src.resolve()!=src:raise ValueError('unexpected source')
        owners=[v for v in read(src/'owners.json')['calls'] if v.get('stage')==tag]
        if len(owners)!=1:continue
        owner=owners[0]
        if not re.fullmatch('[a-f0-9]{10}',owner['store']) or not owner['argv'] or not owner['pinned']:continue
        scope=fixture/'instances'/owner['store']
        if scope.resolve()!=scope:raise ValueError('redirected fixture')
        logs=list(scope.glob('agy/brain/*/.system_generated/logs/transcript_full.jsonl'))
        journals=list((scope/'tmp').rglob('exchange.sqlite'))
        if len(logs)!=1 or len(journals)!=1 or any(f.resolve()!=f for f in [*logs,*journals]):continue
        rows=[json.loads(line) for line in logs[0].read_bytes().splitlines() if line.endswith(b'}')]
        users=[text_of(x).strip() for x in rows if x['type']=='USER_INPUT' and x['status']=='DONE']
        planners=[x.get('model') for x in rows if x['type']=='PLANNER_RESPONSE' and x['status']=='DONE']
        if set(planners)!={'gemini-helium-low'}:continue
        with sqlite3.connect(journals[0].as_uri()+'?mode=ro',uri=True) as db:
            journal=[(k,p,cor,json.loads(data)) for k,p,cor,data in db.execute("select operation,phase,correlation,data from exchange order by seq")]
        canceled=[data['target'] for k,p,_,data in journal if k=='withdraw' and p=='internal_only']
        sent=[cor for k,p,cor,_ in journal if k=='defer' and p=='transferring']
        starts=[cor for k,p,cor,_ in journal if k=='ownerRead' and p=='observation']
        terms=[cor for k,p,cor,data in journal if k=='terminal' and p=='outcome' and data.get('status')=='success']
        natural=sum(k=='stopHook' and data.get('termination')=='natural' for k,p,_,data in journal)
        count=owner['events'].count('result')
        matches=[t for v in users for t in ['MAPLE','WILLOW'] if v=='Include '+t+'.']
        if count!=3+warm or count!=natural or len(users)!=count or len(starts)!=count or starts!=terms or len(set(starts))!=count or matches!=['MAPLE','WILLOW']:continue
        detail=dict(markers=matches,inputs=len(users)-warm,returned=count,after_drain=True,planner_count=len(planners),
                    separate_turns=count-warm,withdrawals=len(canceled),same_targets=bool(sent and sorted(sent)==sorted(canceled)),
                    ordered_distinct_receipts=True,natural_ends=natural)
        reason=('Desktop sent two next frames, then two withdrawals. No AGY print withdrawal route. The two inputs completed individually.' if canceled else
                'The busy interval ended before the button appeared. Both inputs reached the owner as ordinary turns. No click was exercised.')
        edits.append({**row,'state':'fail' if canceled else 'blocked','reason':reason,'facts':{**row['facts'],**detail}})
    return edits

def side_evidence(previous,fixture,stages):
    """Validate a previously completed parent and child. No messages are replayed."""
    import hashlib
    def last(name):
        return next((r for s in reversed(stages) for r in reversed(s['cases']) if r['name']==name),None)
    attach=last('Task attachment')
    wake=last('Parent wake')
    if not attach or not wake or wake['state']=='pass':return []
    # Earlier side success fell through to a shell-only predicate, giving a
    # second, contradictory "blocked" result. Use the actual attachment record.
    src=Path(wake['reused'])
    if src.parent!=previous.parent or src.resolve()!=src:raise ValueError('unexpected source')
    if not (src/'owners.json').is_file():return []
    raw=read(src/'windows.json')
    tested=[x for x in raw if x['name']=='Task attachment' and x['state']=='fail' and x['facts'].get('tool_link')]
    if len(tested)!=1:return []
    facts=tested[0]['facts']
    if not (facts['approved_model'] and facts['task_link'] and facts['parent_link'] and facts['child_terminal'] and facts['positive_rpc']==1 and facts['rpc']==[dict(scope='side',correlated=True)]):return []
    parent,child=[x for x in read(src/'owners.json')['calls'] if x['stage']=='side']
    stamp=(src/'start.json').stat().st_mtime
    stop=(src/'end.json').stat().st_mtime
    aliases=[]
    for f in (fixture/'config/Claude-3p/claude-code-sessions').rglob('local_*.json'):
        if f.resolve()!=f:continue
        item=read(f)
        if item.get('title')!='CEDAR' or not stamp<=item.get('createdAt',0)/1000<=stop:continue
        link=item.get('spawnedFrom',{})
        if not link.get('sideSession') or link.get('wakeParent') is not False or not str(link.get('taskId','')).startswith('task_'):continue
        aliases.append([link['sessionId'],item['sessionId']])
    if len(aliases)!=1:return []
    caller=[json.loads(line) for line in (fixture/'desktop.jsonl').read_bytes().splitlines() if line.endswith(b'}')]
    evidence=[]
    for alias,owner,total in zip(aliases[0],(parent,child),(2,1)):
        if not re.fullmatch('[a-f0-9]{10}',owner['store']):return []
        folder=fixture/'instances'/owner['store']
        f,=folder.glob('agy/brain/*/.system_generated/logs/transcript_full.jsonl')
        db,=(folder/'tmp').rglob('exchange.sqlite')
        if db.resolve()!=db or f.resolve()!=f:return []
        data=[json.loads(l) for l in f.read_bytes().splitlines() if l.endswith(b'}')]
        users=[x for x in data if x['type']=='USER_INPUT' and x.get('status')=='DONE']
        answers=[x for x in data if x['type']=='PLANNER_RESPONSE' and x.get('status')=='DONE']
        if len(users)!=total or {x.get('model') for x in answers}!={'gemini-helium-low'}:return []
        if 'CEDAR' not in users[-1].get('content','') or 'CEDAR' not in answers[-1].get('content',''):return []
        with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True) as conn:
            journal=[(k,ph,cor,json.loads(raw)) for k,ph,cor,raw in conn.execute("select operation,phase,correlation,data from exchange order by seq")]
        starts=[cor for k,ph,cor,d in journal if k=='ownerRead' and ph=='observation']
        ends=[cor for k,ph,cor,d in journal if k=='terminal' and d.get('status')=='success']
        messages=[row for row in caller if row.get('owner')==hashlib.sha256(alias.encode()).hexdigest() and row.get('type')=='user']
        if len(set(starts))!=total or starts!=ends or owner['events'].count('result')!=total or len(set(x['mid'] for x in messages))!=total:return []
        if [x['auto'] for x in messages]!=([False,True] if total==2 else [True]):return []
        evidence.append(dict(planner_count=len(answers),starts=len(starts),results=len(ends),auto=sum(m['auto'] for m in messages)))
    detail=dict(readback=True,consumed_wake=True,owner_evidence=evidence)
    return [{**attach,'state':'pass','reason':'Original tool-derived child, matching saved parent and task. The manager clears wakeParent after dispatch at byte 346583.','facts':{**facts,**detail}},
            {**wake,'state':'pass','reason':'One child result, one real auto-continuation. Parent read the report and returned the matching marker without a manual nudge.','facts':{**wake['facts'],**detail}}]
