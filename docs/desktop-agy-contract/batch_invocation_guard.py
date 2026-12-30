"""Test-only AGY PreInvocation budget. Installed solely in the disposable trial."""
import fcntl,hashlib,json,os,sys,time
from pathlib import Path

LOW='gemini-helium-low'
SECOND='gemini-4-neon-low'

def label(raw):
    return hashlib.sha256(raw.encode()).hexdigest()[:16]

def verdict(state,event):
    owner=event['rootConversationId']
    child=event['conversationId']
    assert owner and child
    model=event.get('modelName')
    key=label(child)
    root=label(owner)
    reason=event.get('terminationReason')
    hook=event['hookEventName']
    with (state/'guard.jsonl').open('a+') as file:
        fcntl.flock(file,fcntl.LOCK_EX)
        file.seek(0)
        previous=[json.loads(line) for line in file]
        permits=[r for r in previous if r.get('allow') and r['hook']=='PreInvocation']
        armed=(state/'selection').exists()
        if hook=='Stop':
            ok=True
        elif hook=='PreInvocation' and (not previous or previous[0]['root']==root):
            # After the selection, even a task-completion wake must not
            # consume a second Neon invocation. Never persist input text.
            ok=owner==child and ((not armed and model==LOW and len(permits)<4)
              or (armed and model==SECOND and not any(x['model']==SECOND for x in permits)))
        else:ok=False
        record=dict(ns=time.monotonic_ns(),hook=hook,root=root,actor=key,allow=ok,
                    model=model if model in (LOW,SECOND) else 'other',armed=armed,
                    reason=reason if reason in ('NO_TOOL_CALL','TERMINAL_CUSTOM_HOOK','CANCELLED') else None)
        print(json.dumps(record),file=file,flush=True)
    return {} if ok else {'terminationBehavior':'terminate'}

if __name__=='__main__':
    print(json.dumps(verdict(Path(__file__).parent,json.load(sys.stdin))))
