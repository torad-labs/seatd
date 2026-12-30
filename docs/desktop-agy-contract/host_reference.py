"""Use installed host decisions in memory. Isolated arguments, no app, services, chats or storage."""
from desktop_reference import code
from inspect_sources import members,base
import json,shutil,tempfile,subprocess,sys
from matrix_inputs import fresh,check
def decisions():
    code()
    chunks={k[-11:-3]:b for k,_,b in members(base/'app.asar') if k.endswith('.js') and k[-11:-3] in ('m27u34zt','gtljx7ms','0fhtrsix','n6h1j8pz','c7zw151a','kaih6tec','cd9rah4i')}
    m=chunks['m27u34zt'];s=chunks['gtljx7ms']
    sites=[]
    def cut(key,before,a,z):
        b=chunks[key];i=b.index(a.encode(),before);end=b.index(z.encode(),i+1)
        check(end-i<10000 and i-before<300,'handler drift')
        sites.append([key,i,end])
        return b[i:end].decode()
    def manager(*args):return cut('m27u34zt',*args)
    def helper(*args):return cut('gtljx7ms',*args)
    methods=[manager(337190,'notifyParentOfSideSessionTurn(','cloudNoteContinues('),
      manager(340440,'sideSessionWorking(','wakeMayStartSessions(e)'),
      manager(341455,'wakeHeld(e,n){','handBackWakesInChain('),
      manager(342241,'wakeWaitsForSideSessions(e,t){','notePromptAnnounced('),
      manager(343127,'maybeWakeParentAfterSideSessions(e,n=!1){','};function l_()')]
    assoc=manager(2030400,'let ve={sessionId:e,taskId',',ye=n.proposalId')
    attach=cut('kaih6tec',259978,'function eh(e)','function th(e)')
    create=cut('kaih6tec',277500,'let h=await e.startSideSession(a.sessionId,',',g=sh(')
    hashfn=cut('cd9rah4i',2685424,'function OMr(e)','function kMr(')
    childId=cut('cd9rah4i',8852648,'function(e){let t=[0,1,2,3]',',exports.X2t=')
    join=helper(57382,'function Ln(e,','var Rn=')
    ordinals=manager(240215,'function wd({msg:e})','function Td(')
    coalesce=helper(60702,'function Xn(e)','exports.$=')
    combine=helper(80131,'function(e){let t=0;for(;t<e.length&&Xn',',exports.vn=')
    user=manager(1603664,'let Te={type:"user",uuid:we', ';p.messageBuffer.push(Te)')
    message=helper(59101,'function Kn(', 'function qn(')
    wrap=cut('0fhtrsix',6187,'function(e,t,n){let r=V(t)',',exports.o=')
    check(b'm="cross-session-message"' in chunks['c7zw151a'][1400:1490],'tag drift')
    origin=cut('n6h1j8pz',599100,'function(e,t){if(!xr(e)||t.kind',',exports.zi=')
    side=manager(1615440,'trackPeerInbound(e,t,n){','noteJudgedPeerSend(e,t,n){')
    start=manager(1619892,'notePeerTurnStarted(e,t){','endPeerInbound(e,t,n){')
    lifecycle=manager(3482100,'handleCommandLifecycle(e,n){','settleDeclinedInput(...e){')
    peer=manager(1610874,'async sendPeerMessage(e,n,r){','markPeerMessagesRead(e){')
    check(b'u.sendPeerMessage(f,x,{messageId:n,toolUseId:l?.toolUseId' in chunks['kaih6tec'][337845:338148],'dispatch drift')
    # Dependency results identify the explicit, synthetic local scenarios. Only original branch functions are evaluated.
    js=r'''
const req=JSON.parse(await Bun.stdin.text()),noop=()=>{},no=()=>false,yes=()=>true,kr={randomUUID:()=>crypto.randomUUID()};
const S="Review",e=req.parent,pe=false,W=false,n={proposalId:"task_review",wakeParent:true};
ASSOC;
HASHFN
JOIN
const t={X2:CHILDID,ro:no,fit:yes,wit:yes,Jit:()=>3,LNn:no,HMn:{info:noop,warn:noop},Acn:noop,Gi:noop,Ntt:no,ps:noop,Ui:noop},
K={Dt:x=>x.archived,w:()=>"finished",C:noop,i:noop,vt:no,m:noop,t:noop,nt:yes},g={cn:no,Q:x=>x.busy},ct={o:(c,id)=>c.spawnedFrom?.sessionId===id,r:noop},
D={I:noop,ct:x=>x},o={mr:noop},s_=no,o_=noop,s={bi:a=>({toolUseId:a}),hi:1,gi:3},q={dt:noop},
v={El:no,os:no,u:no,Ml:noop,Fl:noop,wo:noop,zc:ORIGIN},xr=no,vg=noop,dL=noop,Qg=noop,
O={P:noop,Mn:(c,b)=>b.how+":"+(c.report??""),In:()=>0,Fn:x=>x,Pn:()=>[],A:(x,y)=>x.pendingSystemReminder=y,Qt:"Continue the review.",Zt:"Person needed.",C:noop,D:noop,w:noop,m:no},
Ue={p:noop,a:noop,l:noop,m:noop,d:no},iL=noop;
ATTACH
async function launch(toolUseId){
 const a={sessionId:req.parent},m={title:"Review",prompt:req.prompt},l=undefined,p=false,d=undefined,i={wake_when_done:true},u={toolUseId};
 const e={startSideSession:async (owner,options)=>{
    const e=owner,n=options;
    ASSOC;
    return {...options,spawnedFrom:ve};
 }};
 CREATE;
 return h;
}
const created=req.tool?await launch(req.tool):undefined;
class Wake{METHODS}
async function test(scenario){
 const p={sessionId:req.parent},child={sessionId:req.child,spawnedFrom:{...(req.link??created?.spawnedFrom??ve)},sideSessionLastResult:req.report??"FINISHED",sideSessionLastEnding:"finished"},sent=[];
 const w=new Wake();
 Object.assign(w,{deps:{
 getSession:id=>id===p.sessionId?p:id===child.sessionId?child:undefined,linkedFamilyRosterAttachedParentIdOf:()=>scenario==="wrong"?"unrelated":undefined,
 saveSession:noop,saveSessionPromptly:noop,emitSessionUpdated:noop,sessionsShareAPlace:yes,linkedFamilyRosterRefreshLinkedFamilyRoster:noop,
 liveSideSessionsOf:()=>scenario==="person"?[child,{sessionId:req.peer,isRunning:true,spawnedFrom:{...ve}}]:[child],hasAgentRunInProgress:no,clearQueuedFor:no,hasOpenPrompt:()=>scenario==="blocked",sideSessionStartsInFlightGet:()=>0,
 neverStartedChecksSideSessionStarting:no,permissionBrokerHasOnlyMainTurnPendingFor:id=>scenario==="person"&&id===req.peer,permissionBrokerParksSessionOnUser:yes,
 sendMessage:async (to,body,images,opts)=>{sent.push({to,body,origin:opts.origin,uuid:opts.messageUuid,still:opts.stillWanted?.(false)});return {delivered:true};}
 },wakesHolder:p=>p,cloudNoteContinues:no,pausedStill:no,wakeMayStartSessionsWhile:yes});
 if(scenario==="busy")p.isRunning=true;
 if(scenario==="paused")p.stoppedUntilPersonSends=true;
 if(scenario==="muted")child.spawnedFrom.btw=true;
 if(scenario==="detached")child.lineageDetached=true;
 if(scenario==="cap")p.sideSessionWakesSinceUserMessage=3;
 if(scenario==="cut")p.lastTurnCutShort=true;

 if(scenario==="failed"){child.error="review";child.sideSessionLastResult="FAILED";}
 if(scenario==="lost"){child.sideSessionLastEnding="lost";child.sideSessionLastResult=undefined;}
 if(scenario==="suppressed")p.sideSessionWakeTurn=true;
 if(scenario==="running")child.isRunning=true;
 if(scenario==="pending")child.sideSessionReportOwed=true;
 if(scenario==="answer")p.answerBoxRun=true;
 if(scenario==="quiet")child.spawnedFrom.wakeParent=false;
 w.notifyParentOfSideSessionTurn(child,{check:scenario!=="progress"});
 await Promise.resolve();
 const initial=sent.length;
 if(scenario==="suppressed"){p.sideSessionWakeTurn=undefined;w.replaySuppressedSideSessionWake(p);}
 if(scenario==="busy"){p.isRunning=false;w.maybeWakeParentAfterSideSessions(p);}
 await Promise.resolve();
 return {scenario,initial,sent,notes:p.queuedSideSessionNotes?.length??0,note:p.pendingSystemReminder,awaiting:p.wakeWaitsForAnswerBox??false};
}
const scenarios=[];
for(const key of req.cases)scenarios.push(await test(key));
MSG
const wrap=(()=>{let i={n:"cross-session-message"},V=x=>x;return WRAP})();
function encode(p,we,ae,origin,text){
 const i={origin},re=text,me=text,n=text,Ce=Kn(text),N=false,P=false,g=false;
 USER;
 return Te;
}
ORDINALS
COALESCE
const combine=COMBINE;
const receiver={sessionId:req.parent,backend:{kind:"local"},sentUserUuids:new Set(),query:{},peerAckWaiters:new Map()};
const deliveries=[],ack=[],bU=fn=>fn();
class Peers{PEER SIDE START}
class Lifecycle{LIFECYCLE}
const peers=new Peers(),consumer=new Lifecycle();
Object.assign(peers,{deps:{getSession:id=>id===req.parent?receiver:{sessionId:id},held:noop,markOutsideText:noop,saveSession:noop,turnHasNoPersonsWords:no,senderSessionsOf:noop,turnIsPersonsAlone:no,
sendMessage:async(to,text,_,options)=>{const msg=encode(receiver,req.ids[deliveries.length],req.session,options.origin,text);
  deliveries.push(msg);peers.trackPeerInbound(receiver,msg.uuid,options);return {delivered:true,queued:true};}},
 peerTurnWaiters:new Map(),recordPeerReceipt:noop,notePeerReply:noop,noteJudgedPeerSend:noop,takeJudgedPeerSend:noop,sshSenderInBypass:no,
 registerPeerTurnWaiter:()=>({cancel:noop}),finishPeerSend:(_from,_to,_id,r)=>r});
const original=[];
for(const [index,body] of req.words.entries()){
 const from=index%2===0?req.child:req.peer;
 const messageId=crypto.randomUUID();
 original.push(messageId);
 await peers.sendPeerMessage(req.parent,wrap(from,"",body),{messageId,origin:{kind:"peer",from,body}});
 peers.peerTurnWaiters.set(messageId,state=>ack.push({index,state}));
}
Object.assign(consumer,{peerMessageDelivery:peers,openTurnRecords:{onOpenTurnChanged:noop},noteCliTookInput:noop});
const context={session:receiver,sessionId:req.parent,queryObj:receiver.query,startedCommandUuids:new Set()};
for(const frame of req.receipts)consumer.handleCommandLifecycle(context,frame);
function nd(){return false}function cd(){return true}function Wu(){return 0}
receiver.deferredSends=deliveries.slice(1).map(msg=>({msg,initiator:"user",machineSent:true}));
const drain=combine(cte(receiver)).toEnqueue;
for(const x of scenarios)for(const msg of x.sent){
 const content=Ln(req.instruction??msg.body,x.note??"");
 msg.wire=encode(receiver,msg.uuid,req.session,msg.origin,content);
}
console.log(JSON.stringify({scenarios,created,association:ve,sent:[deliveries[0],...drain],ack,remaining:receiver.peerInbound?.size??0}));
'''
    for marker,actual in [('ASSOC',assoc),('HASHFN',hashfn),('JOIN',join),('CHILDID',childId),('ATTACH',attach),('CREATE',create),('METHODS',' '.join(methods)),('ORIGIN',origin),('ORDINALS',ordinals),('COALESCE',coalesce),('COMBINE',combine),('MSG',message),('WRAP',wrap),('USER',user),('PEER',peer),('SIDE',side),('START',start),('LIFECYCLE',lifecycle)]:
        js=js.replace(marker,actual)
    return js,sites
def inputs(n=15):
    return dict(parent='local_'+fresh(),child='local_'+fresh(),peer='local_'+fresh(),session=fresh(),ids=[fresh() for _ in range(n)],
        words=['Delivery '+str(i+1)+'. No tools. Reply only RECEIVED'+str(i+1)+'.' for i in range(n)],
        cases='success failed lost progress busy paused blocked detached cap cut muted wrong suppressed running pending answer quiet person'.split(),receipts=[])
def evaluate(req):
    js,sites=decisions()
    with tempfile.TemporaryDirectory() as home:
        r=subprocess.run([shutil.which('bun'),'-e',js],input=json.dumps(req),text=True,capture_output=True,cwd=home,env={'HOME':home})
        if r.returncode:raise ValueError('\n'.join(l[:110] for l in r.stderr.splitlines() if 'error:' in l.lower() or 'at ' in l and len(l)<100))
    return json.loads(r.stdout),sites
if __name__=='__main__':
    req=inputs()
    req['receipts']=[{'command_uuid':v,'state':'started','type':'command_lifecycle'} for v in req['ids']]
    res,sites=evaluate(req)
    print({v['scenario']:(v['initial'],len(v['sent']),v['notes']) for v in res['scenarios']},len(res['sent']),len(res['ack']),res['remaining'])
