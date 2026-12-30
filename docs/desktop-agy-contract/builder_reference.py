"""Pinned request literals with independent, inert arguments. Never run the surrounding host operations."""
from desktop_reference import code
from desktop import alljs
from pathlib import Path
import subprocess, shutil, tempfile, json

# Only bindings for a single branch. Alternate callers and unknown spreads remain open.
args={
491879:'e="./workspace"',16611:'u={title:"offline",input:{}},f=false',
6413475:'r={method:"GET",url:"https://example.invalid/"}',
4675:'t={environmentId:"offline",requestedAt:stamp}',2012:'n="review"',
98446:'n=first,r="branch"',33172:'',206970:'n={uncommittedHunks:true}',9242:'t="sleep"',
650080:'',100967:'n="."',4186:'',533827:'r="example",i={},o={checked:{plain:true}}',
311540:'e="local-example",t={jsonrpc:"2.0",method:"notifications/initialized"}',448226:'r=()=>"offline"',
68610:'e=[],t=stamp,n=true',
8798706:'e={device:"host-1",workerEpoch:1,epoch:1,tools:[]}',
26455:'n=first,r={heldUserMessageUuids:[second],interruptIfRunning:false}',
2620:'M=()=>"true",b=".",p=false,x=null,r=SANDBOX',
256919:'n="task-7",h="offline",y=first,s=false,Vf=()=>false,f={},g={rr:()=>false},O={Gn:()=>({fields:{}})},i=[],a=null',
1042:'t=[]',14894:'S="Read",t=true',1648375:'n=false',1559042:'t=true,n=false',
257991:'n="task-7",a={},Vf=()=>false,o="example-model",s="low"',
4190:'g="true",s={args:[],cwd:"."},m=()=>({}),i=500,C="offline"',
1096:'e="client"',380800:''
}
def literal(blob,start):
    assert blob[start:start+1]==b'{',start
    level=0
    for i in range(start,start+2048):
        level+=int(blob[i]==123)-int(blob[i]==125)
        if not level:return blob[start:i+1].decode()
    raise ValueError(start)
def builders(rows):
    code()
    selected={s['member'] for r in rows if r['direction'].startswith('D') for s in r['sites'] if isinstance(s,dict)}
    docs={k:s for _,k,_,s in alljs() if k in selected or 'g8tlc' in k}
    def bundle(name):return next(s for k,s in docs.items() if name in k)
    source=['const first="00000000-0000-4000-8000-000000000002",second="00000000-0000-4000-8000-000000000003",stamp="2026-01-01T00:00:00.000Z",items=[];']
    evidence=[]
    def add(name,member,offset,bindings,expr,detail='request literal'):
        source.append('{'+('const '+bindings+';' if bindings else '')+'items.push(('+expr+'))}')
        evidence.append((name,member,offset,detail))
    for r in rows:
        if not r['direction'].startswith('D'):continue
        name=r['name']
        for loc in r['sites']:
            if not isinstance(loc,dict) or loc['offset'] not in args:continue
            i=loc['offset']; k=loc['member'];blob=docs[k]
            pre=args[i]; detail='request literal'
            if i==2620:
                pre=pre.replace('SANDBOX',literal(bundle('g8tlc'),8319))
                detail='command spread from g8tlc6w9 @ 8319'
            if i==8798706:
                pre+=',pTc='+literal(blob,7000040)+',cTc='+literal(blob,6999731)+','+blob[7000149:blob.index(b',_Tc=',7000149)].decode()
            if i==6413475:detail='network spread with supplied method and URL only'
            add(name,k,i,pre,literal(blob,i),detail)
            break
    for name in ('detach_browser_host','offer_browser_host'):
        add(name,'fbdfcfy0',3605,'t='+json.dumps(name),literal(bundle('fbdfc'),3605),'dynamic subtype, empty request')
    ui=bundle('hy9j'); start=ui.index(b'{subtype:i.subtype',788)
    for name,pos,env in [
        ('ui_close',1113,'o={data:"pane"}'),('ui_pane_show',1926,'s={data:"pane"},o="client"'),
        ('ui_panes',2283,''),('ui_pane_focus',1638,'l={data:"pane"},o="client",u='+literal(ui,ui.index(b'{id:l===null',1550))),
        ('ui_focus',2751,'l="button",u={component:"panel",instance_id:"slot",is_held:true},o="client",d='+literal(ui,ui.index(b'{...u,element:',2500))),
        ('ui_scroll',3596,'o={data:{component:"panel",instance_id:"slot",offset:1,by:1,body_rows:5,content_rows:9}},a="client",s='+literal(ui,ui.index(b'{...o.data,client_id:',3303)))]:
        spec=ui[pos:ui.index(b',typedOf:',pos)].decode()+'}'
        add(name,'hy9j',pos,(env+',' if env else '')+'i='+spec,literal(ui,start),'UI wire merge after host validation · '+str(start))
    source.append('console.log(JSON.stringify(items))')
    with tempfile.TemporaryDirectory() as tmp:
        proc=subprocess.run([shutil.which('bun'),'-'],input='\n'.join(source),text=True,capture_output=True,cwd=tmp,env={'HOME':tmp})
        if proc.returncode: raise ValueError('inert builder failed, line '+str(next((i for i in proc.stderr.splitlines() if i.startswith('error:')),'unknown'))[:96])
        result=json.loads(proc.stdout)
    out={}
    for (n,k,i,d),x in zip(evidence,result,strict=True):
        assert x['subtype']==n and n not in out,(i,n)
        out[n]=dict(bundle=k,offset=i,method=d,request=x,fidelity=('partial spread matched' if n=='check_network_request' else 'literal body matched'))
    return out
