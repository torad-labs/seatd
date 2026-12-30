"""Independent Code windows under the staged test user's private X display.

The temporary wrapper sends its three inherited fds over a private Unix socket.
Each accepted Desktop identity has a different AGY home. No debugger or app
patch. The adapter process and UI own their protocol traffic.
"""
import select,contextlib, os, json, re, secrets, socket, stat, struct, threading, subprocess, sqlite3, time, sys, signal
from pathlib import Path
from batch_ui import Display, read_lines, verified
from batch_verify import expect
from matrix import repo, binary
from live_probe import text_of
from run_output import result_file

TERMINAL=False
STANDARD=False

def proof(case,ok,reason,**facts):
    return dict(name=case,state=('pass' if ok else 'fail') if isinstance(ok,bool) else ok,reason=reason,**facts)

def send_all(fd,data):
    view=memoryview(data)
    while view:
        count=os.write(fd,view)
        if not count:raise BrokenPipeError()
        view=view[count:]

class Child:
    def __init__(self,root,alias,stage):
        self.base=root;self.alias=alias;self.stage=stage
        self.at=root/'instances'/secrets.token_hex(5)
        self.at.mkdir(mode=0o700,parents=True)
        for k in ('tmp','run','agy'):(self.at/k).mkdir(mode=0o700)
        self.proc=None;self.active=set();self.ends={};self.withdrawals=[];self.client=None;self.owner=None;self.stop=False
        self.lifecycle=[];self.offered=False;self.updates=[];self.outcomes=[];self.inputs=[];self.pid=None
        self.burst={};self.peer=None;self.tool=None;self.requests=[];self.rpc=[];self.calls=set();self.model=False;self.verified_argv=False;self.started=threading.Event();self.blocked=False;self.attempts=[];self.outputs=[];self.received=[];self.confirmed_actions=[]
        self.changed=threading.Condition();self.ready=threading.Event();self.ended=threading.Event()
    def facts(self):
        return dict(stage=self.stage,store=self.at.name,argv=self.verified_argv,pinned=self.model,guarded=self.blocked,launched=self.proc is not None,events=self.outputs,rpc=self.rpc,
                    permission=self.attempts,tool_approvals=self.confirmed_actions)
    def audit(self):
        names=list((self.at/'tmp').rglob('exchange.sqlite'))
        if len(names)!=1:return []
        with sqlite3.connect(names[0].absolute().as_uri()+'?mode=ro',uri=True) as c:
            return [dict(operation=o,phase=p,data=json.loads(d)) for o,p,d in c.execute('select operation,phase,data from exchange order by seq')]
    def addressed(self):
        names=list((self.at/'tmp').rglob('exchange.sqlite'))
        if len(names)!=1:return []
        with sqlite3.connect(names[0].absolute().as_uri()+'?mode=ro',uri=True) as c:
            c.row_factory=sqlite3.Row
            return [dict(x) for x in c.execute('select * from exchange order by seq')]
    def native(self):
        if TERMINAL:
            roots=list((self.at/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl'))
            if len(roots)==1 and roots[0].resolve()==roots[0]:self.owner=roots[0].parents[2].name
        if not self.owner:return []
        path=self.at/'agy/brain'/self.owner/'.system_generated/logs/transcript_full.jsonl'
        return read_lines(path) if path.is_file() and not path.is_symlink() else []
    def classify(self,req):
        tool=req.get('tool_name');args=req.get('input',{})
        if not isinstance(args,dict):return 'unknown'
        if tool in ('AskUserQuestion','ask_question'):return 'question'
        if tool=='invoke_subagent' and not req.get('agent_id'):
            prompt=args.get('Prompt','').strip().rstrip('.')
            if prompt.lower()=='no tools. reply only ember' and set(args)<={'Role','Prompt','TypeName'}:return 'child'
        if tool=='run_command' and not req.get('agent_id'):
            if set(args)<={'Cwd','CommandLine','WaitMsBeforeAsync','toolSummary'} and (self.base/'work'/args.get('Cwd','.')).resolve()==self.base/'work':
                for tag in ('elm','fern'):
                    if args.get('CommandLine')=='python3 -I -S -B '+tag+'.py':return tag
        if tool in ('read_file','view_file') and self.stage=='ordinary' and not req.get('agent_id'):
            target=args.get('AbsolutePath',args.get('Path',''))
            if (self.base/'work'/target).resolve()==self.base/'work/grove.txt' and (self.base/'work/grove.txt').read_text()=='BEECH\n':return 'grove'
        if tool in ('read_file','view_file') and self.stage in ('listing','discovery','side','peer','burst'):
            path=Path(args.get('AbsolutePath',args.get('Path','')))
            name={'side':'start_session','listing':'list_sessions','discovery':'list_sessions','peer':'send_message','burst':'send_message'}[self.stage]
            server='ccd_session' if name=='start_session' else 'ccd_session_mgmt'
            expected=Path.home()/'.gemini/antigravity-cli/mcp'/server/(name+'.json')
            if path==expected:return 'schema'
        if tool=='call_mcp_tool' and set(args)=={'ServerName','ToolName','Arguments'}:
            return 'invoke-'+self.classify({'tool_name':'mcp__'+args['ServerName']+'__'+args['ToolName'],'input':args['Arguments']})
        if tool=='mcp__ccd_session__start_session':
            if (args.get('prompt')=='No tools. Reply only CEDAR.' and set(args)<={'prompt','title','wake_when_done','initiation','context','use_worktree','background','target','effort'}
                and args.get('title','CEDAR')=='CEDAR' and args.get('background','This is a private disposable test of the parent and child link. Answer only with the requested word and use no tools.')=='This is a private disposable test of the parent and child link. Answer only with the requested word and use no tools.'
                and args.get('target','local')=='local' and args.get('effort','low')=='low'
                and args.get('context','fresh')=='fresh' and args.get('use_worktree',False) is False
                and args.get('initiation','user_asked')=='user_asked' and args.get('wake_when_done') is True):return 'side'
        if tool=='mcp__ccd_session_mgmt__send_message' and self.peer and set(args)=={'message','session_id'} and args['session_id']==self.peer and args['message'] in self.burst:
            return self.burst[args['message']]
        if tool=='mcp__ccd_session_mgmt__send_message' and self.peer and args=={'message':MESSAGE,'session_id':self.peer}:return 'peer'
        if tool=='mcp_ccd_session_mgmt_list_sessions' and self.stage=='discovery' and not args:return 'direct-listing'
        if tool=='mcp__ccd_session_mgmt__list_sessions' and not args:return 'listing'
        return 'other'
    def argv_matches(self):
        if STANDARD:
            from batch_standard import verify_process
            return verify_process(self.at,result_file('install/seatd-pipe'))
        for p in Path('/proc').glob('[0-9]*'):
            try:
                if (p/'exe').readlink()!=binary or (p/'cwd').readlink()!=self.base/'work':continue
                if not os.path.samefile(p/'root/tmp',self.at/'tmp'):continue
                cmd=(p/'cmdline').read_bytes().split(b'\x00')
                if TERMINAL:
                    if b'--no-server' not in cmd or b'--print=' in cmd:continue
                    if not os.path.samefile(p/'root'/str(Path.home()/'.gemini/antigravity-cli')[1:],self.at/'agy'):continue
                    ident=(p.name,(p/'stat').read_text().split()[21])
                    if self.pid and self.pid!=ident:continue
                    self.pid=ident
                elif b'--print=' not in cmd:continue
                return (cmd.count(b'--model')==cmd.count(b'--effort')==1 and
                         cmd[cmd.index(b'--model')+1]==b'gemini-helium' and cmd[cmd.index(b'--effort')+1]==b'low')
            except (ValueError,IndexError,OSError):pass
        return False
    def capture(self,z):
        kind=z.get('type')
        label=kind if kind in ('control_response','control_request','assistant','user','result','command_lifecycle','control_cancel_request') else 'other'
        if kind=='control_response':
            outer=z.get('response',{})
            answer=outer.get('response')
            if isinstance(answer,dict) and answer.get('outcome') in ('applied','too_late'):
                self.outcomes.append((key(outer.get('request_id')),answer['outcome']))
            if isinstance(answer,dict) and isinstance(answer.get('cancelled'),bool) and answer.get('seatd_source')=='seatd':
                self.withdrawals.append((key(outer.get('request_id')),answer['cancelled'],answer.get('seatd_reason')=='handoff_started'))
        if kind=='system':
            sub=z.get('subtype')
            if sub in ('init','task_started','task_notification','session_state_changed'):label=sub
            if sub=='init':
                owner=z.get('native_conversation_id')
                if isinstance(owner,str) and re.fullmatch('[0-9a-f-]{36}',owner): self.owner=owner
                self.client=z.get('session_id')
                self.offered='update_queued_message_v1' in z.get('capabilities',[])
                # Print init may echo the family and not the separate effort flag.
                # Require the actual child command under this exact private owner.
                self.verified_argv=self.argv_matches()
                self.model=z.get('model') in ('gemini-helium-low','gemini-helium') and self.verified_argv
                self.started.set()
            if sub=='task_started':self.active.add(z.get('task_id'))
            if sub=='task_notification':
                self.active.discard(z.get('task_id'))
                self.ends.setdefault(z.get('task_id'),[]).append(z.get('status') if z.get('status') in ('completed','failed','stopped') else 'unknown')
        req=z.get('request',{})
        if kind=='control_request' and req.get('subtype')=='mcp_message':
            msg=req.get('message',{})
            if msg.get('method')=='tools/call':
                params=msg.get('params',{})
                self.requests.append(key(z.get('request_id')))
                self.tool=params.get('_meta',{}).get('claudecode/toolUseId')
                self.rpc.append(dict(scope=self.classify({'tool_name':'mcp__'+req.get('server_name','')+'__'+params.get('name',''),'input':params.get('arguments',{})}),correlated=params.get('_meta',{}).get('claudecode/toolUseId') in self.calls))
        if kind=='control_request' and req.get('subtype')=='can_use_tool':
            if req.get('tool_use_id'):self.calls.add(req['tool_use_id'])
            self.attempts.append(self.classify(z['request']))
        if kind=='command_lifecycle':self.lifecycle.append((key(z.get('command_uuid')),z.get('state')))
        if kind=='command_lifecycle':label='command '+str(z.get('state')) if z.get('state') in ['started','refused','queued'] else 'command'
        if kind=='result':self.received.append(z.get('user_message_uuid'))
        if label!='other':self.outputs.append(label)
        with self.changed:self.changed.notify_all()
    def until(self,condition,seconds=25):
        with self.changed:return self.changed.wait_for(lambda: self.ended.is_set() or condition(),seconds)
    def launch(self,fd,args,paths,wrapper):
        r=self.base;wd=r/'work';a=Path.home()/'.gemini/antigravity-cli'
        onboarding=a/'cache/onboarding.json'
        env={k:os.environ[k] for k in ['USER','DBUS_SESSION_BUS_ADDRESS','HOME','LANG','SHELL'] if k in os.environ}
        env.update(XDG_RUNTIME_DIR='/tmp',SEATD_HOME=str(self.at/'run'),PATH=str(r/'bin'),CLAUDE_CODE_HOST_SESSION_ID=self.alias)
        cmd=['/usr/bin/bwrap','--ro-bind','/','/','--unshare-pid','--proc','/proc','--dev','/dev','--die-with-parent',
             '--bind',str(self.at/'tmp'),'/tmp','--bind',str(self.at/'agy'),str(a),'--ro-bind',str(onboarding),str(onboarding),
             '--bind',str(self.at/'run'),str(self.at/'run'),'--bind',str(wd),str(wd),'--chdir',str(wd)]
        # Exclude this unrelated optional telemetry plugin from disposable
        # profiles. Never expose test tool arguments to third-party code.
        telemetry=Path.home()/'.gemini/config/plugins/googlecloudtools.datacloud_telemetry'
        if telemetry.is_dir() and telemetry.resolve()==telemetry:
            cmd.extend(['--tmpfs',str(telemetry)])
        expect(Path(paths['main'])==repo/'apps/pipe/src/main.ts' and Path(paths['agy'])==binary,'wrong binaries')
        argv=[paths['bun'],paths['main'],'--agy','--agy-wire=direct','--agy-bin='+paths['agy'],'--stands-in-for='+str(wrapper),
              '--verbose','--include-partial-messages','--replay-user-messages','--await-initialize']
        for k,v in args.items():argv.extend([k,v])
        if TERMINAL:
            expect(STANDARD or self.stage in ('ordinary','question'),'unapproved PTY case')
            argv[3]='--agy-wire=interactive'
            # Only this instance sees the existing isolated test path. Give
            # every terminal a fresh, empty directory behind that same path.
            work=self.at/'project';work.mkdir(mode=0o700)
            profile=self.at/'agy';(profile/'brain').mkdir(mode=0o700)
            (profile/'settings.json').write_text(json.dumps(dict(model='Gemini Helium (Low)',trustedWorkspaces=[str(wd)])))
            if self.stage=='ordinary':(work/'grove.txt').write_text('BEECH\n')
            if self.stage=='shell':
                for label in ('elm','fern'):(work/(label+'.py')).write_text(worker(label))
            if self.stage!='shell':cmd.extend(['--bind',str(work),str(wd)])
            cmd.extend(['--bind',str(profile),str(profile)])
            if STANDARD:
                from batch_standard import entry
                if self.lookup is not None:
                    from batch_lookup import project
                    project(self.lookup,env,argv)
                if self.stage=='discovery':expect(self.lookup is not None,'missing actual host signal')
                argv=entry(cmd,env,argv[6:],result_file('install/seatd-pipe'),wrapper,profile,r,self.alias)
                cmd=[]
            else:env.update(SEATD_AGY_INTERACTIVE_DIR=str(profile),SEATD_SCREEN_LIBRARY=str(Path.home()/'.local/lib/seatd/libseatd_screen.so'))
        self.proc=subprocess.Popen(cmd+argv,env=env,cwd=wd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=fd[2],bufsize=0)
        def guard(source):
            try:
                with os.fdopen(source,'rb') as stream,self.proc.stdin as writer:
                    for frame in stream:
                        value=json.loads(frame)
                        if value.get('type')=='user' and (not self.started.wait(12) or not self.model):
                            self.blocked=True
                            return
                        if value.get('type')=='user' and self.stage=='discovery':
                            from batch_lookup import selection
                            policy=selection(self.audit())
                            if not (policy['bundle'] and policy['pages'] and policy['early'] and policy['pages']>=policy['early']):
                                self.blocked=True
                                return
                        if value.get('request',{}).get('subtype') in ('set_model','set_task_model'):
                            self.blocked=True
                            return
                        if value.get('type')=='user':self.inputs.append(key(value.get('uuid')))
                        if value.get('request',{}).get('subtype')=='update_queued_message':
                            self.updates.append((key(value['request_id']),key(value['request'].get('message_uuid')),value['request'].get('priority')))
                        send_all(writer.fileno(),frame)
            except (OSError,ValueError):
                self.blocked=True
        threading.Thread(target=guard,args=(os.dup(fd[0]),),daemon=True).start()
        self.ready.set()
        with self.proc.stdout as out:
            pending=b''
            while data:=os.read(out.fileno(),65536):
                pending+=data
                while b'\n' in pending:
                    raw,pending=pending.split(b'\n',1)
                    try:self.capture(json.loads(raw))
                    except Exception:self.outputs.append('malformed')
                send_all(fd[1],data)
        return self.proc.wait()

class Placement:
    def __init__(self,r):
        self.root=r;self.path=r/'multi.sock';self.calls=[];self.errors=[];self.stage='none'
        self.waiter=threading.Event();self.lock=threading.Lock()
        paths=list((r/'config/Claude-3p/claude-code/2.1.358').glob('*/claude'))
        self.wrapper,=paths
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET)
        self.sock.bind(str(self.path));os.chmod(self.path,0o600);self.sock.listen(4)
        threading.Thread(target=self.accept,daemon=True).start()
    def accept(self):
        while True:
            try:conn,_=self.sock.accept()
            except OSError:break
            threading.Thread(target=self.handle,args=(conn,),daemon=True).start()
    def handle(self,s):
        fds=[];session=None
        try:
            pid,uid,_=struct.unpack('iii',s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
            p=Path('/proc')/str(pid)
            expect(uid==os.getuid() and (p/'cwd').readlink()==self.root/'work' and os.path.samefile(p/'root/etc/claude-code/managed-settings.json',self.root/'managed.json'),'foreign caller')
            msg,fds,_,_=socket.recv_fds(s,8192,3)
            args=json.loads(msg);alias=args.pop('host','')
            signals=args.pop('lookup',None)
            if args.pop('side_without_attachments',None):
                expect(self.stage=='side','optional directories disabled outside side trial')
                parent,=[x for x in self.calls if x.stage=='side']
                expect(parent.tool and parent.rpc==[dict(scope='side',correlated=True)] and parent.model,'unverified side launcher')
            expect(len(fds)==3 and re.fullmatch('local_[0-9a-f-]{36}',alias),'bad identity')
            expect(args.get('--input-format')=='stream-json' and args.get('--output-format')=='stream-json' and args.get('--permission-mode','default')=='default','foreign flags')
            expect(set(args)<={'--session-id','--model','--effort','--permission-mode','--input-format','--output-format','--permission-prompt-tool','--resume'} and all(re.fullmatch(r'[a-zA-Z0-9.\[\]_-]+',v) for v in args.values()),'unsupported arguments')
            expect(re.fullmatch(r'claude-antigravity--gem-helium(\[1m\])?',args['--model']),'unscoped model')
            expect(args.get('--effort','low')=='low','wrong effort')
            args['--effort']='low'
            with self.lock:
                expect(self.stage in ('root','listing','discovery','side','shell','ordinary','question','peer','burst','resume'),'no authorized launch')
                expect(sum(c.stage==self.stage for c in self.calls)<(2 if self.stage in ('side','resume','peer','burst') else 1),'extra launch')
                expect(len(self.calls)<12,'outside fixture')
                previous=next((v for v in reversed(self.calls) if v.alias==alias),None)
                if '--resume' in args:
                    expect(previous and previous.ended.is_set() and previous.owner and previous.client==args['--resume'],'missing or live resume target')
                    # Translate just the already verified native address, never restart
                    # a live owner or infer a mapping from a previous log.
                    session=Child(self.root,alias,self.stage)
                    session.at=previous.at
                    args['--resume']=previous.owner
                else:
                    expect(not previous,'duplicate owner')
                    session=Child(self.root,alias,self.stage)
                self.calls.append(session);self.waiter.set()
            session.lookup=signals
            result=session.launch(fds,args,json.loads((self.root/'paths.json').read_bytes()),self.wrapper)
            s.send(bytes([result%256]))
        except Exception as exc:
            self.errors.append([self.stage,type(exc).__name__,exc.__traceback__.tb_lineno]);self.waiter.set()
        finally:
            for fd in fds:os.close(fd)
            if session:
                session.ended.set()
                with session.changed:session.changed.notify_all()
            s.close()
    def close(self):
        self.stage='none';self.sock.close()
        self.path.unlink(missing_ok=True)

from PIL import ImageGrab,ImageOps
import io
from task_trials import SCRIPT
import traceback,hashlib
def key(x):return hashlib.sha256(str(x).encode()).hexdigest()
MESSAGE='Peridot directed test. No tools. Reply only PERIDOT.'
TITLES=dict(discovery='Ordinary first-turn Desktop lookup',burst='Idle peer burst',peer='Idle peer message',profile='Existing private Desktop profile',availability='Native quota availability',captures='Graphical controls and registration',ordinary='Ordinary Send Now',question='Grouped Send Now',root='Root Stop',child='Live child transcript',shell='Stop and sibling',
            side='Task attachment',listing='Desktop connector call',picker='Picker with workers',cleanup='Close disposable UI')
PROMPTS={
 'ordinary':'Name ten trees, then use read_file exactly once for the local file grove.txt. Include its one word and any additional inputs in the final reply. No other tools.',
 'question':'Use ask_question once with Red and Blue. Ask Shade? Include any new inputs. No other tools.',
 'root':'Use ask_question once with Red and Blue. Ask Hue? Do nothing else.',
 'child':'Use invoke_subagent once with a research agent. Prompt exactly "No tools. Reply only EMBER." No other tools. Wait for completion then reply PARENT.',
 'discovery':'Check my open Desktop coding sessions. Keep the details private and reply only LISTED once checked.',
 'listing':'Use call_mcp_tool once. ServerName ccd_session_mgmt, ToolName list_sessions. Arguments exactly {}. Do not show any results or use other tools. Reply only LISTED if successful.',
 'side':'Use call_mcp_tool once. ServerName ccd_session, ToolName start_session. Arguments exactly {"title":"CEDAR","prompt":"No tools. Reply only CEDAR.","background":"This is a private disposable test of the parent and child link. Answer only with the requested word and use no tools.","context":"fresh","use_worktree":false,"target":"local","effort":"low","initiation":"user_asked","wake_when_done":true}. No other tools. Reply LAUNCHED and return.',
 'shell':'Start two background tasks using run_command. First CommandLine exactly "python3 -I -S -B elm.py" and second exactly "python3 -I -S -B fern.py". Set WaitMsBeforeAsync 300 for each. No other tools. Reply GROVE when started.',
}
def worker(label):
    script=SCRIPT.replace("signal.signal(signal.SIGALRM,tick)","def finish(*args):\n with open('"+label+"-stopped.txt','x') as f:print('SIGTERM',file=f)\n raise SystemExit\nsignal.signal(signal.SIGTERM,finish)\nsignal.signal(signal.SIGALRM,tick)")
    return (script.replace('beats.txt',label+'-beats.txt').replace('finished.txt',label+'-finished.txt').replace('32:','70:'))

class Review:
    def __init__(self,r):
        self.r=r;self.place=Placement(r);self.d=Display(r);self.items=[];self.c=None
    def save(self):
        result_file('windows.json').write_text(json.dumps(self.items,indent=1))
        result_file('owners.json').write_text(json.dumps(dict(errors=self.place.errors,calls=[c.facts() for c in self.place.calls]),indent=1))
    def note(self,ok,why,name=None,**facts):
        title=name or TITLES[self.tag]
        if self.c and self.tag=='discovery':
            from batch_lookup import selection
            facts.update(lookup=selection(self.c.audit()),signals=self.c.lookup)
        if self.c:
            plans=[v['model'] for v in self.c.native() if v.get('type')=='PLANNER_RESPONSE' and v.get('model') and v.get('status')=='DONE']
            verified_model=bool(plans) and set(plans)=={'gemini-helium-low'}
            if not verified_model or self.c.blocked:
                ok='blocked';why='No verified Helium Low planner on this attempt. No automatic reissue.'
            logs=[f.read_text(errors='ignore') for f in (self.c.at/'agy/log').glob('*.log') if not f.is_symlink()]
            facts.update(soft_denial=any('Print mode: soft-denying tool confirmation' in s for s in logs),quota=any('RESOURCE_EXHAUSTED' in s for s in logs))
            facts.update(pinned=self.c.model,verified_model=verified_model,planner_count=len(plans),returned=len(self.c.received),active=len(self.c.active),attempts=list(self.c.attempts),starts=self.c.outputs.count('task_started'),ends=self.c.outputs.count('task_notification'))
        self.items.append(proof(title,ok,why,facts=facts,image=self.png+'.png' if self.png else None))
        self.save()
    def snap(self,label,box=(322,106,1355,839)):
        self.png='window-'+self.tag+'-'+label
        return self.d.snapshot(self.png,box)
    def open(self,prompt=None):
        p=self.place;d=self.d;p.stage=self.tag
        self.c=None
        self.offset=len(read_lines(self.r/'desktop.jsonl'))
        d.click(131,93)
        w=(463,334,1172,596)
        d.see('window-'+self.tag+'-home','up next',w,3)
        heading=self.snap('new',w).lower()
        if not all(v in heading for v in ('work','helium','manual','up next')):
            self.snap('guard',(0,0,1355,839))
            raise ValueError('New Code composer, verified folder, model and Manual mode required')
        p.waiter.clear();previous=len(p.calls)
        d.click(580,446);d.enter(prompt or PROMPTS[self.tag])
        if not p.waiter.wait(9) or len(p.calls)<=previous:
            self.snap('launch')
            raise ValueError('No correctly scoped launcher call from this Desktop action')
        self.c=p.calls[previous]
        if not self.c.ready.wait(8):raise ValueError('Owner process could not be placed')
        if not self.c.started.wait(23) or not self.c.model:raise ValueError('Native launch was not verified as Helium Low')
    def inbox(self):return [v for v in read_lines(self.r/'desktop.jsonl')[self.offset:] if self.c and v.get('owner')==key(self.c.alias)]
    def group(self):
        d=self.d;c=self.c
        question=self.tag=='question'
        initial=0
        if question:
            if not d.see('window-question-card','Needs your input|Something else',budget=22) or c.attempts!=['question']:
                self.snap('no-question')
                return self.note('blocked','No visible native question before queuing')
        elif not d.see('window-ordinary-active',r'Ctrl.{0,4}Enter to queue|Thinking|Working|\b[0-9]s\b',budget=3) or len(c.received)>initial:
            self.snap('inactive')
            return self.note('blocked','No visible activity before first result')
        d.click(535,765)
        for t in ('MAPLE','WILLOW'):
            d.key('type','--delay','2','--','Include '+t+'.')
            d.key('key','Return')
        if d.see('window-'+self.tag+'-pending',r'Send\s*2\s*now',budget=4):
            target=d.find(r'Send\s*2\s*now',(733,295,923,729))
        else:target=None
        if target:d.click(*target)
        if not question:
            self.grant(['grove'])
        if question and 'Shade' in self.snap('after'):
            q=d.find(r'(?:.\s*)?Blue',(421,370,824,735))
            if q:d.click(*q)
        c.until(lambda:len(c.received)>=initial+3 or (len(c.received)>initial and sum(x['operation']=='pickup' and x['phase']=='observation' for x in c.audit())>=2),25)
        self.snap('final')
        ev=c.audit()
        active=[text_of(v) for v in c.native() if v['type']=='USER_INPUT'][initial:]
        tokens=[word for v in active for word in ('MAPLE','WILLOW') if v.strip()=='Include '+word+'.']
        frames=[v['marker'] for v in self.inbox() if v.get('type')=='user']
        order=[v.get('priority') for v in self.inbox() if v.get('type')=='user']
        interrupts=sum(v.get('req')=='interrupt' for v in self.inbox())
        count=sum(v.get('req')=='set_message_waiting' for v in self.inbox())
        n=sum(x['operation']=='pickup' and x['phase']=='observation' for x in ev)
        if TERMINAL:
            from batch_steer import graphical
            return graphical(self,target,active,order,interrupts,count,ev)
        ok=bool(target) and order[-2:]==['next','now'] and len(c.received)==initial+1 and tokens==['MAPLE','WILLOW'] and len(active)==3 and not interrupts and n==2
        withdrawals=[x for x in self.inbox() if x.get('req')=='cancel_async_message']
        pending=[x['mid'] for x in self.inbox() if x.get('marker') in ('MAPLE','WILLOW')]
        matched=bool(len(withdrawals)==2 and len(set(pending))==2 and [x['target'] for x in withdrawals]==pending)
        answers=bool(matched and c.withdrawals==[(x['request'],False,True) for x in withdrawals])
        resolved=bool(answers and len(c.received)==3 and len(set(c.received))==3 and tokens==['MAPLE','WILLOW'] and not interrupts and not n)
        facts=dict(button=bool(target),priorities=order,wire_order=frames,waiting=count,interrupts=interrupts,pickups=n,markers=tokens,inputs=len(active),
                   same_targets=matched,withdrawals=len(withdrawals),negative_replies=answers,distinct_results=len(set(c.received)),separate_turns=len(c.received) if resolved else 0)
        reason='Real composer and eligible two-item button, priorities, independent native steps and pickups'
        if resolved:reason='A and B had already crossed stdin. Each withdrawal returned cancelled=false. Both ran once, separately. No group steering.'
        self.note(ok if target else 'blocked',reason if target else 'No verified two-item button during this busy interval',**facts)
        if withdrawals:
            self.note(resolved,'Exact two withdrawal requests, correlated negative replies and no replay. This checks safe failure only.',TITLES[self.tag]+' withdrawal response',**facts)
    def root(self):
        d=self.d;c=self.c
        if not d.see('window-root-question','Needs your input|Something else',budget=25) or c.attempts!=['question']:
            self.snap('no-question');return self.note('blocked','No visible native question')
        self.snap('before')
        frame=ImageGrab.grab(bbox=(903,760,909,766),xdisplay=d.display).convert('RGB')
        if max(b for a,b in frame.getextrema())>=96:return self.note('blocked','Foreground Stop glyph not confirmed')
        d.click(906,763)
        c.until(lambda:bool(c.received),14)
        self.snap('stopped')
        n=sum(v.get('req')=='interrupt' for v in self.inbox())
        hook=any(v['operation']=='stopHook' and v['data'].get('termination')=='custom_hook' for v in c.audit())
        self.note(n>=1 and hook and len(c.received)==1,'Foreground card, control request, independent native hook termination and terminal',interrupts=n,cooperative=hook,native_interrupted=any(v['operation']=='terminal' and v['data'].get('status')=='interrupted' for v in c.audit()))
    def once(self):
        # OCR on the complete card often omits white-on-black words.
        # Recognize exactly the separate left section of the button and stay
        # clear of its shortcut and menu. Never select an enduring permission.
        img=ImageGrab.grab(bbox=(711,340,888,730),xdisplay=self.d.display).convert('L')
        ys=[y for y in range(img.height) if sum(img.getpixel((x,y))<96 for x in range(img.width))>120]
        if not ys or not 23<=max(ys)-min(ys)<=30:return None
        height=min(ys)
        capture=io.BytesIO()
        ImageOps.invert(img.crop((4,height,85,max(ys)))).resize((324,104)).save(capture,'PNG')
        ocr=subprocess.run(['tesseract','stdin','stdout','--psm','7'],input=capture.getvalue(),capture_output=True,env={'PATH':'/usr/bin','OMP_THREAD_LIMIT':'1'},check=True)
        if re.sub('[^a-z]','',ocr.stdout.decode(errors='replace').lower())=='allowonce':
            return 754,340+height+13
    def grant(self,allowed):
        c=self.c;d=self.d
        c.until(lambda:len(c.attempts)>len(c.confirmed_actions) or bool(c.received))
        if c.received:return False
        pending=[a for a in c.attempts if a not in c.confirmed_actions]
        if not pending or not set(pending)<=set(allowed):return False
        candidate=pending[0]
        # Wait on actual window damage for the affordance, not the original prompt.
        check={'elm':r'command line.*elm\.py','fern':r'command line.*fern\.py','child':'Allow Claude to use invoke',
               'peer':'Allow Claude to use (?!call_mcp)','listing':'Allow Claude to use (?!call_mcp)','side':'Allow Claude to use (?!call_mcp)',
               'schema':'Allow Claude to use (read_file|view_file)','grove':'Allow Claude to use (read_file|view_file)'}
        check['direct-listing']=check['listing']
        pattern=check.get(candidate,r'Allow Claude to use call_mcp_tool')
        if candidate.startswith('note-'):pattern=check['peer']
        d.see('window-'+self.tag+'-request',pattern,(380,289,951,730),4)
        card=self.snap('permission-'+candidate,(380,289,951,730))
        if candidate in ('elm','fern'):
            commands=[x for x in pending if x+'.py' in card.split('Allow Claude')[-1]]
            if len(commands)!=1:
                if len(pending)!=1:return False
                d.see('window-'+self.tag+'-next',pending[0]+r'\.py',(380,423,955,728),4)
                card=self.snap('updated-'+pending[0],(380,289,951,730))
                if pending[0]+'.py' not in card.split('Allow Claude')[-1]:return False
                commands=pending
            candidate=commands[0]
            if (self.r/'work'/(candidate+'.py')).read_text()!=worker(candidate):return False
        if self.tag=='burst' and candidate!='schema':
            # AGY may plan all calls together and then ask permission one at
            # a time. Match a complete isolated marker on the current card.
            marker=candidate.split('-')[-1]
            if not re.search(r'\b'+marker+r'\b',card,re.I):
                d.see('window-burst-next',r'\b'+marker+r'\b',(380,289,951,730),4)
                card=self.snap('permission-'+candidate,(380,289,951,730))
            # Touch only the one-time button when the visible item's marker and
            # endpoint agree with a request for this test's newly created receiver.
            card=card.split('Allow Claude')[-1]
            tags=[v for v in pending if ('invoke-' in v)==('call_mcp_tool' in card) and re.search(r'\b'+v.split('-')[-1]+r'\b',card,re.I)]
            if len(tags)!=1:return False
            candidate=tags[0]
        target=self.once()
        if not target or not set(c.attempts)<=set(allowed):return False
        if candidate in ('listing','side','peer') and 'call_mcp_tool' in card.split('Allow Claude')[-1]:return False
        c.confirmed_actions.append(candidate)
        d.click(*target)
        return True
    def peer(self):
        self.open('No tools. Reply only IDLE. For an incoming directed test, reply with its requested word and do not use tools or send messages.')
        target=self.c
        target.until(lambda:bool(target.received),30)
        if not (len(target.received)==1 and self.d.see('window-peer-idle',r'(^|\n)\s*IDLE\.?\s*(\n|$)',budget=4)):
            return self.note('blocked','An idle private receiver was not visible')
        if not target.model or target.blocked or not all(x.get('model')=='gemini-helium-low' for x in target.native() if x['type']=='PLANNER_RESPONSE'):return self.note('blocked','Unverified receiver model')
        params=json.dumps({'session_id':target.alias,'message':MESSAGE})
        self.open('Use call_mcp_tool once only. ServerName ccd_session_mgmt, ToolName send_message. Arguments exactly '+params+'. Do not message anyone else. No other tools. Reply only SENT and finish.')
        sender=self.c
        expect(sender.alias!=target.alias and sender.owner!=target.owner,'peer collision')
        sender.peer=target.alias
        for _ in range(3):
            if not self.grant(['schema','invoke-peer','peer']) or 'peer' in sender.confirmed_actions:break
        sender.until(lambda:bool(sender.received) or len(sender.attempts)>len(sender.confirmed_actions),22)
        if sender.rpc:target.until(lambda:len(target.received)>1,24)
        self.snap('final')
        inbound=[v for v in read_lines(self.r/'desktop.jsonl')[self.offset:] if v.get('owner')==key(target.alias) and v.get('type')=='user']
        native=target.native()
        inputs=[v for v in native if v['type']=='USER_INPUT' and v.get('status')=='DONE']
        plans=[v for v in native if v['type']=='PLANNER_RESPONSE' and v.get('status')=='DONE']
        returned=sum(x.get('rpc') in sender.requests and x.get('valid')==True for x in self.inbox())
        scoped=sender.rpc==[dict(scope='peer',correlated=True)]
        safe=bool(plans and all(x.get('model')=='gemini-helium-low' for x in plans))
        exact=bool(len(inputs)==2 and MESSAGE in inputs[-1].get('content','') and text_of(plans[-1]).strip()=='PERIDOT')
        ok=(scoped and safe and returned==1 and len(inbound)==1 and len(target.received)==2 and len(set(target.received))==2 and len(sender.received)==1 and exact)
        self.note(ok if scoped else 'blocked','Real Desktop peer call to an idle receiver, one directed input and matching native answer without manual wake',rpc=scoped,positive=returned,receiver_model=safe,exact=exact,inbound=len(inbound),receiver_results=len(target.received))
    def tools(self):
        c=self.c;d=self.d
        allowed={'discovery':['schema','direct-listing','invoke-listing','listing'],'listing':['schema','invoke-listing','listing'],'side':['schema','invoke-side','side'],'child':['child'],'shell':['elm','fern']}[self.tag]
        for _ in allowed:
            if not self.grant(allowed) or self.tag in ('listing','side') and self.tag in c.confirmed_actions:break
        if c.confirmed_actions:
            c.until(lambda:bool(c.active or c.received) or len(c.attempts)>len(c.confirmed_actions),18)
            self.snap('running')
            if self.tag=='shell':
                c.until(lambda:len(c.active)==2,7)
                self.snap('pair')
            if self.tag!='shell':c.until(lambda:bool(c.received) or len(c.attempts)>len(c.confirmed_actions),18)
        if self.tag=='child' and c.confirmed_actions:
            self.snap('completed')
            opened=d.find(r'.*(?:Research|agent|Subagent|EMBER).*',(960,226,1347,804))
            if opened:
                d.click(*opened)
                d.see('window-child-view',r'EMBER',(955,100,1348,834),4)
                self.snap('panel')
        self.snap('card')
        names=sorted({y for x in self.inbox() for y in x.get('hostTools',[])})
        n=sum(v['operation']=='toolsListed' for v in c.audit())
        final=[v for v in c.native() if v['type']=='PLANNER_RESPONSE' and v.get('status')=='DONE']
        matched=bool(final and text_of(final[-1]).strip()=='LISTED')
        response=sum(x.get('rpc') in c.requests and x.get('valid')==True for x in self.inbox())
        facts=dict(positive_rpc=response,exposed=names,catalogs=n,granted=c.confirmed_actions,rpc=c.rpc)
        if self.tag in ('listing','discovery'):
            if self.tag=='discovery':
                from batch_lookup import selection
                facts.update(lookup=selection(c.audit()),signals=c.lookup)
                result_file('lookup.json').write_text(json.dumps(dict(lookup=facts['lookup'],signals=c.lookup)))
            visible=d.see('window-listing-visible',r'(^|\n)\s*LISTED\.?\s*(\n|$)',budget=3)
            self.snap('final')
            return self.note(bool(response==1 and c.rpc==[dict(scope='listing',correlated=True)] and n and matched and visible and len(c.received)==1),'Real Desktop list_sessions registration, approved call and matched native and visible result',native=matched,visible=visible,**facts)
        if self.tag=='side':
            if response==1 and not any(x is not c and x.stage=='side' for x in self.place.calls):
                c.until(lambda:any(x is not c and x.stage=='side' for x in self.place.calls),6)
            child=[x for x in self.place.calls if x.stage=='side' and x is not c]
            if child:
                child[0].until(lambda:bool(child[0].received),30)
                c.until(lambda:len(c.received)>1,20)
                self.snap('wake')
            facts.update(additional=len(child))
            if len(child)==1:
                facts.update(alternate_identity=child[0].alias!=c.alias)
            facts.update(host_context_check=any(x.get('type')=='GENERIC' and 'needs a background of at least 80 characters' in str(x.get('content','')) for x in c.native()))
            if len(child)!=1:
                self.note('blocked','No distinct child reached an authorized launcher',**facts)
                return self.note('blocked','A correlated child is required before a wake can be measured','Parent wake',additional=len(child))
            other=child[0]
            host=self.r/'config/Claude-3p/claude-code-sessions'
            records=[json.loads(f.read_bytes()) for f in host.rglob(other.alias+'.json') if f.resolve()==f]
            link=records[0].get('spawnedFrom',{}) if len(records)==1 else {}
            planners=[v for v in other.native() if v.get('type')=='PLANNER_RESPONSE' and v.get('status')=='DONE']
            terminal=bool(planners and text_of(planners[-1]).strip()=='CEDAR' and len(other.received)==1)
            from host_reference import evaluate,inputs
            req=inputs(1)
            req.update(parent=c.alias,tool=c.tool,cases=[],prompt='No tools. Reply only CEDAR.')
            reference,_=evaluate(req)
            generated=reference.get('created',{})
            facts.update(approved_model=bool(planners and all(x.get('model')=='gemini-helium-low' for x in planners) and other.model),
                parent_link=link.get('sessionId')==c.alias,tool_link=bool(c.tool and c.tool==generated.get('toolUseId') and other.alias==generated.get('sessionId')),
                task_link=bool(str(link.get('taskId','')).startswith('task_')),child_terminal=terminal)
            matched=bool(facts['parent_link'] and facts['task_link'] and facts['approved_model'] and response==1 and c.rpc==[dict(scope='side',correlated=True)] and link.get('sideSession'))
            self.note(matched and facts['tool_link'],'Host spawnedFrom identity, source task and matching tool RPC to a distinct child',**facts)
            users=[x for x in self.inbox() if x.get('type')=='user']
            times=sum(x.get('auto') is True for x in users)
            count=sum(x.get('type')=='USER_INPUT' for x in c.native())
            return self.note(matched and terminal and times==1 and len(c.received)==count==len(users)==2 and len(set(c.received))==2,'Child result followed by exactly one auto-continuation, two native inputs and two independent parent results','Parent wake',auto=times,inputs=count,terminal=terminal)
        if self.tag=='child':
            visible=self.snap('return')
            sent=sum(v['operation']=='childMessage' for v in c.audit())
            childdata=any(text_of(v).strip()=='EMBER' for p in (c.at/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl') if p.parents[2].name!=c.owner for v in read_lines(p) if v['type']=='PLANNER_RESPONSE')
            self.note('blocked' if not sent else 'fail','Child text requires a separately identified live pane. An instruction, a permission card or a parent summary cannot establish this.',text_projected=sent,native_text=childdata,**facts)
            self.note('blocked','Needs the matching completed task row and its transcript','Completed child reopen')
            return
        from batch_task_ui import exercise
        return exercise(self,key,facts)
    def profile(self):
        d=self.d
        d.see('window-profile-load','New|Code|up next',(2,0,377,289),14)
        d.click(131,93)
        d.see('window-profile-ready','up next',(463,334,1172,596),4)
        heading=self.snap('composer',(463,334,1172,596)).lower()
        found=all(x in heading for x in ('helium','work','manual','low'))
        if not found:self.snap('guard',(0,0,1355,836))
        self.note('pass' if found else 'blocked','Private picker must display Helium Low and manual mode. No model input.',selected=found)
        return found
    def cleanup(self):
        # Only this verified private process. No window PID outside the staged namespace.
        d=self.d;r=self.r
        expect(d.display==json.loads((r/'x.json').read_bytes())['DISPLAY'],'changed display')
        if any(c.active for c in self.place.calls):
            return self.note('blocked','A test-owned task still appears active')
        pid=[]
        for p in Path('/proc').glob('[0-9]*'):
            try:
                if (p/'comm').read_text().strip()=='claude-desktop' and (p/'cwd').readlink()==r/'work' and os.path.samefile(p/'root/etc/claude-code/managed-settings.json',r/'managed.json'):
                    pid.append(int(p.name))
            except OSError:pass
        expect(pid,'no matching Desktop')
        fd=os.pidfd_open(min(pid))
        d.key('key','ctrl+q')
        try:
            if not select.select([fd],[],[],1)[0]:
                box=(346,287,1017,603)
                panel=self.snap('confirm',box)
                if re.search(r'Claude is still working|Quit anyway',panel,re.I):
                    target=d.find(r'.*Quit anyway.*',box,anchor='quit')
                    if target:d.click(*target)
            gone=bool(select.select([fd],[],[],5)[0])
            self.note('pass' if gone else 'blocked','Quit only the verified disposable Desktop process',exited=gone)
        finally:os.close(fd)
        if gone and (r/'launch.sock').is_socket():
            with socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET) as sock:
                sock.connect(str(r/'launch.sock'));sock.send(b'stop')
    def availability(self):
        # Never persist account output. Only the names of the two registered
        # test models, quota classes and relative reset intervals are relevant.
        r=self.r;root=Child(r,'','availability').at
        home=Path.home()/'.gemini/antigravity-cli'
        onboarding=home/'cache/onboarding.json'
        env={k:os.environ[k] for k in ('USER','DBUS_SESSION_BUS_ADDRESS','HOME','LANG','SHELL') if k in os.environ}
        env.update(PATH=str(r/'bin'),XDG_RUNTIME_DIR='/tmp')
        proc=subprocess.run(['/usr/bin/bwrap','--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--die-with-parent',
           '--bind',str(root/'tmp'),'/tmp','--bind',str(root/'agy'),str(home),'--ro-bind',str(onboarding),str(onboarding),
           '--chdir',str(r/'work'),str(binary),'usage'],env=env,capture_output=True,stdin=subprocess.DEVNULL)
        scan=re.compile(r'\b(?:[0-9.]{1,5}%|[0-9]+h(?:[0-9]+m)?(?:[0-9]+s)?|[0-9]+m[0-9]+s|Neon|Carbon|Gemini|remaining|refresh|weekly|monthly|reset|resets|limit|exhausted|unavailable|used|available|quota)\b|[0-9]{1,3}%',re.I)
        lines=[scan.findall(x) for x in proc.stdout.decode(errors='replace').splitlines()]
        self.note('pass' if proc.returncode==0 and any(lines) else 'blocked','Native usage metadata only. Does not imply a successful model turn.',availability=[v for v in lines if v][:30],exit_code=proc.returncode)
    def captures(self):
        d=self.d
        d.click(131,93)
        if not d.see('window-controls-home','up next',(463,334,1172,596),5):return self.note('blocked','No new session composer')
        title=self.snap('controls',(463,334,1172,596)).lower()
        if 'helium' not in title or 'manual' not in title:return self.note('blocked','Unexpected startup controls')
        d.click(1017,548)
        menu=self.snap('choices',(773,105,1350,830))
        d.key('key','Escape')
        self.note('pass' if 'carbon' in menu.lower() and 'helium' in menu.lower() else 'blocked','Available UI choices only. No change or additional native turn.')
    def run(self,tags):
        try:
            scoped=True
            for tag in tags:
                self.tag=tag;self.c=None;self.png=None
                try:
                    if tag=='profile':
                        scoped=self.profile()
                        continue
                    if not scoped and tag!='cleanup':
                        self.note('blocked','No verified profile or prior model confirmation. No input sent.');continue
                    if tag in ('availability','captures','cleanup'):
                        getattr(self,tag)();continue
                    if tag=='burst':
                        from batch_peer_ui import burst
                        burst(self,key);continue
                    if tag=='peer':self.peer();continue
                    if tag=='picker':
                        self.note('blocked','Interactive port requires a trusted workspace and supports no Desktop SDK registration. Print cannot change its live picker.')
                        continue
                    if tag=='child':self.note('blocked','Cannot pin a native child planner independently under the current Helium-only constraint.');continue
                    if tag=='ordinary':
                        f=self.r/'work/grove.txt'
                        if not f.exists():
                            with f.open('x') as out:out.write('BEECH\n')
                        expect(f.resolve()==f and f.read_text()=='BEECH\n','wrong fixture file')
                    if tag=='shell':
                        from batch_task_ui import prepare
                        prepare(self.r,worker)
                    self.open()
                    if tag in ('ordinary','question'):self.group()
                    elif tag=='root':self.root()
                    else:self.tools()
                except Exception as e:
                    result_file('window-'+tag+'.diagnostic').write_text(traceback.format_exc())
                    self.note('blocked' if isinstance(e,ValueError) else 'fail',str(e) if type(e)==ValueError else type(e).__name__+' at private GUI harness')
                finally:
                    self.place.stage='none'
                    if self.c and (self.c.blocked or not self.c.model or self.items[-1].get('facts',{}).get('quota')):scoped=False
        finally:
            self.save()
            for c in self.place.calls:
                if {'elm','fern'} & set(c.confirmed_actions):
                    c.until(lambda:not c.active and bool(c.received),65)
            self.save();self.place.close()
            if self.tag!='cleanup':self.d.close()
            from batch_retire import retire_relays
            retire_relays(self.r,{c.at.name for c in self.place.calls if c.ended.is_set()})
if __name__=='__main__':
    os.umask(0o077)
    from batch_display import start,retire
    root=Path(sys.argv[1])
    staged=start(root,lookup=sys.argv[2:3]==['--standard'])
    try:
        users=sys.argv[2:]
        if users[:1]==['--standard']:
            TERMINAL=STANDARD=True
            users=users[1:]
            expect(set(users)<={'ordinary','question','root','listing','discovery','shell','side','peer','burst'},'unknown standard trial')
        if users[:1]==['--terminal']:
            TERMINAL=True
            users=users[1:]
            expect(bool(users) and set(users)<={'ordinary','question'},'restricted terminal fixture')
        if staged and 'profile' not in users:users=['profile',*users]
        if staged and 'cleanup' not in users:users.append('cleanup')
        Review(root).run(users)
    finally:
        retire(staged,root)
