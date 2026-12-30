"""Only the Desktop sender and isolated host dependencies are supplied. Live receiver is a fresh real AGY."""
from host_reference import inputs,evaluate
from matrix import Session,encode,vet,fresh,now,check,steps,text_of
from wire_capture import private_folder
import sys,os,json,tempfile
from pathlib import Path

def source(count,session=None):
    req=inputs(count)
    if session:req['session']=session
    rows,sites=evaluate(req)
    check([x['uuid'] for x in rows['sent']]==req['ids'],'different UUID or order')
    frames=[]
    for item in rows['sent']:
        line=encode('delivery',id=item['uuid'],session=req['session'],origin=item['origin'],content=item['message']['content'],timestamp=item['timestamp'])
        check(json.loads(line)==item,'source did not match')
        frames.append(line)
    return req,rows,sites,frames

def offline():
    req,rows,sites,frames=source(15)
    table={x['scenario']:(x['initial'],len(x['sent'])) for x in rows['scenarios']}
    check({k for k,v in table.items() if v==(1,1)}=={'success','failed','lost','quiet','person'},'wake drift')
    check({k for k,v in table.items() if v==(0,1)}=={'busy','suppressed'},'replay drift')
    check(rows['association']['taskId']=='task_review' and rows['association']['sessionId']==req['parent'],'attachment drift')
    req['receipts']=[{'type':'command_lifecycle','state':'started','command_uuid':id} for id in [fresh(),req['ids'][0],*req['ids']]]
    replay,_=evaluate(req)
    check([x['index'] for x in replay['ack']]==list(range(15)) and replay['remaining']==0,'duplicate or missed host start')
    print(len(sites),'installed fragments',len(frames),'distinct source-matched frames, 15 deduplicated starts',table)
class Receiver(Session):
    def group(self,count):
        req,host,_,frames=source(count,self.sid)
        before=len(steps(self.owner));index=len(self.events);begin=len(self.ledger())
        t0=now()
        for line in frames:self.send(line)
        try:
            while True:
                f=self.receive(t0+max(48,12*count))
                if f['type']=='control_request':self.callback(f,'deny')
                if f.get('state')=='idle' and all(k in self.terms for k in req['ids']):break
        finally:
            obs=self.events[index:]
            reads=steps(self.owner)[before:]
            inbound=[z for z in reads if z['type']=='USER_INPUT']
            journal=self.ledger()[begin:]
            req['receipts']=[f for f in obs if f['type']=='command_lifecycle']
            replay,_=evaluate(req)
            ordinals={id:i for i,id in enumerate(req['ids'])}
            values=[x['message']['content'] for x in host['sent']]
            answers=[z for z in reads if z['type']=='PLANNER_RESPONSE' and z.get('status')=='DONE' and text_of(z).strip()]
            facts=dict(eligible=count,received=len(inbound),order=[values.index(text_of(z)) if text_of(z) in values else -1 for z in inbound],
                       owner_steps=[z.get('step_index') for z in inbound],first_receipt_before_assistant=next((z['type']=='command_lifecycle' for z in obs if z['type'] in ('command_lifecycle','assistant','stream_event')),False),
                       sender_acks=[v['index'] for v in replay['ack']],remaining=replay['remaining'],native_answers=len(answers),
                       results=[ordinals.get(z.get('user_message_uuid'),-1) for z in obs if z['type']=='result'],
                       matched_planner=[text_of(z).strip()==self.terms.get(id,{}).get('result','').strip() for id,z in zip(req['ids'],answers)],
                       errors=sum(bool(z.get('is_error')) for z in obs if z['type']=='result'),
                       dispositions=[json.loads(j['data'])['status'] for j in journal if j['operation']=='transport'],
                       elapsed_ms=round(1000*(now()-t0)))
            print(facts,flush=True)
            (self.folder/('delivery-'+str(count)+'.json')).write_text(json.dumps(facts,indent=2))
        check(facts['order']==facts['sender_acks']==facts['results']==list(range(count)) and not facts['errors'] and len(answers)==count and all(facts['matched_planner']),'unconfirmed delivery')
def live(count):
    os.umask(0o077);report=vet()
    with tempfile.TemporaryDirectory(prefix='sddel.') as tmp:
        root=Path(tmp);(root/'work').mkdir()
        with Receiver(report,root,fresh(),'delivery') as c:
            c.folder=private_folder();print(c.folder,flush=True)
            c.start();c.group(1);c.group(count);c.close()
if __name__=='__main__':
    if not sys.argv[1:]:offline()
    elif sys.argv[1:] in (['--pair'],['--burst']):live(2 if sys.argv[1]=='--pair' else 15)
    else:raise SystemExit('invalid trial')
