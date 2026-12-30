"""Offline reducer. Match private per-probe inputs and native payload fields. Export no raw content or identifiers."""
from live_probe import P,records,read,require,transcript,text_of
from viewer import head,here
import html,sys,json,sqlite3,collections,uuid
from collections import Counter
E=html.escape

class Run:
    def __init__(self,path,tag):
        self.root=P(path);self.tag=tag
        require(self.root.stat().st_mode&0o077==0 and self.root.name.startswith(('seatd-direct.','seatd-probe.')),'not a private run')
        self.frames=records(self.root/'out')
        init=[f for f in self.frames if f.get('type')=='system' and f.get('subtype')=='init']
        require(len(init)==1,'owner ambiguity')
        self.sid=init[0]['session_id']
        self.ack=self.reply(read(self.root/'ids')['initialize'])
        require(self.ack['subtype']=='success','init unavailable')
        if tag=='installed':
            self.owner=next(read(p)['agySessionId'] for p in (self.root/'home/sessions').glob('*.json') if 'lastSyncedUuid' in read(p))
            self.j=[]
        else:
            self.owner=init[0]['native_conversation_id']
            db=next(self.root.glob('run/*/exchange.sqlite'))
            sql=sqlite3.connect('file:'+str(db)+'?mode=ro',uri=True)
            sql.row_factory=sqlite3.Row
            self.j=[dict(r) for r in sql.execute('select * from exchange order by seq')]
            require(all(r['seq']==n for n,r in enumerate(self.j,1)),'journal sequence gap')
        self.steps=records(transcript(self.owner))
        require(len(set(s['step_index'] for s in self.steps))==len(self.steps),'ambiguous step')
    def reply(self,key):
        replies=[f['response'] for f in self.frames if f['type']=='control_response' and f['response'].get('request_id')==key]
        require(len(replies)==1,'missing or duplicate reply')
        return replies[0]
    def window(self,n):
        q=read(self.root/('mock-'+n))
        require(q['generation']==self.sid and q['owner']==self.owner,'wrong generation')
        f=self.frames[q['initial']:q['end']]
        require(all(x.get('session_id',self.sid)==self.sid for x in f),'mixed session frame')
        j=self.j[q['begin_seq']:q['end_seq']]
        s=[x for x in self.steps if q['begin_step']<x['step_index']<=q['end_step']]
        return q,f,j,s

def output_matches(frames,opener):
    return [f for f in frames if f.get('type')=='result' and f.get('user_message_uuid')==opener]
def operation(j,kind,phase,direction='to-translator'):
    return [x for x in j if (x['operation'],x['phase'],x['direction'])==(kind,phase,direction)]
def group(run,name):
    if name=='installed':
        q=read(run.root/'mock-installed')
        require(q['generation']==run.sid and q['owner']==run.owner,'installed mismatch')
        # The first idle ended the old caller too early. Recover subsequent evidence from this generation only.
        f=run.frames[q['initial']:]
        steps=[x for x in run.steps if x['step_index']>q['begin_step']]
        journal=[]
    else:q,f,journal,steps=run.window(name)
    ids=[r['uuid'] for r in q['rows']]
    require(len(set(ids+[q['opener']]))==4,'UUID collision')
    users=[x for x in steps if x['type']=='USER_INPUT' and x['status']=='DONE']
    plain=[text_of(x) for x in users]
    markers=[x['text'] for x in q['rows']]
    planned=[x for x in q['inputs'] if x['type']=='user' and x['id'] in ids]
    actual=[x['step_index'] for x in users if text_of(x) in markers[:2]]
    order=[x for x in plain if x in markers]
    terminal=output_matches(f,q['opener'])
    labels={q['opener']:'opener',**dict(zip(ids,'ABC'))}
    results=[dict(target=labels.get(x.get('user_message_uuid'),'other'),status=x.get('subtype'),error=x.get('is_error') is True,reason=x.get('terminal_reason'),stop=x.get('stop_reason')) for x in f if x.get('type')=='result']
    ctl=[(x.get('name'),run.reply(x['id'])) for x in q['inputs'] if x['type']=='control_request']
    status=[x['state'] for x in f if x.get('subtype')=='session_state_changed']
    optext=''.join(q.get('opener_parts',[]))
    if name=='ordered' and not optext:
        optext='Ask one question using ask_question with options exactly Red and Blue. No other tools. After the answer return the selected color followed by any new codes in order. Preserve repeated codes. If there are no codes return only the color.'
    question_pairs=[]
    for a in q.get('replies',[]):
        asks=[x for x in f if x.get('type')=='control_request' and x.get('request_id')==a['id'] and x['request'].get('tool_use_id')==a['call']]
        selected=any(s['type']=='GENERIC' and 'Your questions have been answered:' in text_of(s) and '="blue"' in text_of(s).casefold() for s in steps)
        returned=any(s['type']=='PLANNER_RESPONSE' and text_of(s).strip().casefold()=='blue' for s in steps)
        question_pairs.append(bool(len(asks)==1 and a['mode']=='answer' and selected and returned and len(terminal)==1 and terminal[0].get('result','').strip().casefold()=='blue'))
    return dict(case=name,generation=run.tag,click=bool(q.get('clicked')),route=q.get('route','no eligible callback'),distinct_selected_ids=q.get('group')==ids[:2],
                sent=[labels[x['id']] for x in planned],priorities=[x.get('priority') for x in planned],late_outside=q.get('late')==ids[2] and ids[2] not in q.get('group',[]),
                opener_input_steps=[x['step_index'] for x in users if text_of(x)==optext],ab_input_steps=actual,
                exactly_two_in_order=order==markers[:2],same_text=markers[0]==markers[1],c_seen=markers[2] in plain,
                results=results,states=status,question_matched=question_pairs,
                controls=[dict(name=k,subtype=r['subtype'],outcome=r.get('response',{}).get('outcome')) for k,r in ctl],
                interruption=any(r.get('reason')=='aborted_streaming' or r.get('stop')=='cancelled' for r in results),
                assistant_matched=any(text_of(s).strip()==b.get('text','').strip() for s in steps if s['type']=='PLANNER_RESPONSE' and text_of(s).strip() for a in f if a['type']=='assistant' for b in a.get('message',{}).get('content',[]) if b.get('type')=='text'),
                post_idle=bool(name=='installed' and len(f)>q['end']-q['initial']),journal_observations=len(journal))

def controls(run):
    table={}
    for section in ['queue','end']:
        q,frames,journal,steps=run.window(section)
        require(not steps,'control unexpectedly caused a native step')
        attempts=operation_indices=[i for i,r in enumerate(journal) if r['phase']=='attempt' and r['direction']=='to-adapter']
        require(len(attempts)==len(q['inputs']),'attempt mismatch')
        for i,request in enumerate(q['inputs']):
            rid=request['id'];name=request['name']
            reply=run.reply(rid)
            which=[k for k,x in enumerate(frames) if x.get('response',{}).get('request_id')==rid]
            require(len(which)==1,'wrong window')
            elapsed=round(q['events'][which[0]][1]-request['ms'],3)
            start=attempts[i]
            stop=attempts[i+1] if i+1<len(attempts) else len(journal)
            block=journal[start:stop]
            require(len({r['correlation'] for r in block})==1 and request['stage']=='fifo written','correlation mismatch')
            inbound=[r for r in block if r['direction']=='to-translator']
            require(len(inbound)==1,'unmatched observation')
            body=reply.get('response',{})
            try:
                if reply['subtype']=='error' and reply.get('error') in ['unsupported','unavailable','invalid','expired','busy','uncertain']:
                    reason=reply['error'];require(json.loads(inbound[0]['data']).get('reason')==reason,'error mismatch')
                    status='rejected by binding' if reason=='unsupported' else 'target unavailable'
                    note='Matched '+reason+' before any native prompt. This tests only this route and the chosen parameters.'
                elif reply['subtype']=='success':
                    status='partial projection'
                    require(inbound[0]['operation']==block[0]['operation'],'wrong projection')
                    if name=='get_binary_version':
                        require(body['version']=='1.6.5','unexpected version');note='Real agy --version subprocess returned 1.6.5. Separate from Desktop compatibility version.';status='native matched'
                    elif name=='get_status':
                        require(body['connected'] is True,'status');note='Bound child alive at query time. No turn lifecycle inferred.';status='translated locally'
                    elif name=='get_hooks_listing':
                        require({e['name'] for e in body['events']}=={'PreInvocation','Stop','PreToolUse'},'hook registration')
                        note='Three hook registrations for this direct launch. No claim about external settings.';status='translated locally'
                    else:
                        planners=[s for s in run.steps if s['step_index']<=q['begin_step'] and s['type']=='PLANNER_RESPONSE' and s['status']=='DONE' and s.get('model')]
                        if name=='get_settings':
                            require(body['effective']['model']==planners[-1]['model'],'model');note='Matched the latest planner model in this conversation. Effort and effective policy unresolved.'
                        elif name=='get_usage':
                            totals={}
                            for step in planners:
                                counts=totals.setdefault(step['model'],Counter())
                                for out,raw in [('inputTokens','input_tokens'),('outputTokens','output_tokens'),('cacheReadInputTokens','cache_read_tokens')]:counts[out]+=step.get(raw,0)
                            require(body['session']['model_usage']==totals,'counts')
                            note='Per-model input, output and cache-read sums independently matched AGY steps. No price or rate-limit inference.'
                        elif name=='get_context_usage':
                            require(body['totalTokens']==planners[-1]['input_tokens'],'context')
                            note='Last planner input token count matched. No full capacity or remaining-context evidence.'
                        else:raise ValueError('unclassified')
                else:raise ValueError('unknown reply')
            except (KeyError,ValueError,RuntimeError,IndexError):
                status='unverified';note='Reply did not pass field-level validation.'
            table[name]=dict(status=status,evidence=note,elapsed_ms=elapsed,reply=reply['subtype'],generation=run.tag,attempt_seq=block[0]['seq'],observed_seq=inbound[0]['seq'])
    return table

def observations(runs,groups):
    evidence={}
    def put(key,status,why,tag):evidence[key]=dict(status=status,evidence=why,generation=tag)
    for run in runs:
        frames=run.frames;tag=run.tag
        for f in frames:
            if f.get('session_id',run.sid)!=run.sid:continue
            name=f.get('type')
            if name in ('control_response','control_request','control_cancel_request'):
                if name=='control_response' and f.get('response',{}).get('request_id'):put('desktop/frames/both/'+name,'Desktop observed','Matched control-channel response.',tag)
                if name=='control_request' and f.get('request_id') and f.get('request',{}).get('tool_use_id'):put('desktop/frames/both/'+name,'Desktop observed','Live tool request with both request and tool identifiers.',tag)
            elif name:
                put('desktop/frames/in/'+name,'Desktop observed','Received from pipe. A formatted frame is not proof of native acceptance.',tag)
            if name=='system':put('desktop/system/in/system_'+f['subtype'],'Desktop observed','Desktop system projection from this pipe generation.',tag)
            if name=='stream_event':
                ev=f['event']
                for piece in [ev,ev.get('content_block',{}),ev.get('delta',{})]:
                    if piece.get('type'):put('desktop/nested/local/'+piece['type'],'Desktop observed','Nested stream shape received from the translator.',tag)
        observations=[r for r in run.j if r['direction']=='to-translator']
        for r in observations:
            kind=r['operation']
            if kind=='ready' and len(operation(run.j,'open','attempt','to-adapter'))==1:
                put('agy/stream/init','native observed','Initialization emitted a native owner ID under the bound process.',tag)
                put('desktop/controls/out/initialize','native matched','Bare initialize matched its request ID and native owner. No optional fields tested.',tag)
            if kind=='progress' and json.loads(r['data'])['step'] in {s['step_index'] for s in run.steps}:
                put('agy/stream/step_update','native observed','Progress step matched an actual transcript index.',tag)
            if kind=='terminal' and r['phase']=='outcome' and any(x['correlation']==r['correlation'] and x['operation']=='submit' and x['phase']=='written' for x in run.j):
                put('agy/stream/result','native observed','Native terminal on a correlated submission. Empty success after interrupt remains ambiguous.',tag)
            if kind in ('opportunity','stopHook'):
                hook='PreInvocation' if kind=='opportunity' else 'Stop'
                if any(f.get('hook_event')==hook and f.get('hook_id') for f in frames):put('agy/hooks/'+hook.lower(),'native observed','Hook observed in journal and projected by ID. No claim about receipt of a response.',tag)
            if kind=='ask' and any(x['operation']=='decision' and x['phase']=='answered' and x['correlation']==r['correlation'] for x in run.j):
                put('agy/hooks/pretooluse','native observed','Approval hook and answer shared an opaque correlation.',tag)
    for case in groups:
        if case['opener_input_steps'] and case['generation']!='installed':
            put('agy/stream/user','native matched','Exact opener text matched USER_INPUT inside the measured trial window.',case['generation'])
            put('desktop/frames/out/user','native matched','Multipart opener matched one native input. The selected waiting items are scored separately.',case['generation'])
        if any(case['question_matched']):put('desktop/controls/in/can_use_tool','observed callback','Request ID, tool call ID and selected option matched. AGY records a denial with answer text, then a planner response containing the chosen option.',case['generation'])
    return evidence

def trial_notes(runs):
    installed,d1,d2,d3=runs[:4]
    notes=[]
    for r in installed,d1:
        t=read(r.root/'turn');token=t['token']
        prompt=f"No tools. Reply only with the two fragments joined without spaces or quotes: {token[:5]} and {token[5:]}."
        k=2 if r is installed else 1
        terminal=output_matches(r.frames,t['id'])
        require(text_of(r.steps[0])==prompt and r.steps[0]['type']=='USER_INPUT' and r.steps[k]['type']=='PLANNER_RESPONSE' and text_of(r.steps[k]).strip()==token,'challenge did not match')
        require(len(terminal)==1 and terminal[0]['subtype']=='success' and not terminal[0]['is_error'],'wrong challenge terminal')
        require(sum(b.get('text','').strip()==token for f in r.frames[:r.frames.index(terminal[0])] if f['type']=='assistant' for b in f['message']['content'])==1,'challenge output mismatch')
        notes.append((r.tag,'Initial prompt matched',f'Input step 0, planner step {k}, exact synthetic challenge returned by the assistant, one successful result for the original UUID. '+('The terminal text was empty.' if not terminal[0].get('result') else 'Terminal text also matched.' if terminal[0]['result'].strip()==token else 'Terminal text differed.')))
    for n in 'busy','equal':
        t=read(d1.root/('trial-'+n))
        steps=[s for s in d1.steps if s['type']=='USER_INPUT' and text_of(s) in t['parts']]
        require([text_of(s) for s in steps]==t['parts'] and len(steps)==2,'legacy split unresolved')
        notes.append(('D1',n+' · invalid group test','One UUID, two text blocks, timed to a private PreInvocation opportunity. Native steps '+' and '.join(str(s['step_index']) for s in steps)+'. This exposed an erroneous split. The current multipart opener is checked as one input.'))
    require(d1.owner==d2.owner==d3.owner and len({d1.sid,d2.sid,d3.sid})==3,'resume ownership')
    notes.append(('D2 → D3','Resume observed','Fresh pipe generations reopened the same isolated conversation. D3 controls added no native user step. This proves continuity only after a clean close. Ambiguous disconnect and in-flight recovery remain untested.'))
    t=read(d2.root/'trial-interrupt')
    terminals=output_matches(d2.frames,t['id'])
    require(d2.reply(t['interrupt_id'])['subtype']=='success' and len(terminals)==1 and not terminals[0].get('result') and not terminals[0].get('stop_reason'),'interrupt differs')
    notes.append(('D2','Interrupt · cause unresolved','A scoped request at a private hook opportunity received a positive reply. Native input 21, Stop and an empty successful terminal followed. No explicit cancellation reason. Do not infer a confirmed interruption.'))
    return notes

def timing(run):
    starts={}; timings=[]
    for row in run.j:
        key=row['correlation']
        if row['operation']=='submit' and row['phase']=='written':starts[key]=row['at_ms']
        if row['operation']=='terminal' and key in starts:
            timings.append(row['at_ms']-starts.pop(key))
    reported=[f.get('duration_ms') for f in run.frames if f.get('type')=='result' and not f.get('is_error')]
    return dict(generation=run.tag,write_to_terminal_ms=timings,desktop_result_ms=reported)

def build(runs):
    installed,d1,d2,d3=runs[:4]
    groups=[group(installed,'installed'),group(d3,'ordered'),group(d3,'identical')]
    notes=trial_notes(runs)
    catalog=read(here/'operations.json')
    inventory=catalog['desktop_rows']+catalog['native_rows']
    ids={x['id'] for x in inventory}
    live=observations(runs,groups)
    replies=controls(d3)
    require(len(replies)==111 and set(replies)|{'initialize'}=={x['source']['name'] for x in inventory if x['id'].startswith('desktop/controls/out/')},'control mismatch')
    live.update({'desktop/controls/out/'+name:item for name,item in replies.items()})
    for name,note in {
      'set_message_waiting':'Installed route acknowledged the waiting notice. It carries no proof that prompts moved.',
      'update_queued_message':'Installed route replied applied for A. Native A then B, opening turn cancelled. The direct route does not advertise promotion.',
      'interrupt':'D2 targeted a real active opener at PreInvocation. Its empty successful terminal gives no explicit cancellation reason.',
      'get_task_output':'Only a synthetic missing task ID was tested in the sweep. Positive retrieval unverified.',
      'stop_task':'Only a synthetic missing task ID was tested in the sweep. No real sibling isolation established.'
    }.items(): live['desktop/controls/out/'+name]['additional']=note
    require(len(inventory)==len(ids) and set(live)<=ids,'unmapped evidence')
    rows=[]
    for x in inventory:
        key=x['id'];src=x['source']
        skip=x['classification'] in ('host only','reference only')
        entry=live.get(key,dict(status='outside live scope' if skip else 'unexercised',evidence='Source inventory only.' if skip else 'No qualified live observation in these runs.'))
        rows.append(dict(id=key,name=src['name'],direction=src['direction'],group=src['group'],href=src['href'],source_class=x['classification'],candidate=x['action'],verify=x['confirmation'],**entry))
    counts=Counter(x['status'] for x in rows)
    controls_by_status=Counter(x['status'] for x in rows if x['id'].startswith('desktop/controls/out/'))
    meta=[dict(generation=r.tag,frames=len(r.frames),exchange_rows=len(r.j)) for r in runs]
    return dict(protocol='20.3155.2',agy='1.6.5',runs=meta,counts=counts,outgoing=controls_by_status,groups=groups,notes=notes,timing=[timing(r) for r in runs if r.j],rows=rows)

def render(data):
    out=[head('Live Desktop → seatd → AGY'),'''<style>table{border-collapse:collapse;width:100%}td,th{text-align:left;vertical-align:top;padding:.5em;border-bottom:1px solid #ccd6d1}select{font:inherit;padding:.5em;max-width:100%}td:first-child{font-weight:600}div.scroll{overflow:auto}b.warn{color:#8b3900}strong{color:#075b54}</style>
    <small>MOCK CALLER · REAL NATIVE PROCESSES · 20.3155.2 / 1.6.5 &emsp;<a href="live-results.json">Redacted JSON</a> <a href="#matrix">Search all operations</a></small>
    <aside><h2>Historical runs · mock mismatch</h2><p><strong>These clicks differed from the installed Desktop branches.</strong> Offline execution of the installed functions showed two waiting notices, next priority on both held entries with update support, B next before A now without it, and additional cancellation or removal logic on the deferred branch. Earlier runs tested only the actual frames listed here. Their outcomes cannot establish how a faithful click would behave. <a href="offline.html">Offline comparison</a></p><p>Installed seatd delivered A and B in order but cancelled the opener. The opt-in direct path did not deliver the selected batch. Neither establishes uninterrupted steering. A previous timed test split a single UUID into two inputs and has been excluded from batch evidence.</p></aside>
    <h2>One click while busy</h2><p>The caller snapshots two distinct IDs. C arrives after selection and stays with Desktop. These were hand-constructed requests. No UI was captured. Installed uses command start. Direct uses a live question, without waiting for an internal hook opportunity. Busy conditions differ.</p>
    <div class="scroll"><table><tr><th>Generation</th><th>Caller</th><th>Native USER_INPUT</th><th>Desktop outcomes</th></tr>''']
    for g in data['groups']:
        outcomes=' · '.join(r['target']+' '+(r['stop'] or r['status']) for r in g['results'])
        out.append('<tr><td>'+E(g['generation']+' / '+g['case'])+'</td><td>'+E(g['route'])+'<br>Sent '+E(', '.join(g['sent']))+'</td><td>'+E(str(g['ab_input_steps']) if g['ab_input_steps'] else 'No A or B')+'<br>'+('Duplicate text' if g['same_text'] else 'Distinct text')+'</td><td>'+E(outcomes)+'<br>'+E(' → '.join(g['states']))+'</td></tr>')
    out.append('''</table></div><p>Installed replied <code>applied</code> for A. The first idle was transitional. Reading past it in that same real output recovered the group result under A, with no independent B result. The opener is absent from the final native transcript, so its execution is unresolved. The interruption is a Desktop observation.</p>
    <p>D3 held escalation stopped at A without an advertised update capability. In the separate deferred case both identical entries were written with distinct IDs and received separate rejection results. C stayed caller-side in every case. This does not test a late native arrival.</p>
    <p>Both D3 opening messages used two content blocks each. Each matched one native user input. Both questions matched request and tool IDs, the selected answer in AGY’s tool error, the planner response and Desktop result. Answer delivery uses a denial reason. Native tool approval is a separate question.</p><h2>What else was verified</h2>''')
    for tag,title,desc in data['notes']:out.append(f'<p><strong>{E(tag)} · {E(title)}</strong> {E(desc)}</p>')
    out.append('<h2>Timing review</h2><p>Compare wall time between correlated journal records against the Desktop result field. Large differences in earlier results mean the field cannot be interpreted as elapsed turn time.</p><table><tr><th>Run</th><th>Write → terminal (ms)</th><th>Desktop duration_ms</th></tr>')
    for t in data['timing']:out.append('<tr><td>'+E(t['generation'])+'</td><td>'+str(t['write_to_terminal_ms'])+'</td><td>'+str(t['desktop_result_ms'])+'</td></tr>')
    out.append('</table><h2 id="matrix">Operation evidence</h2><p>112 outgoing controls on D3 · '+E(' · '.join(str(n)+' '+k for k,n in data['outgoing'].items()))+'.</p><p>Each row separates a source candidate from measured behavior. A local rejection leaves the native equivalent untested. A shape observed on one generation does not prove support on another. The sweep uses minimal or deliberately unavailable targets. Only matching operations are credited.</p>')
    out.append('<nav><input type="search" aria-label="Search" placeholder="Find an operation or signal"><select aria-label="Measured status"><option value="">All outcomes</option>'+''.join(f'<option value="{E(k)}">{E(k)} ({n})</option>' for k,n in sorted(data['counts'].items()))+'</select><small id="count"></small></nav>')
    for r in data['rows']:
        key=E(r['id']);tag=E(r.get('generation',''))
        out.append(f'<details id="{key}" data-status="{E(r["status"])}"><summary><code>{E(r["name"])}</code> {E(r["direction"])} <small>{tag} {E(r["status"])}</small></summary><p>{E(r["evidence"])} {E(r.get("additional",""))}</p>')
        if 'attempt_seq' in r:out.append(f'<small>Journal {r["attempt_seq"]} → {r["observed_seq"]} · caller {r["elapsed_ms"]} ms · {E(r["reply"])}</small>')
        out.append(f'<p><b>Source candidate · {E(r["source_class"])}</b> {E(r["candidate"])}</p><p><b>Needed for confirmation</b> {E(r["verify"])}</p><a href="operations.html#{key}">Operation</a> <a href="{E(r["href"])}">Source catalog</a></details>')
    out.append('''<script>
    const q=document.querySelector('input'),s=document.querySelector('select'),rows=[...document.querySelectorAll('details')];
    function filter(){let n=0;for(const r of rows){r.hidden=!!(s.value&&r.dataset.status!==s.value)||!(r.id+' '+r.textContent).toLowerCase().includes(q.value.toLowerCase());if(!r.hidden)n++}document.getElementById('count').textContent=n+' / '+rows.length}
    function jump(){const r=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(r?.tagName==='DETAILS'){s.value=q.value='';filter();r.open=true;r.scrollIntoView()}}
    q.oninput=s.onchange=filter;onhashchange=jump;filter();jump()</script></main></body></html>''')
    (here/'live.html').write_text(''.join(out))
if __name__=='__main__':
    require(len(sys.argv)>=5,'expected installed, D1, D2 and D3 private roots')
    runs=[Run(path,'D'+str(i) if i else 'installed') for i,path in enumerate(sys.argv[1:])]
    data=build(runs)
    data["historical_only"]="Prior click models differ from independently executed Desktop decisions. See offline.json for the corrected sequences. No new live trials."
    render(data)
    (here/'live-results.json').write_text(json.dumps(data,indent=2,ensure_ascii=False)+'\n')
    print(data['counts'],data['outgoing'],data['timing'])
