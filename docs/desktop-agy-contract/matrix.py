"""Isolated, bounded real process trials. Default action performs only offline checks."""
from matrix_inputs import verify,encode,deck,fresh,check,read
from matrix_report import Report
from live_probe import transcript,text_of
from viewer import here
from pathlib import Path
import collections,os,sys,json,subprocess,selectors,sqlite3,shutil,time,tempfile,uuid,hashlib

repo=here.parents[1]
out='desktop/controls/out/'
incoming='desktop/controls/in/'
frames='desktop/frames/'
native='agy/stream/'
binary=Path(os.getenv('AGY_BIN',Path.home()/'.local/bin/agy')).resolve()
prompt1=['Use ask_question once with exactly Red and Blue as choices. Ask "Color?". ','Do not call other tools. Reply with just the chosen word.']
prompt2=['Use view_file once on sample.txt in this empty workspace, no other tools. If denied reply DENIED. Otherwise reply with its one word.']
def key(line):return json.loads(line).get('request_id')
def cases(body):
    return [(r['type'],r.get('subtype')) for r in body]
def now():return time.monotonic()
def steps(owner):
    path=transcript(owner)
    if not path.exists():return []
    check(path.is_file() and not path.is_symlink() and path.stat().st_uid==os.getuid(),'unsafe transcript')
    return [json.loads(v) for v in path.read_text().splitlines() if v]
def option(req,mode,wd):
    if req['subtype']=='hook_callback':
        check(req['callback_id']=='hook_0' and req.get('tool_use_id')==req['input']['tool_use_id'],'unexpected hook')
        return {'continue':True},'reviewed'
    check(req['subtype']=='can_use_tool' and req.get('tool_use_id'),'unexpected callback')
    p=req.get('input',{})
    if req['tool_name']=='AskUserQuestion':
        q=p.get('questions',[])
        if len(q)==1 and not q[0].get('multiSelect') and isinstance(q[0].get('question'),str):
            labels=[o['label'] for o in q[0]['options']]
            if set(x.lower() for x in labels)=={'blue','red'}:
                return {'behavior':'allow','updatedInput':{'answers':{q[0]['question']:next(l for l in labels if l.lower()=='blue')}}},'choice'
    if mode=='read' and req['tool_name'] in ('view_file','read_file'):
        paths=[value for k,value in p.items() if k.lower().replace('_','') in ('absolutepath','filepath','path')]
        path=paths[0] if len(paths)==1 else None
        if isinstance(path,str) and (wd/path).resolve()==wd/'sample.txt' and not (wd/'sample.txt').is_symlink():
            return {'behavior':'allow','updatedInput':p},'scoped read'
    return {'behavior':'deny','message':'Declined by isolated test caller.'},'deny'

def write_frame(fd,raw,output=None,absorb=None):
    """One writer per disposable pipe. Resume only the unsent suffix, never retry an ambiguous record."""
    remaining=memoryview(raw)
    count=0
    blocking=os.get_blocking(fd)
    with selectors.DefaultSelector() as queue:
        queue.register(fd,selectors.EVENT_WRITE)
        if output is not None:queue.register(output,selectors.EVENT_READ)
        os.set_blocking(fd,False)
        try:
            while remaining:
                ready=queue.select(12)
                check(ready,'backend stopped reading mid-frame')
                for event,mode in ready:
                    if event.fd==output:
                        data=os.read(output,65536)
                        check(data,'unexpected EOF while sending')
                        absorb(data)
                if not any(event.fd==fd for event,mode in ready):continue
                try:n=os.write(fd,remaining)
                except BlockingIOError:continue
                check(n>0,'ambiguous write')
                remaining=remaining[n:];count+=1
        finally:os.set_blocking(fd,blocking)
    return count

class Session:
 def __init__(self,report,root,session,tag,resume=None):
    self.report=report;self.root=root;self.tag=tag;self.sid=session;self.owner=None;self.events=[];self.sent=[]
    self.work=root/'work';self.run=root/tag;self.run.mkdir(mode=0o700)
    self.buf=b'';self.responses={};self.terms={};self.callbacks=set();self.current=deck(session=session)
    self.controls=self.current['controls']
    self.expected=resume
    self.env={k:os.environ[k] for k in ('HOME','PATH','LANG','USER','SHELL','DBUS_SESSION_BUS_ADDRESS') if k in os.environ}
    self.env.update(XDG_RUNTIME_DIR=str(self.run),SEATD_HOME=str(self.run/'home'))
    self.args=[shutil.which('bun'),str(repo/'apps/pipe/src/main.ts'),'--agy','--agy-wire=direct','--agy-bin='+str(binary),'--output-format','stream-json','--verbose','--input-format','stream-json','--permission-prompt-tool','stdio','--permission-mode','default']
    self.args+=['--resume',resume] if resume else ['--session-id',session]
 def __enter__(self):
    self.process=subprocess.Popen(self.args,env=self.env,cwd=self.work,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,bufsize=0)
    self.sel=selectors.DefaultSelector(); self.sel.register(self.process.stdout,selectors.EVENT_READ)
    return self
 def __exit__(self,*exc):
    self.process.stdin.close()
    try:self.process.wait(12)
    except subprocess.TimeoutExpired:
        self.process.terminate();self.process.wait(12)
    self.sel.close()
    self.process.stdout.close()
 def ledger(self):
    path=next(self.run.glob('seatd-exchange-*/exchange.sqlite'))
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True) as db:
        db.row_factory=sqlite3.Row
        rows=[dict(x) for x in db.execute('select * from exchange order by seq')]
    db.close()
    check(all(i==row['seq'] for i,row in enumerate(rows,1)),'noncontiguous journal')
    return rows
 def send(self,line):
    raw=(line+'\n').encode()
    check(b'\n' not in raw[:-1] and self.process.poll() is None,'unsafe write')
    self.sent.append(json.loads(line))
    write_frame(self.process.stdin.fileno(),raw,self.process.stdout.fileno(),self.absorb)
 def absorb(self,data):
    self.buf+=data
    check(len(self.buf)<8_000_000,'pending output exceeds diagnostic buffer')
 def received(self,raw):pass
 def receive(self,deadline):
    while b'\n' not in self.buf:
        check(now()<deadline and self.sel.select(deadline-now()),'no matching frame before deadline')
        chunk=os.read(self.process.stdout.fileno(),65536)
        check(chunk,'unexpected EOF')
        self.buf+=chunk;check(len(self.buf)<8_000_000,'oversize')
    raw,self.buf=self.buf.split(b'\n',1);self.received(raw+b'\n');f=json.loads(raw)
    check(type(f)==dict and type(f.get('type'))==str,'malformed output')
    if f.get('subtype')=='init' and self.expected:self.sid=f['session_id']
    check(f.get('session_id',self.sid)==self.sid,'cross-session frame')
    self.events.append(f)
    t=f['type']
    if t=='control_response':
        r=f['response'];i=r['request_id']
        check(i not in self.responses and any(v.get('request_id')==i and v['type']=='control_request' for v in self.sent),'duplicate or unsolicited control reply')
        self.responses[i]=r
    if t=='result':
        i=f['user_message_uuid']
        check(i not in self.terms and any(v.get('uuid')==i for v in self.sent),'duplicate or foreign result')
        self.terms[i]=f
    return f
 def control(self,line):
    started=now();idx=key(line)
    self.send(line)
    while idx not in self.responses:
        x=self.receive(started+24)
        check(x['type'] in ('system','control_response'),'unexpected control side effect')
    return self.responses[idx],round(1000*(now()-started),2)
 def add(self,k,s,reason,**facts):self.report.add(k,s,reason,generation=self.tag,**facts)
 def start(self,review=False):
    ack,ms=self.control(self.current['review'] if review else self.controls['initialize'])
    check(ack['subtype']=='success','native launch unavailable')
    init=[r for r in self.events if r.get('subtype')=='init']
    check(len(init)==1,'duplicate or missing native owner')
    m=init[0];self.owner=str(uuid.UUID(m['native_conversation_id']))
    check(self.expected is None or self.owner==self.expected,'wrong resume')
    if not self.expected:check(not steps(self.owner),'unexpected existing turn')
    self.cap=m.get('capabilities',[])
    check(self.cap==ack['response']['capabilities'],'capability drift')
    journal=self.ledger()
    check([r['operation'] for r in journal]==['open','open','ready'] and len({r['correlation'] for r in journal})==1,'open mismatch')
    self.add(out+'initialize','native observed','One owner init, ready observation and matching reply ID.',resumed=bool(self.expected),registered_review=review,ms=ms,update='update_queued_message_v1' in self.cap)
    self.add(native+'init','native observed','Conversation bound and checked against returned system/init.')
 def sweep(self):
    before=steps(self.owner)
    oracle={r['name']:r['trials'][0] for r in self.report.src['rows'] if r['id'].startswith(out)}
    for name,line in self.controls.items():
        if name in ('initialize','end_session'):continue
        planned=oracle[name];first=len(self.ledger())
        reply,ms=self.control(line);block=self.ledger()[first:]
        try:
            check(len(block)==3 and len({r['correlation'] for r in block})==1,'journal mismatch')
            check(block[0]['operation']==planned['received']['kind'] and block[0]['phase']=='attempt','wrong command')
            j,=[v for v in block if v['direction']=='to-translator']
            check(j['phase']=='observation','observation missing')
            status,why=assess(name,reply,planned,j,before)
            meta=json.loads(j['data'])
            self.add(out+name,status,why,source=meta.get('source'),cause=meta.get('cause'),ms=ms,sequence=first+1,reply_count=1,operation=block[0]['operation'],phase=next(r['phase'] for r in block if r['direction']=='to-adapter' and r['phase']!='attempt'))
        except (KeyError,IndexError,ValueError,StopIteration):
            self.add(out+name,'failed','Mismatch between actual response, journal, independent owner observation or offline scope.')
    after=steps(self.owner)
    check([x for x in before if x['type']=='USER_INPUT']==[x for x in after if x['type']=='USER_INPUT'],'unexpected prompt from control')
    self.report.notes.append(dict(case='Control matrix',status='completed',count=len(oracle)-2,added_inputs=0,scope='Host-only controls stop at the binding. No host services or account changes. Synthetic target for unwitnessed tasks.'))
 def callback(self,f,mode):
    rid=f['request_id'];q=f['request'];n=q['subtype']
    check(rid not in self.callbacks and len(self.callbacks)<12,'callback collision or budget')
    self.callbacks.add(rid)
    body,choice=option(q,mode,self.work)
    if mode=='cancel' and n=='can_use_tool':
        self.send(encode('cancel',id=rid));choice='cancelled'
    else:self.send(encode('callback',id=rid,request=q,result=body))
    self.add(incoming+n,'native observed','Actual request with one addressed Desktop answer. Native effect checked separately.',choice=choice)
    return choice
 def close(self):
    reply,ms=self.control(self.controls['end_session'])
    check(reply['subtype']=='success' and reply['response'].get('requested') is True,'no EOF request')
    while self.buf or self.sel.select(12):
        if not self.buf:
            self.buf=os.read(self.process.stdout.fileno(),65536)
            if not self.buf:break
        self.receive(now()+10)
    check(self.process.wait(12)==0,'bad close')
    self.add(out+'end_session','local boundary','Idle native stdin closed. One reply, process exit observed separately.',ms=ms)
    self.add(native+'eof','native observed','EOF requested, native child and isolated pipe exited. No turn success inferred.')
 def reconcile(self):
    ledger=self.ledger()
    attempts=[r for r in ledger if r['phase']=='attempt']
    check(len(attempts)==len(self.sent),'lost journal attempt')
    for v,j in zip(self.sent,attempts,strict=True):
        lines=[x for x in ledger if x['correlation']==j['correlation'] and x['seq']>j['seq']]
        check(any(x['direction']=='to-adapter' and x['phase']!='attempt' for x in lines),'missing dispatch result')
        if v['type']=='control_request':check(v['request_id'] in self.responses,'unanswered control')
        if v['type']=='control_response':check(v['response']['request_id'] not in self.responses,'reply loop')
    observed=collections.Counter()
    for f in self.events:
        typ=f['type'];lane='both' if typ.startswith('control_') else 'in'
        observed[frames+lane+'/'+typ]+=1
        if typ=='system':observed['desktop/system/in/system_'+f['subtype']]+=1
        event=f.get('event',{})
        for z in [event,event.get('delta',{}),event.get('content_block',{})]+f.get('message',{}).get('content',[]):
            if isinstance(z,dict) and z.get('type'):observed['desktop/nested/local/'+z['type']]+=1
    for name,count in observed.items():
        if name in self.report.rows:self.add(name,'Desktop observed','Returned by actual foreground pipe.',count=count)
    for op,k in [('opportunity','preinvocation'),('stopHook','stop'),('ask','pretooluse')]:
        count=sum(j['operation']==op and j['direction']=='to-translator' for j in ledger)
        if count:self.add('agy/hooks/'+k,'native observed','Real hook observation in the binding journal.',count=count)
    self.report.notes.append(dict(case=self.tag,status='journal reconciled',frames=len(self.events),attempts=len(self.sent),journal=len(ledger),callbacks=len(self.callbacks),results=len(self.terms)))
def assess(name,reply,planned,j,previous):
    if reply['subtype']=='error':
        evidence=json.loads(j['data'])
        reason=evidence['reason']
        check(j['operation']=='unavailable' and evidence.get('source')=='seatd' and evidence.get('cause') and reply['error'].startswith('seatd ['+reason+'] '),'wrong provenance')
        if planned['disposition']=='isolated':
            check(reason in ('unavailable','expired','uncertain'),'unexpected refusal')
            return 'target unavailable','No matching active task or owner evidence. No fallback or replay.'
        check(reason==planned['disposition'],'wrong limit')
        return 'local rejection','Binding returned '+reason+' for this input. No native operation demonstrated.'
    check(reply['subtype']=='success','unknown response')
    body=reply['response']
    if name=='get_status':
        check(body['connected'] is True,'connection status');return 'local boundary','Current child handle was open.'
    if name=='set_message_waiting':
        check(body=={} and j['operation']=='ack','unexpected echo');return 'local boundary','Notice acknowledged. No input accepted or queued.'
    if name=='get_hooks_listing':
        check({e['name'] for e in body['events']}=={'PreInvocation','Stop','PreToolUse'},'registration drift');return 'local boundary','Launch hook registration. Check actual callbacks separately.'
    if name=='get_binary_version':
        check(body['version']=='1.6.5','version drift');return 'native observed','Real binary version returned over the matched control.'
    steps=[s for s in previous if s['type']=='PLANNER_RESPONSE' and s['status']=='DONE' and s.get('model')]
    if name=='get_settings':
        check(body['effective']['model']==steps[-1]['model'],'model');return 'owner matched','Last planner model. Effort and policy unconfirmed.'
    if name=='get_context_usage':
        check(body['totalTokens']==steps[-1]['input_tokens'],'tokens');return 'owner matched','Last planner input, not context capacity.'
    if name=='get_usage':
        by={}
        for s in steps:
            counts=by.setdefault(s['model'],collections.Counter())
            for k,n in [('inputTokens','input_tokens'),('outputTokens','output_tokens'),('cacheReadInputTokens','cache_read_tokens')]:counts[k]+=s.get(n,0)
        check(body['session']['model_usage']==by and by,'tokens');return 'owner matched','Per-model sums equal completed planner steps. No prices inferred.'
    raise ValueError('unexpected success')

def turn(client,case,parts,mode,click=None,*,at_question=False):
    before=steps(client.owner);edge=max((s['step_index'] for s in before),default=-1)
    tid=fresh();d=deck(session=client.sid,opener=tid)
    trace=next(c for c in d['clicks'] if c['config']==dict(mode='held',capability='update_queued_message_v1' in client.cap,accepted=False,equal=bool(click),late=False,removable=False))
    if click=='five':
        check(not trace['config']['capability'],'unexpected queue-update negotiation')
        trace=d['bigger']
    start=len(client.events);seq=len(client.ledger())
    line=encode('turn',id=tid,session=client.sid,content=parts)
    actions=[];clicked=False;abort=None;startTime=now()
    client.send(line)
    while True:
        f=client.receive(startTime+90)
        is_request=f['type']=='control_request'
        visible=is_request or (f['type']=='command_lifecycle' and f['state']=='started' and f['command_uuid']==tid)
        if at_question:visible=is_request and f['request'].get('tool_name')=='AskUserQuestion'
        if visible and click is not None and not clicked:
            clicked=True
            for x in trace['frames']:client.send(x)
        if f.get('hook_event')=='PreInvocation' and mode=='timed' and not abort:
            scoped=next(x for x in d['variants'] if json.loads(x).get('request',{}).get('for_user_message_uuids')==[tid])
            client.send(scoped);abort=key(scoped)
        if visible and mode=='stop' and not abort:
            scoped=next(x for x in d['variants'] if json.loads(x).get('request',{}).get('for_user_message_uuids')==[tid])
            client.send(scoped);abort=key(scoped)
        if is_request:
            op=f['request']
            answer_mode='cancel' if mode=='read' and op.get('tool_name')=='AskUserQuestion' else mode
            actions.append(client.callback(f,answer_mode))
        if f.get('subtype')=='session_state_changed' and f.get('state')=='idle' and tid in client.terms:break
    elapsed=round((now()-startTime)*1000)
    framesNow=client.events[start:];journal=client.ledger()[seq:]
    term=client.terms[tid];window=[s for s in steps(client.owner) if s['step_index']>edge]
    userSteps=[s for s in window if s['type']=='USER_INPUT']
    users=[text_of(s) for s in userSteps]
    check(journal[0]['operation']=='submit' and journal[0]['phase']=='attempt','bad submit')
    local=[j for j in journal if j['correlation']==journal[0]['correlation']]
    done=[j for j in local if j['phase']=='outcome' and j['operation']=='terminal']
    check(len(done)==1 and sum(r['operation']=='transport' and json.loads(r['data']).get('status')=='flushed' for r in local)==1,'missing or duplicate terminal')
    linked=users.count(''.join(parts))==1 and users[0]==''.join(parts)
    answers=[text_of(s).strip() for s in window if s['type']=='PLANNER_RESPONSE' and s.get('status')=='DONE' and text_of(s).strip()]
    visibleReplies=[v.get('text','').strip() for f in framesNow if f['type']=='assistant' for v in f['message']['content'] if v['type']=='text']
    match=bool(answers and len(visibleReplies)==1 and visibleReplies[0]==answers[-1]==term.get('result','').strip())
    marker=any(s['type']=='GENERIC' and 'Your questions have been answered:' in text_of(s) and '="blue"' in text_of(s).lower() for s in window)
    progress={json.loads(j['data'])['step'] for j in local if j['operation']=='progress'}
    known={s['step_index'] for s in window}
    statuses=[f['state'] for f in framesNow if f.get('subtype')=='session_state_changed']
    states=[f['state'] for f in framesNow if f['type']=='command_lifecycle' and f.get('command_uuid')==tid]
    note=dict(case=case,status='owner matched' if linked and match and not term['is_error'] else 'partial' if linked else 'unconfirmed',generation=client.tag,elapsed_ms=elapsed,steps=[s['step_index'] for s in userSteps],input_matches=users.count(''.join(parts)),result_matches=match,matched_step_indices=len(progress&known),result_count=1,callbacks=actions,answer_in_transcript=marker,states=statuses,lifecycle=states,terminal=json.loads(done[0]['data'])['status'],first_seq=seq+1,last_seq=journal[-1]['seq'])
    if linked:
        client.add(native+'user','owner matched','Exact single user text within owner and step window.',case=case)
        client.add(frames+'out/user','owner matched','Submitted as one user message and matched to a correlated terminal.',case=case,parts=len(parts),response_matched=match)
    if match:client.add(native+'result','owner matched','Final planner text, one assistant body and one correlated Desktop result agree.',case=case)
    if progress&known:client.add(native+'step_update','owner matched','Step indices intersect the owner transcript for this turn.',count=len(progress&known))
    if marker and 'choice' in actions:client.add(incoming+'can_use_tool','owner matched','Addressed structured answer also appeared in the native answer step.',case=case)
    if mode=='read':
        note['read_confirmed']='scoped read' in actions and match and 'PEBBLE' in answers[-1]
        if not note['read_confirmed']:note['status']='read unconfirmed'
    if click is not None:
        selected=trace['selected']
        expected=list('ABDEF') if click=='five' else ['A','A' if click else 'B']
        reasons=[client.terms.get(i,{}).get('result') for i in selected]
        denied=[('seatd failure' if str(s).startswith('seatd [') else 'unexpected terminal') if i in client.terms else None for i,s in zip(selected,reasons,strict=True)]
        success=clicked and linked and users[1:]==expected and not any(denied) and not term['is_error'] and len(done)==1 and note['terminal']=='success'
        note['batch']=dict(status='owner matched' if success else 'failed' if clicked else 'not triggered',capability=trace['config']['capability'],distinct_ids=len(set(selected)),caller_kept_C=all(json.loads(x).get('uuid')!=trace['late'] for x in trace['frames']),late_C_at_owner=users.count('C'),clicked=clicked,eligible_count=len(selected),owner_A_count=users.count('A'),owner_B_count=users.count('B'),exact_order=users[1:]==expected,refusals_by_eligible_id=denied,wire_order=['ABDEF'[selected.index(json.loads(x)['uuid'])] for x in trace['frames'] if json.loads(x)['type']=='user'],interrupt_count=sum(j['operation']=='interrupt' and j['phase']=='attempt' for j in journal))
        pickups=[x['command_uuid'] for x in framesNow if x['type']=='command_lifecycle' and x['state']=='started' and x.get('command_uuid') in selected]
        note['batch']['ordered_caller_pickup']=pickups==selected
        note['batch']['native_input_count']=len(users)-int(linked)
        note['batch']['one_original_terminal_only']=sum(v['type']=='result' for v in framesNow)==1
        note['batch']['matched_receipts']=sum(j['operation']=='pickup' for j in journal)
        note['batch']['hook_submissions']=sum(j['operation']=='transferred' for j in journal)
        batch=note['batch']
        confirmed=success and pickups==selected and batch['one_original_terminal_only'] and batch['matched_receipts']==batch['hook_submissions']==len(selected) and not batch['interrupt_count'] and batch['caller_kept_C'] and batch['distinct_ids']==len(selected)
        if clicked and not confirmed:batch['status']=note['status']='batch failed'
    note['trigger']='visible question' if at_question else 'first visible event'
    note['stop_causes']=[json.loads(j['data']).get('termination') for j in journal if j['operation']=='stopHook']
    if abort:
        reply=client.responses.get(abort,{})
        note['interrupt_requested']=any(r['operation']=='terminationSent' for r in journal)
        note['control_confirmed']=reply.get('subtype')=='success'
        note['followup_planner_steps']=len(answers)
        note['answer_withdrawn']=any(x['type']=='control_cancel_request' for x in framesNow)
        note['native_reason']=term.get('stop_reason') if term.get('stop_reason') in ('stop','interrupted','cancelled','end_turn','completed','error','print_timeout') else 'other or absent'
        note['interrupted']=term.get('stop_reason')=='cancelled'
        note['timing']='private hook opportunity' if mode=='timed' else note['trigger']
        note['cooperative']=note['interrupt_requested'] and note['control_confirmed'] and reply.get('response',{}).get('reason')=='terminal_custom_hook' and note['stop_causes']==['custom_hook'] and not answers and not match
        if note['cooperative']:note['status']='cooperative stop'
        elif not note['interrupted']:note['status']='stop unconfirmed'
        client.add(out+'interrupt','native observed' if note['interrupted'] or note['cooperative'] else 'local boundary','Scoped stop at '+note['timing']+'. No process-wide signal.',requested=note['interrupt_requested'],interrupted=note['interrupted'],cooperative=note['cooperative'])
    if 'cancelled' in actions:
        client.add(frames+'both/control_cancel_request','local boundary','Cancelled one actual permission address. Hook answer is not tool execution.')
    client.report.notes.append(note);client.report.save('In progress')
    return not term['is_error'] or term.get('stop_reason')=='cancelled'

def vet():
    src,cat=verify();report=Report(src,cat)
    check(hashlib.file_digest(binary.open('rb'),'sha256').hexdigest()==read('agy')['sha256'],'wrong AGY build')
    check(len({x['name'] for x in src['rows'] if x['id'].startswith(incoming)})==15,'inbound inventory')
    check(all(src['assertions'].values()) and src['counts']['calls']=={'execve':1},'offline gate')
    check(sum(x['group']=='controls' for x in src['rows'])==127,'control mismatch')
    check({s['name'] for s in src['rows'] if s['status']=='native route unknown'}=={s['name'] for s in src['rows'] if s['group']=='controls' and s['status']=='native route unknown' and s['trials'][0]['disposition']=='unverified'},'limits drift')
    return report

def execute(report):
    # One non-replayed run with at most four small foreground turns, no provider fallback.
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='sdmx.',dir='/tmp') as folder:
        root=Path(folder);(root/'work').mkdir();(root/'work/sample.txt').write_text('PEBBLE\n')
        with Session(report,root,fresh(),'primary') as c:
            c.start()
            ok=turn(c,'Distinct A + B',prompt1,'question',False)
            if ok:ok=turn(c,'Equal A + A',prompt1,'question',True)
            c.sweep()
            c.close();c.reconcile()
            owner=c.owner;before=steps(owner)
            report.save('First generation closed')
        with Session(report,root,fresh(),'resumed',owner) as c:
            c.start(True)
            check([s['step_index'] for s in before if s['type']=='USER_INPUT']==[s['step_index'] for s in steps(owner) if s['type']=='USER_INPUT'],'resume replay')
            report.notes.append(dict(case='Resume',status='same native conversation, no replay at initialization'))
            if ok:ok=turn(c,'Registered review and scoped read',prompt2,'read')
            if ok:turn(c,'Scoped stop during question',prompt1,'stop')
            c.close();c.reconcile()
    report.save('Completed bounded run')
def follow_up(report):
    prior=read('matrix')
    check(prior['stage']=='Completed bounded run','requires a completed first run')
    report.notes=prior['scenarios'];report.rows={r['id']:r for r in prior['rows']}
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='sdmx.',dir='/tmp') as folder:
        root=Path(folder);(root/'work').mkdir();(root/'work/sample.txt').write_text('PEBBLE\n')
        with Session(report,root,fresh(),'diagnostic') as c:
            c.start(True)
            work=c.work/'sample.txt'
            if turn(c,'Read scoped file and cancel question',[f'Use view_file on {work} once. Then ask_question with Red and Blue. If cancelled, return only the word from the file. No other tools.'],'read'):
                turn(c,'Conditional stop at native hook',['Reply only ACK. No tools.'],'timed')
            c.close();c.reconcile()
    report.save('Completed with conditional diagnostics')
def grouped(report):
    prior=read('matrix')
    check(prior['stage']=='Completed with conditional diagnostics','needs historical evidence')
    report.notes=prior['scenarios'];report.rows={r['id']:r for r in prior['rows']}
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='sdmx.',dir='/tmp') as folder:
        root=Path(folder);(root/'work').mkdir()
        with Session(report,root,fresh(),'transfer') as c:
            c.start()
            for name,mode in [('Distinct A+B after fix',False),('Equal text with separate IDs after fix',True),('Five pending','five')]:
                if not turn(c,name,prompt1,'question',mode):break
            if report.notes[-1].get('terminal')=='success':
                turn(c,'Question stop after fix',prompt1,'stop')
            c.close();c.reconcile()
    report.save('Transfer trials complete')
def cessation(report):
    prior=read('matrix')
    check(prior['stage']=='Transfer trials complete','needs completed transfer trials')
    report.notes=prior['scenarios'];report.rows={r['id']:r for r in prior['rows']}
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='sdmx.',dir='/tmp') as folder:
        root=Path(folder);(root/'work').mkdir()
        with Session(report,root,fresh(),'cessation') as c:
            c.start()
            turn(c,'Owner Stop reason and question withdrawal',prompt1,'stop')
            c.close();c.reconcile()
    report.save('Stop reason recorded')

if __name__=='__main__':
    review=vet()
    if sys.argv[1:] in (['--live'],['--diagnostic'],['--transfer'],['--cessation']):
        try:({'--live':execute,'--diagnostic':follow_up,'--transfer':grouped,'--cessation':cessation}[sys.argv[1]])(review)
        except Exception as err:
            review.notes.append(dict(case='Run stopped',status='blocked',category=type(err).__name__,cause='private diagnostic withheld'))
            review.save('Blocked without replay')
            sys.exit(1)
    elif len(sys.argv)==1:print('Offline gate passed. No provider started.')
    else:raise SystemExit('Expected no arguments or --live')
