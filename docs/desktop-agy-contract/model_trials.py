"""Only an explicit idle close and resume, never an implicit live replacement."""
from task_trials import START,SWITCH,oracle
from matrix import Session,check,encode,fresh,now,steps,text_of,vet
from wire_capture import private_folder
import json,os,tempfile,sys,secrets
from pathlib import Path

def observe(session,prompt,want):
    first=len(steps(session.owner))
    uid=fresh()
    session.send(encode('turn',id=uid,session=session.sid,content=[prompt]))
    started=now()
    while True:
        item=session.receive(started+48)
        if item['type']=='control_request':session.callback(item,'deny')
        if uid in session.terms and item.get('state')=='idle':break
    observed=steps(session.owner)[first:]
    incoming=[text_of(v) for v in observed if v['type']=='USER_INPUT']
    answers=[v for v in observed if v['type']=='PLANNER_RESPONSE' and v.get('status')=='DONE' and text_of(v)]
    check(incoming==[prompt] and len(answers)==1,'wrong input or answer count')
    answer=text_of(answers[0]).strip()
    check(session.terms[uid].get('result','').strip()==answer and len([f for f in session.events if f.get('user_message_uuid')==uid and f.get('type')=='result'])==1,'answer mismatch')
    return dict(model=answers[0].get('model'),expected_answer=answer==want,matched_result=True,received=len(incoming))

def run():
    os.umask(0o077)
    report=vet();folder=private_folder();print(folder,flush=True)
    with tempfile.TemporaryDirectory(prefix='sdmodel.') as tmp:
        root=Path(tmp);(root/'work').mkdir()
        key="ROSE"+secrets.token_hex(3).upper()
        results=[];owner=None
        for name,model,prompt in [('fresh',START,'No tools. Reply only '+key+'.'),('resumed',SWITCH,'No tools. Repeat just the exact previous answer.')]:
            c=Session(report,root,fresh(),name,resume=owner)
            c.args+=['--model',model]
            with c:
                c.start()
                info=next(v for v in c.events if v.get('subtype')=='init')
                previous=len([z for z in steps(c.owner) if z['type']=='USER_INPUT'])
                result=observe(c,prompt,key)
                c.close()
                result.update(stage=name,requested=model,init=info.get('model'),prior=previous,owner_preserved=owner==c.owner if owner else None)
                results.append(result);owner=c.owner
                print(result,flush=True)
                (folder/'model.json').write_text(json.dumps(results,indent=2))
if __name__=='__main__':
    oracle()
    if sys.argv[1:]==['--resume']:run()
    else:check(not sys.argv[1:],'expected --resume or no argument')
