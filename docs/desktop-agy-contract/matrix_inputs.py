"""Build and independently check the exact bytes used by the live caller. No provider I/O."""
from run_output import result_file
import json, subprocess, shutil, uuid, tempfile
from viewer import here
from offline import uid
def check(ok,reason):
    if not ok:raise ValueError(reason)
def encode(kind,**kw):
    with tempfile.TemporaryDirectory() as tmp:
        if kind=="tools" and kw.get("verify"):__import__("pathlib").Path(tmp,"run").mkdir(mode=0o700)
        p=subprocess.run([shutil.which('bun'),str(here/'desktop-client.ts')],input=json.dumps(dict(kind=kind,**kw)),capture_output=True,text=True,cwd=here,env={'HOME':tmp})
        check(p.returncode==0,'Desktop client failed')
    s=p.stdout.rstrip('\n')
    check('\n' not in s and isinstance(json.loads(s),dict),'bad single record')
    return s
def fresh():return str(uuid.uuid4())
def deck(reference=False,session=None,opener=None):
    values=[uid(i) if reference else fresh() for i in range(1,6)]
    if session:values[0]=session
    if opener:values[4]=opener
    return json.loads(encode('deck',reference=reference,id=fresh(),**dict(zip(['session','a','b','c','opener'],values))))
def read(key):
    return json.loads((result_file('offline.json') if key=='offline' else here/(key+'.json')).read_text())
def verify():
    source=read('offline'); catalog=read('operations')
    check(not source['counts']['failed_assertions'] and not source['counts']['fidelity'].get('mismatch'),'incomplete offline evidence')
    check({x['id'] for x in source['rows']}=={x['id'] for x in catalog['desktop_rows']},'catalog diverged')
    expected={r['name']:r['trials'][0]['serialized'] for r in source['rows'] if r['id'].startswith('desktop/controls/out/')}
    result=deck(True)
    check(result['controls']==expected and len(expected)==112,'outbound byte drift')
    for case,ref in zip(result['clicks'],source['clicks'],strict=True):
        check(case['config']==ref['assumptions'] and ref['reference_matched'],'branch mismatch')
        check(case['frames']==[s['serialized'] for s in ref['series']],'click byte drift')
    from desktop_reference import decision
    names=list('ABDEF')
    ref=decision([],labels=names)
    group=result['bigger']; lines=[json.loads(x) for x in group['frames']]
    assert ref['snapshot']==names and ref['before']==group['boundary']==5
    assert ref['afterArrival']==list('ABDEFC') and group['late'] not in group['selected']
    for v,x in zip(lines,ref['out'],strict=True):
        if v['type']=='control_request':
            check(v['request']=={'subtype':x['type'],'waiting':x['waiting']},'notice drift')
        else:
            check(x['label']==names[group['selected'].index(v['uuid'])] and v['priority']==x['priority'] and v['message']['content']==x['content'] and sorted(v)==sorted(x['fields']),'five message drift')
    current=deck()
    check(len({json.loads(s)['request_id'] for s in current['controls'].values()})==112,'duplicate control id')
    for case in current['clicks']:
        ids=case['selected']
        check(len(set(ids))==len(ids) and case['late'] not in ids,'click identity')
        frames=[json.loads(v) for v in case['frames']]
        check([f['uuid'] for f in frames if f['type']=='user'].count(ids[-1])==1 and all(f.get('uuid')!=case['late'] for f in frames),'late delivery')
    for r in source['rows']:
        if r['name'] not in ('can_use_tool','hook_callback') or '/in/' not in r['id']:continue
        request=r['trials'][0]['output'][0]
        reply=r['trials'][1]
        check(encode('callback',id=request['request_id'],request=request['request'],result=reply['original']['result'])==reply['serialized'],'callback drift')
    return source,catalog
if __name__=='__main__':
    src,ops=verify()
    print('Matched 112 control encodings, both live callback encodings and',len(src['clicks']),'source-checked traces')
