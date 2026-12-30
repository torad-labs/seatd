"""Select the latest assertion for each stable case. Keep original evidence beside it."""
from pathlib import Path
from collections import Counter
import json, os
def load(path):return json.loads(path.read_bytes())
# This source explicitly omitted the plugin mount in one comparison arm.
# Exclude that one input before selection, history and totals, including copies.
def active_stages(root, stages=None):
    def include(stage, row):
        if (stage['stage'],row['phase'],row['name']) != (
                'standard-tools','live','Workspace pre-input SDK registration'):
            return True
        origin=Path(row.get('reused',stage.get('reused',root)))
        if origin.parent!=root.parent or origin.resolve()!=origin or origin.stat().st_uid!=os.getuid():
            raise ValueError('missing provenance')
        return load(origin/'start.json')['digest']!='1b30d6147dbd4e62b068301ae3dd577fa1595742297fbe95032961ba76358a49'

    result=[]
    for stage in load(root/'stages.json') if stages is None else stages:
        cases=[row for row in stage['cases'] if include(stage,row)]
        if cases or not stage['cases']:
            result.append(dict(stage,cases=cases))
    return result

def identity(stage,row):
    phase=row['phase'];name=row['name']
    if stage.startswith('standard-'):return phase+' · standard',stage+' / '+name
    if phase=='ui':
        if name in ('windows','Profile or display guard'):name='Existing private Desktop profile'
        if name=='Desktop connector call':name='Desktop-hosted list_sessions call'
        return ('ui · PTY' if row.get('facts',{}).get('transport')=='pty' else 'ui · print'),name
    if stage in ('provenance','continuation-source'):return 'offline','Source integrity during invocation'
    if phase=='live':return ('live · PTY' if stage in ('picker','native-steer','interactive-steer') else 'live · print'),stage+' / '+name
    return 'offline',stage+' / '+name
def reconcile(path,stages):
    original=path
    history={}
    source={}
    while True:
        assert path.parent==original.parent and path.resolve()==path and path.stat().st_uid==os.getuid() and path not in source
        source[path]=load(path/'start.json')['digest']
        if not (path/'prior.json').exists():break
        path=Path(load(path/'prior.json')['directory'])
    def entry(row,stage,root):
        r=dict(row);r['stage']=stage
        address=Path(r.get('reused',root))
        if address not in source:raise ValueError("missing provenance")
        image=r.get('image')
        if image:
            f=address/image
            if not f.is_file():f=root/Path(image).name
            if f.is_file() and f.resolve().parent in source:r['image']=str(f)
            else:r.pop('image',None)
        if address!=original:r['reused']=str(address)
        mode,label=identity(stage,r)
        r['mode']=mode
        r['case_id']=mode+' / '+label
        r['source_digest']=source[address]
        r['source_index']=len(source)-list(source).index(address)
        if r['phase']=='ui' and label in ['Existing private Desktop profile','Desktop-hosted list_sessions call']:r['name']=label
        facts=r.get('facts',{})
        if facts.get('verified_model') or facts.get('planner')=='gemini-helium-low':
            r['planner']='gemini-helium-low'
        return r
    # Keep the original raw phase outcomes. A later reducer may separately
    # recover facts from the same run. No measurement gets a new timestamp.
    seen=set()
    effective={}
    for root in reversed(source):
        for st in active_stages(root,stages if root==original else None):
            for raw in st['cases']:
                r=entry(raw,st['stage'],root)
                ident=r['case_id']
                key=(ident,r['source_index'],r['state'],r['reason'])
                if key in seen:continue
                seen.add(key)
                if ident in effective:
                    prev=effective[ident]
                    if r['source_index']<prev['source_index']:continue
                    if prev['state']!='pass' or prev['phase']!='offline' or r['state']=='skipped':
                        history.setdefault(ident,[]).append(prev)
                effective[ident]=r
    return list(effective.values()),history
