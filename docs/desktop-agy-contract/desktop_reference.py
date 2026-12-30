"""Run selected installed Desktop functions in memory. No Electron launch, transport, account or project data."""
import json,subprocess,shutil,tempfile
from desktop import alljs,digest,base
from functools import lru_cache

@lru_cache(maxsize=1)
def code():
    pins={'app.asar':'8ea4efa264c15b0ef35dcc16a95bc3f77c5f29e5a2a4d0cb7e174967baa4b63a','ion-dist.asar':'a8a0e1d8cf8704c778ba59615a41fe8c000df180530e9f3e19828da3d78594ff'}
    if any(digest(base/k)!=v for k,v in pins.items()):raise RuntimeError('review Desktop version before running')
    bundles={}
    names='cce09bf6c c4324c043 c39f31ec0 c73198ea4 cef1e6037 m27u34zt ojsprf27 o0kxq0e1 n6h1j8pz cd9rah4i'.split()
    for f,k,o,s in alljs():
        for part in names:
            if part in k:bundles[part]=(s,f+' / '+k)
    sites=[]
    def cut(part,lo,start,end):
        s,member=bundles[part]
        a=s.index(start.encode(),lo,lo+250)
        b=s.index(end.encode(),a+1,a+6000)
        sites.append(dict(member=member,start=a,end=b))
        return s[a:b].decode()
    def mgr(*args):return cut('m27u34zt',*args)
    # Only lexical dependencies for the selected plain, root, active, local, unblocked branch.
    source=[
      cut('c4324c043',380,'function cr(','function UE('),cut('c39f31ec0',88265,'function nb(','var lf='),
      cut('c39f31ec0',178080,'function is(','function uE('),cut('c73198ea4',11900,'async function YF(','function hc('),
      # Keep pressed row separate from the group all the way into LV.
      'const fire=(e,L,E)=>{const R=false,F=false;return ('+cut('c39f31ec0',180060,'()=>{R||F||L===void 0','),H=R||F')+')()};',
      'const together=(fl,cI)=>{const Oi=false;return '+cut('cce09bf6c',1533180,'(e,t)=>{cI(t??OD(e)', '),Yp=')+'};',
      'const grouped=(transport)=>{const e=()=>transport,r=r1,A1=()=>()=>true,KC=0,wP=v=>v;return '+cut('c73198ea4',12422,'async i=>{var{ref:a,uuid:o,together:s', 'var f=!r2(o)')+'}};',
      cut('c73198ea4',14030,'async function r1(','function tO('),
      cut('cd9rah4i',6413080,'var Z$s=','var $$s='),
      'const register='+cut('cd9rah4i',8923220,'function(e,t){let n="capabilities"',',exports.eLn')+';',
      'const claimed='+cut('n6h1j8pz',493454,'function(e,{msg:t})',',exports.$o')+';',
      'const take='+cut('n6h1j8pz',588203,'function(e)',',exports.ss')+';',
      'const readNow='+cut('o0kxq0e1',34959,'function(e,t)',',exports.W=')+';',
      mgr(1558750,'var lU=','function jme('),mgr(1560670,'function Fme(','var Ime='),
      mgr(1621380,'function Vme(','var Hme='),mgr(1295750,'function fL(','var pL='),
      'const make=(we,Ce,ae,Se)=>{const g=true,N=false,i={},p={},re=[],n="",me=null,de=null;',
      mgr(1603870,'let Te=','p.messageBuffer.push')+'return Te};',
      'const manager={',mgr(1632320,'promoteQueuedMessage(','promoteUnpressed(')+',',
      mgr(1636300,'async sendSteeredNow(','logSendNow(e,n,r,i,a){')+',',
      mgr(1640400,'async askReadNow(','noteQueuedInClaudeCode(')+',',
      mgr(3390700,'enqueueCliInput(','noteCliInput(e,n,r){')+',',
      mgr(3390940,'noteCliInput(e,n,r){','armPeerDeliveryDeadline(e,t,n){')+',',
      'logSendNow:noop,contextRows:{writeAheadOf:noop},inputKeepsSessionHere:noop, persistWaitingInput:noop, emitSessionUpdated:noop};',
      'const query={',cut('ojsprf27',293015,'async cancelAsyncMessage(','async updateQueuedMessage(')+',',
      cut('ojsprf27',293170,'async updateQueuedMessage(','async seedReadState(')+'};',
      'const hG={',cut('cef1e6037',39485,'async updateQueued(',',async readFile(')+'};',
    ]
    return '\n'.join(source),sites
# No capability guessed. The caller passes the recorded initialize response and selects a queue fixture.
fixture=r"""
const noop=()=>{}, no=()=>false, empty=()=>({}), ja=no, Jn=no,bg=null;
const t={$I:Q$s,HMn:{info:noop,warn:noop},Acn:noop,ms:noop,v2t:()=>'' ,Gi:noop};
const v={sr:take,$n:claimed,jl:noop,$l:noop},o={Tn:noop},q={ct:no,st:no,zt:noop,Pt:noop},K={R:no,S:noop,nt:()=>true};
const g={Vt:readNow,Wt:()=>[],Ht:noop},C={g:no},G={D:no},bp=no,vp=no,tU=empty,bn={ct:noop},U9=noop;
const Ue={a:empty,m:empty,p:empty,l:noop,s:noop,c:no},O={C:empty,D:empty,w:empty},iL=empty,Ee={i:no,d:()=>null},_f=noop,l8=noop,o4e=noop,he={a:no},id=noop;
const Wt=noop,Hu=noop,Co=()=>true,n9=noop,$w=noop,yv=noop,gV=noop,OD=(s,i)=>[s,i];
const waiting=new Set(),sk=()=>[...waiting],ev={getState:()=>({joinQueuedMessage:(s,n)=>waiting.delete(n)})};
const out=[],bridge=[],queue=[],sid="session",s={f:x=>x,sessionId:sid,query,isRunning:true,backend:{kind:"local"},messageBuffer:[],inputStream:{
 enqueue:f=>{
    queue.push(f);out.push({type:"user",label:f.uuid,priority:f.priority??null,fields:Object.keys(f),content:f.message.content});
    if(!arrived){
      arrived=out.length;
      rows.push({...rows[0],id:"C"});
    }
 },
 remove:k=>{let i=queue.findIndex(x=>x.uuid===k);if(!options.removable||i<0)return false;queue.splice(i,1);return true}
}};
register(query,{capabilities:options.capabilities});
query.request=async x=>{out.push({type:x.subtype,label:x.message_uuid??null,priority:x.priority??null,waiting:x.waiting});return {response:{outcome:options.outcome,cancelled:false}}};
const deps=manager.deps={getSession:()=>s,exitKeepsQueue:no,steerEscalationBlocker:noop,asidesCancel:noop,sessionAnnouncer:noop,
 steerDetachSchedulerDetachToolsForSendNow:noop,steerDetachScheduler:{scheduleSteerDetach:noop},agedInputHold:{holdForAge:no},waitingInputRecorder:{exitKeepsQueue:no},
 flushHeldSteers:x=>fL(deps,x),enqueueCliInput:manager.enqueueCliInput.bind(manager),holdSteer:(s,x)=>((s.heldSteers??={entries:[]}).entries.push(x)),emitSessionUpdated:noop,persistWaitingInput:noop,inputKeepsSessionHere:noop};
manager.flushHeldSteers=deps.flushHeldSteers;
hG.sendSteeredNow=(...a)=>manager.sendSteeredNow(...a);
hG.promoteQueued=(...a)=>manager.promoteQueuedMessage(...a);
hG.capabilities={sendSteeredNow:typeof hG.sendSteeredNow==="function"};
const transport={capabilities:hG.capabilities,async updateQueued(...a){const result=await hG.updateQueued(...a);bridge.push([a[1],a[2].priority,result]);return result}};
let arrived;
const rows=options.labels.map(id=>({id,items:[],waitingLane:options.deferred?"queued":"steer",awaitingPickup:true}));
const click=VA(rows,true).find(e=>nb(e,true)&&XF(e,{sendTogether:noop})),snapshot=click.sentTogether.slice(is(click.sentTogether,options.accepted?{A:"accepted"}:{})+1);
for(const {id} of rows){
 if(options.accepted&&id==="A")continue;
 let msg=make(id,[{type:'text',text:options.equal?'A':id}],sid,options.deferred?undefined:"next");
 s.messageBuffer.push(msg);
 if(options.deferred){waiting.add(id);(s.deferredSends??=[]).push({msg,initiator:'user',machineSent:false})}
 else if(Fme({steerIsHoldable:true,escalateNow:false,sendNow:false})==="nextStep"){deps.holdSteer(s,{msg,initiator:'user',machineSent:false});fU(s,true)}
}
const before=out.length;
let renderer,pressed,passed,selected;
if(options.pressed){
 const row=VA(rows,true).find(e=>e.id===options.pressed);
 const suffix=row.sentTogether.slice(is(row.sentTogether,options.accepted?{A:"accepted"}:{})+1);
 if(!suffix.includes(row.id)||!XF(row,{sendTogether:noop}))throw Error("unavailable row");
 let sent;
 const forward=together((uuid,_,promotes,together)=>{
   pressed=uuid;passed=together;
   sent=grouped(transport)({ref:{id:sid},uuid,together,promotes});
 },(ids,run)=>{selected=ids;run()});
 fire(row,{sendTogether:forward},suffix);
 renderer=await sent;
} else renderer=await r1(transport,sid,snapshot,()=>true);
console.log(JSON.stringify({pressed,passed,selected,defaultRow:click.id,snapshot,before,bridge,renderer,out,arrived,afterArrival:VA(rows,true).at(-1).sentTogether,remaining:(s.heldSteers?.entries??[]).map(x=>x.msg.uuid),eligible:Vme(s,query)}))
"""
def decision(capabilities,deferred=False,removable=False,outcome='applied',accepted=False,equal=False,labels=None,pressed=None):
    if not isinstance(capabilities,list) or not all(isinstance(k,str) for k in capabilities):raise ValueError('bad negotiation')
    js,sites=code()
    opts=dict(pressed=pressed,labels=labels or ["A","B"],capabilities=capabilities,deferred=deferred,removable=removable,outcome=outcome,accepted=accepted,equal=equal)
    # Pinned installed functions exist only in the child stdin, never in the catalog.
    src='const options='+json.dumps(opts)+';\n'+fixture.split('const t=')[0]+js+'\nconst t='+fixture.split('const t=',1)[1]
    with tempfile.TemporaryDirectory() as work:
        p=subprocess.run([shutil.which('bun'),'-'],input=src,text=True,cwd=work,env={'HOME':work,'BUN_INSTALL_CACHE_DIR':work},capture_output=True)
    if p.returncode:
        import re
        err=re.search(r'(?:SyntaxError|TypeError|ReferenceError|error): [^\n]+',p.stderr)
        raise RuntimeError(err[0][:100] if err else 'reference execution failed')
    return json.loads(p.stdout)
if __name__=='__main__':
    for caps in [[],['update_queued_message_v1']]:
        for mode in [False,True]:
            print(decision(caps,mode))
