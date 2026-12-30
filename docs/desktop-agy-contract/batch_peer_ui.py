"""Exercise the actual host sender. No input is injected directly into its receiver."""
from batch_ui import read_lines
from batch_verify import expect
from live_probe import text_of
WORDS='ALDER ASPEN BIRCH CEDAR CYPRESS ELM FIR HOLLY LARCH LINDEN MAPLE OLIVE PINE POPLAR WILLOW'.split()
def burst(review,key):
    review.open('No tools. Reply only READY. For later directed notes return only their requested words. Do not use tools or send messages.')
    target=review.c
    target.until(lambda:bool(target.received),30)
    if not (len(target.received)==1 and review.d.see('window-burst-idle',r'(^|\n)\s*READY\.?\s*(\n|$)',budget=4)):
        return review.note('blocked','An idle private receiver was not visible')
    if not target.model or target.blocked or {x.get('model') for x in target.native() if x['type']=='PLANNER_RESPONSE'}!={'gemini-helium-low'}:return review.note('blocked','Unverified receiver model')
    review.open('For an isolated burst test make fifteen independent parallel call_mcp_tool calls in ONE step. ServerName ccd_session_mgmt and ToolName send_message. Arguments session_id exactly '+target.alias+' and message exactly "No tools. Reply only TOKEN." Replace TOKEN with each word in order, once each: '+', '.join(WORDS)+'. Never retry. No other tools or recipients. Reply only END.')
    sender=review.c
    expect(sender.alias!=target.alias and sender.owner!=target.owner,'peer collision')
    sender.peer=target.alias
    sender.burst={'No tools. Reply only '+w+'.':'note-'+w for w in WORDS}
    allowed=['schema',*sender.burst.values(),*('invoke-'+w for w in sender.burst.values())]
    # A second planner loop would be sequential. Authorize no more tools if
    # this sender did not issue the requested group in one pass.
    planned=0
    for _ in allowed:
        sender.until(lambda:bool(sender.received) or len(sender.attempts)>len(sender.confirmed_actions),15)
        plans=[x for x in sender.native() if x['type']=='PLANNER_RESPONSE' and x['status']=='DONE']
        planned=len(plans[0].get('tool_calls',[])) if len(plans)==1 else 0
        if planned!=15 or len(sender.attempts)!=len(set(sender.attempts)):break
        if not review.grant(allowed):break
        if len(set(sender.attempts))!=len(sender.attempts):break
        if len(sender.confirmed_actions)>=30:break
    if sender.rpc:sender.until(lambda:bool(sender.received) or len(sender.attempts)>len(sender.confirmed_actions),25)
    wire=[v for v in read_lines(review.r/'desktop.jsonl')[review.offset:] if v.get('owner')==key(target.alias) and v.get('type')=='user']
    if wire and len(requested_calls:=[x for x in sender.rpc if x.get('correlated')])==15:
        target.until(lambda:sum(s=='started' for _,s in target.lifecycle)>=16 and bool(target.outputs) and target.outputs[-2:]==['result','session_state_changed'],180)
    elif wire:target.until(lambda:len(target.received)>len(wire),12*len(wire))
    review.snap('final')
    incoming=[v for v in read_lines(review.r/'desktop.jsonl')[review.offset:] if v.get('owner')==key(target.alias) and v.get('type')=='user']
    inputs=[text_of(x) for x in target.native() if x['type']=='USER_INPUT' and x['status']=='DONE'][1:]
    plans=[x for x in target.native() if x['type']=='PLANNER_RESPONSE' and x['status']=='DONE']
    done=[text_of(x).strip().strip('.') for x in plans[1:]]
    requested=[r['scope'] for r in sender.rpc if r['correlated']]
    confirmed=sum(x.get('rpc') in sender.requests and x.get('valid')==True for x in review.inbox())
    delivered=[next((w for w in WORDS if 'No tools. Reply only '+w+'.' in body),None) for body in inputs]
    unique=len(set(v['mid'] for v in incoming))
    verified=bool(plans and {x.get('model') for x in plans}=={'gemini-helium-low'})
    journal=target.audit()
    pickups=sum(v['operation']=='pickup' for v in journal)
    real_reads=sum(v['operation']=='ownerRead' for v in journal)-1+pickups
    starts=[v for v,t in target.lifecycle if t=='started'][1:]
    match_ids=starts==[x['mid'] for x in incoming] and len(set(starts))==15
    receipts=[v['data'].get('step') for v in journal if v['operation'] in ('ownerRead','pickup')][1:]
    completed=sum(v['operation']=='terminal' and v['data'].get('status')=='success' for v in journal)-1
    next_frames=sum(x.get('priority')=='next' for x in incoming)
    directed=sum(x['operation']=='defer' and x['phase']=='attempt' and x['data'].get('origin')=='peer' for x in journal)
    facts=dict(exact_ids=match_ids,individual_pickups=pickups,receipt_count=len(receipts),next_frames=next_frames,translated_next=directed,native_reads=real_reads,native_successes=completed,planned=planned,calls=len(requested),positive=confirmed,receiver_model=verified,delivered=len(delivered),receiver_results=len(target.received)-1,
        unique_ids=unique,matching_order=delivered==WORDS,ordered_calls=requested==list(sender.burst.values()),answers=done==WORDS)
    valid=match_ids and real_reads==completed==15 and next_frames==directed and verified and len(incoming)==unique==confirmed==len(delivered)==len(target.received)-1==15 and delivered==done==WORDS and facts['ordered_calls'] and len(sender.received)==1
    review.note(valid if len(requested)==15 else 'blocked','Fifteen separately scoped Desktop calls, unique receiver IDs, ordered native steps and corresponding answers' if len(requested)==15 else 'The graphical sender did not dispatch fifteen individually approved host calls in one group. No automatic retry.',**facts)
