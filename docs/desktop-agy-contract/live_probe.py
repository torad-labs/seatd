"""Explicit one-shot Desktop probes over a private Linux FIFO. No automatic model retries."""
import ctypes, json, os, pathlib, secrets, sys, time, uuid, re, select, sqlite3
from collections import Counter
P=pathlib.Path
catalog=P(__file__).resolve().parent
def uid(): return str(uuid.uuid4())
def read(path):return json.loads(P(path).read_text())
def records(file):return [json.loads(line) for line in P(file).read_text().splitlines()]
def require(test,reason):
    if not test:raise RuntimeError(reason)
def transcript(owner):
    return P.home()/'.gemini/antigravity-cli/brain'/str(uuid.UUID(owner))/'.system_generated/logs/transcript_full.jsonl'
def text_of(step):
    body=step.get('content')
    if not isinstance(body,str):return ''
    if step.get('type')=='USER_INPUT':
        m=re.match(r'\A<USER_REQUEST>\n(.*?)\n</USER_REQUEST>(?:\n|$)',body,re.S)
        return m[1] if m else ''
    return body
class Client:
    def __init__(self,action):
        root=P.cwd()
        self.baseline=action=='installed'
        require(root.name.startswith('seatd-probe.' if self.baseline else 'seatd-direct.') and root.stat().st_uid==os.getuid() and not root.stat().st_mode&0o077,'not a private probe root')
        pid=int(P('pid').read_text())
        require(P('/proc',str(pid),'cwd').resolve()==root/'work','caller is no longer running')
        cmd=P('/proc',str(pid),'cmdline').read_bytes().split(b'\0')
        require((b'--agy-wire=desktop' if self.baseline else b'--agy-wire=direct') in cmd and b'--agy' in cmd and b'--agy-bin='+os.fsencode(P.home()/'.local/bin/agy') in cmd,'unrecognized launch')
        self.proc=os.pidfd_open(pid)
        self.action=action
        self.file=open('out','rb')
        self.path=P('mock-'+action)
        self.fd=os.open('in',os.O_NONBLOCK|os.O_WRONLY|os.O_NOFOLLOW)
        require(P('in').is_fifo() and P('in').stat().st_mode&0o077==0,'insecure caller')
        self.kit=ctypes.CDLL(None)
        self.watch=self.kit.inotify_init1(os.O_CLOEXEC|os.O_NONBLOCK)
        require(self.kit.inotify_add_watch(self.watch,b'out',2|8|1024|2048)>=0,'cannot watch output')
        self.frames=records('out')
        ack=[x for x in self.frames if x.get('response',{}).get('request_id')==read('ids')['initialize']]
        require(len(ack)==1 and ack[0]['response']['subtype']=='success','initialize unmatched')
        self.capabilities=ack[0]['response']['response'].get('capabilities',[])
        opening=[x for x in self.frames if x.get('subtype')=='init']
        require(len(opening)==1,'ambiguous init')
        if self.baseline:
            matches=[read(path)['agySessionId'] for path in P('home/sessions').glob('*.json') if 'lastSyncedUuid' in read(path)]
            require(len(matches)==1 and 'update_queued_message_v1' in self.capabilities,'need one real mapped owner')
            self.owner=matches[0]
        else:self.owner=opening[0]['native_conversation_id']
        self.session=opening[0]['session_id']
        if not self.baseline:
            self.ledger=next(P('run').glob('*/exchange.sqlite'))
            self.connection=sqlite3.connect('file:'+str(self.ledger)+'?mode=ro',uri=True)
        self.file.seek(0,2)
        self.start=time.monotonic()
        self.deadline=self.start+65
        self.log=dict(action=action,start=time.time(),generation=self.session,initial=len(self.frames),begin_seq=self.seq(),owner=self.owner,
                      begin_step=self.last_step(),capabilities=self.capabilities,inputs=[],replies=[],events=[],outcome='started')
        with self.path.open('x') as f: json.dump(self.log,f)
    def seq(self):return None if self.baseline else self.connection.execute('select max(seq) from exchange').fetchone()[0]
    def last_step(self):
        f=transcript(self.owner)
        return max((r['step_index'] for r in records(f)),default=-1) if f.exists() else -1
    def ms(self):return round((time.monotonic()-self.start)*1000,3)
    def save(self):
        path=self.path.with_suffix('.partial')
        path.write_text(json.dumps(self.log))
        path.replace(self.path)
    def send(self,frame):
        raw=(json.dumps(frame)+'\n').encode()
        require(len(raw)<=4096,'probe exceeds atomic FIFO record size')
        require(not select.select([self.proc],[],[],0)[0],'pipe ended')
        mark=dict(ms=self.ms(),type=frame['type'],id=frame.get('request_id') or frame.get('uuid') or frame.get('response',{}).get('request_id'),
                  name=frame.get('request',{}).get('subtype'),target=frame.get('request',{}).get('message_uuid'),priority=frame.get('priority'),stage='attempt')
        self.log['inputs'].append(mark);self.save()
        require(os.write(self.fd,raw)==len(raw),'ambiguous short write')
        mark['stage']='fifo written';self.save()
    def user(self,key,parts,**args):
        self.send(dict(type='user',message=dict(role='user',content=[dict(type='text',text=p) for p in parts]),uuid=key,session_id=self.session,parent_tool_use_id=None,**args))
    def control(self,name,**fields):
        rid=uid()
        self.send(dict(type='control_request',request_id=rid,request={'subtype':name,**fields}))
        return rid
    def receive(self,within=55):
        deadline=min(self.deadline,time.monotonic()+within)
        while time.monotonic()<deadline:
            start=self.file.tell()
            raw=self.file.readline(1048577)
            require(len(raw)<=1048576,'oversize frame')
            if raw.endswith(b'\n'):
                frame=json.loads(raw)
                require(isinstance(frame,dict) and isinstance(frame.get('type'),str),'malformed frame')
                require(frame.get('session_id',self.session)==self.session,'wrong generation')
                self.frames.append(frame)
                self.log['events'].append([len(self.frames)-1,self.ms()])
                self.save()
                return frame
            self.file.seek(start)
            ready=select.select([self.watch,self.proc],[],[],max(0,deadline-time.monotonic()))[0]
            require(self.proc not in ready,'process exited before expected frame')
            if self.watch in ready:os.read(self.watch,32768)
        raise RuntimeError('evidence deadline reached, delivery unresolved')
    def finish(self):
        self.log.update(end_seq=self.seq(),end_step=self.last_step(),end=len(self.frames),duration=self.ms())
        self.save()
    def answer(self,frame,choice=False):
        require(frame['type']=='control_request','not a callback')
        request=frame['request']; rid=frame['request_id']
        require(isinstance(rid,str) and rid and all(r['id']!=rid for r in self.log['replies']),'stale or repeated callback')
        body={'behavior':'deny'}
        mode='deny'
        if choice and request.get('subtype')=='can_use_tool' and request.get('tool_name')=='AskUserQuestion' and request.get('tool_use_id') and not request.get('agent_id'):
            questions=request['input'].get('questions',[])
            if len(questions)==1 and not questions[0].get('multiSelect'):
                labels=[x.get('label','') for x in questions[0].get('options',[])]
                pick=[x for x in labels if x.strip().casefold()=='blue']
                if len(pick)==1 and any(x.strip().casefold()=='red' for x in labels):
                    mode='answer'
                    body=dict(behavior='allow',updatedInput={'answers':{questions[0]['question']:pick[0]}})
        self.send(dict(type='control_response',response=dict(subtype='success',request_id=rid,response=body)))
        self.log['replies'].append(dict(id=rid,mode=mode,call=request.get('tool_use_id')))
        self.save()
def request_fields(name,keys):
    fake='unregistered-review-only'
    id=uid()
    fixed={'path':'./review.txt','mount_path':'./','task_id':fake,'message_uuid':id,'user_message_id':id,
      'target_message_uuid':id,'liveReply':False,'offset':0,'serverName':fake,'server_name':fake,'uri':'file:///nonexistent-seatd-review',
      'model':fake,'effort':'low','settings':{},'mode':'default','waiting':True,'messages':[dict(uuid=id,text='',image_count=0)],
      'priority':'now','cancel_queued':False,'cancel_loop_wakeups':False,'for_user_message_uuids':[id],
      'tools':[],'enabled':False,'servers':{},'files':[],'plugins':[],'history':[],'images':[],
      'with_config_errors':True,'skip_behaviors':True,'skip_rate_limits':True,'no_model_request':True,'args':[],
      'max_bytes':16,'dry_run':True,'confirm':False,'trust_accepted':False,'attach_transcript':False,
      'save_locally':False,'persist':False,'command':'true','env':{},'cwd':'.','input':{},'title':fake,
      'message':'','question':'','description':'','query':'review.txt','check_permissions':True}
    fields={k:fixed[k] for k in keys if k in fixed}
    if name=='mcp_message':fields['message']={'jsonrpc':'2.0','method':'ping','id':id}
    if name=='set_cwd':fields['path']='.'
    return fields
def queue(c):
    controls=[x for x in read(catalog/'desktop.json')['controls'] if x['direction']=='Desktop → CLI']
    requests={x['name']:x['fields'] for x in controls}
    actual={r['source']['name'] for r in read(catalog/'operations.json')['desktop_rows'] if r['id'].startswith('desktop/controls/out/')}
    require(len(requests)==112 and actual==set(requests),'catalog drift')
    for name,keys in requests.items():
        if name in ('initialize','end_session'):continue
        rid=c.control(name,**request_fields(name,keys))
        f=c.receive(6)
        require(f['type']=='control_response' and f.get('response',{}).get('request_id')==rid,'missing or reordered response')
    c.log['outcome']='received'
def queue_action(c,repeat):
    a='A'+secrets.token_hex(4)
    b=a if repeat else 'B'+secrets.token_hex(4)
    rows=[dict(uuid=uid(),text=t) for t in [a,b,'C'+secrets.token_hex(4)]]
    opener=uid()
    prompt='Ask one question using ask_question with options exactly Red and Blue. No other tools. After the answer return the selected color followed by any new codes in order. Preserve repeated codes. If there are no codes return only the color.'
    c.log.update(opener=opener,rows=rows)
    c.log['opener_parts']=[prompt[:57],prompt[57:]]
    c.user(opener,c.log['opener_parts'])
    clicked=False
    while True:
        f=c.receive()
        if f['type']=='control_request':
            r=f['request']
            valid=r.get('tool_name')=='AskUserQuestion' and r.get('subtype')=='can_use_tool' and r.get('tool_use_id') and not r.get('agent_id')
            if not clicked and valid:
                # Desktop owns these held entries. Snapshot the renderer suffix while the caller sees the question.
                c.control('set_message_waiting',waiting=True)
                group=tuple(rows[:2])
                c.log.update(clicked=c.ms(),group=[row['uuid'] for row in group])
                clicked=True
                if repeat:
                    # Two separate deferred entries promoted by the local manager into its stream.
                    # No cancellation or uncertain retry is issued for a prompt already handed off.
                    for row in group:
                        c.user(row['uuid'],[row['text']],priority='next')
                        if row is group[0]: c.log.update(late=rows[2]['uuid'],late_ms=c.ms())
                    c.log['route']='queuedDeferred: join next, no update capability'
                    if 'update_queued_message_v1' in c.capabilities:
                        c.control('update_queued_message',message_uuid=group[0]['uuid'],priority='now')
                        c.log['route']='queuedDeferred: join next then promote'
                elif 'update_queued_message_v1' in c.capabilities:
                    for row in group:c.user(row['uuid'],[row['text']])
                    c.log['late']=rows[2]['uuid']
                    c.control('update_queued_message',message_uuid=group[0]['uuid'],priority='now')
                    c.log['route']='flush+promote'
                else:
                    # Vme false. One local held escalation is enough for YF to mark the rest delivering.
                    c.user(group[0]['uuid'],[group[0]['text']],priority='now')
                    c.log['late']=rows[2]['uuid']
                    c.log['route']='no capability: first held escalation only'
                sent={x['id'] for x in c.log['inputs'] if x['type']=='user'}
                c.log['held_after_click']=[row['uuid'] for row in rows if row['uuid'] not in sent]
                c.save()
            c.answer(f,choice=bool(valid))
        if f.get('type')=='result' and f.get('user_message_uuid')==opener:
            c.log['outcome']='terminal' if clicked else 'missing stimulus'
            if c.receive(4).get('state')!='idle':raise RuntimeError('terminal without idle')
            return
def installed(c):
    # Existing native route. Send once, no fallback and no per-item resend after uncertain delivery.
    require('update_queued_message_v1' in c.capabilities,'promotion not offered')
    rows=[dict(uuid=uid(),text=k+secrets.token_hex(4)) for k in 'ABC']
    opener=uid()
    prompt='Do not use tools. Output only the follow-up codes if present in received order separated by a space, or just ready if none.'
    c.log.update(opener=opener,opener_parts=[prompt],rows=rows)
    c.user(opener,[prompt])
    clicked=False
    while True:
        f=c.receive()
        if f.get('type')=='command_lifecycle' and f.get('command_uuid')==opener and f.get('state')=='started' and not clicked:
            c.control('set_message_waiting',waiting=True)
            group=tuple(rows[:2])
            c.log.update(clicked=c.ms(),group=[r['uuid'] for r in group],route='capability: held flush then read now')
            clicked=True
            for row in group:
                c.user(row['uuid'],[row['text']])
                if row is group[0]:c.log.update(late=rows[2]['uuid'],late_ms=c.ms())
            c.log['promotion']=c.control('update_queued_message',message_uuid=group[0]['uuid'],priority='now')
            c.log['held_after_click']=[rows[2]['uuid']]
            c.save()
        if f.get('type')=='control_request':c.answer(f)
        if f.get('type')=='system' and f.get('state')=='idle':
            if not clicked:
                c.log['outcome']='no active signal'
                return
            window=c.frames[c.log['initial']:]
            original=[x for x in window if x.get('user_message_uuid')==opener and x.get('type')=='result']
            group_result=[x for x in window if x.get('user_message_uuid') in c.log['group'] and x.get('type')=='result']
            receipt=[x for x in window if x.get('response',{}).get('request_id')==c.log['promotion']]
            if original and receipt and (group_result or original[0].get('is_error')==False):
                c.log['outcome']='terminal observed'
                return
            c.log['intermediate_idle']=c.ms()
            c.save()
def end_control(c):
    rid=c.control('end_session',reason='completed')
    r=c.receive(5)
    require(r.get('response',{}).get('request_id')==rid,'end reply unmatched')
    c.log['outcome']='received'
def main():
    os.umask(0o077)
    actions={'end':end_control,'installed':installed,'queue':queue,'ordered':lambda c:queue_action(c,False),'identical':lambda c:queue_action(c,True)}
    action=sys.argv[1]
    target=actions[action]
    c=Client(action)
    try: target(c)
    except (OSError,ValueError,KeyError,RuntimeError,TypeError,IndexError) as error:
        c.log['outcome']='blocked' if isinstance(error,RuntimeError) else 'malformed or disconnected'
        c.log['fault']=type(error).__name__
        raise
    finally:
        c.finish()
        print(action,c.log['outcome'],len(c.log['inputs']),len(c.log['events']),c.log['begin_step'],c.log['end_step'])
if __name__=='__main__':
    raise SystemExit('Archived caller. Its manual sequence differs from Desktop. Use the translator-based suite.')
