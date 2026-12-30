"""Operate only the pre-staged, disposable Xvfb Code window. Never attach to a default display."""
import ctypes as c, io, os, json, subprocess, sys, sqlite3, re, select, time
from pathlib import Path
from PIL import ImageGrab
from run_output import result_file
from matrix import repo
from live_probe import text_of
from batch_verify import expect

def verified(r):
    root=Path('/var/tmp')/('seatd-wire-review-'+str(os.getuid()))
    expect(r.parent==root and r.name.startswith('graphic-') and r.resolve()==r and not r.stat().st_mode&0o077 and r.stat().st_uid==os.getuid(),'not disposable')
    expect((r/'work').resolve()==r/'work' and ((r/'launch.sock').is_socket() or (r/'multi.sock').is_socket()),'missing test process placement')
    p=json.loads((r/'paths.json').read_bytes())
    expect(Path(p['main'])==repo/'apps/pipe/src/main.ts' and Path(p['agy'])==(Path.home()/'.local/bin/agy').resolve(),'wrong launcher')
    x=json.loads((r/'x.json').read_bytes())
    auth=Path(x['XAUTHORITY'])
    expect(auth.resolve().is_relative_to(r/'tmp') and auth.is_file() and x['DISPLAY']!=os.getenv('DISPLAY') and re.fullmatch(r':\d+',x['DISPLAY']),'bad display')
    found=set()
    for f in Path('/proc').glob('[0-9]*'):
        try:
            role=(f/'comm').read_text().strip()
            if role not in ('Xvfb','claude-desktop'):continue
            a=(f/'cmdline').read_bytes().split(b'\0')
            if role=='Xvfb' and x['DISPLAY'].encode() in a and bytes(auth) in a and b'-nolisten' in a:found.add(role)
            if role=='claude-desktop' and (f/'cwd').readlink()==r/'work' and (f/'exe').readlink()==Path('/usr/lib/claude-desktop/claude-desktop') and os.path.samefile(f/'root/etc/claude-code/managed-settings.json',r/'managed.json') and os.path.samefile(f/'root'/str(r/'config/Claude-3p')[1:],r/'config/Claude-3p'):found.add(role)
        except OSError:pass
    expect(found=={'Xvfb','claude-desktop'},'cannot verify private display and profile')
    os.environ.update({k:x[k] for k in ('DISPLAY','XAUTHORITY')})
    return x['DISPLAY']

class Display:
    def __init__(self,r):
        self.display=verified(r)
        self.x=c.CDLL('libX11.so.6')
        self.d=c.CDLL('libXdamage.so.1')
        self.x.XOpenDisplay.restype=c.c_void_p
        self.conn=c.c_void_p(self.x.XOpenDisplay(self.display.encode()))
        expect(self.conn.value,'private display not open')
        self.fd=self.x.XConnectionNumber(self.conn)
        event=c.c_int();error=c.c_int()
        expect(self.d.XDamageQueryExtension(self.conn,c.byref(event),c.byref(error)),'no damage feed')
        self.d.XDamageCreate(self.conn,self.x.XDefaultRootWindow(self.conn),0)
        self.x.XSync(self.conn,1)
    def key(self,*keys):
        subprocess.run(['/usr/bin/xdotool',*map(str,keys)],check=True,stdout=subprocess.DEVNULL)
    def click(self,x,y):
        self.key('mousemove',x,y,'click','1')
    def enter(self,s):
        self.key('type','--delay','5','--',s)
        self.key('key','Return')
    def snapshot(self,name,box=(377,205,955,835)):
        frame=ImageGrab.grab(bbox=box,xdisplay=self.display)
        path=result_file(name+'.png')
        frame.save(path)
        out=io.BytesIO()
        frame.resize((frame.width*2,frame.height*2)).save(out,'PNG')
        return subprocess.run(['tesseract','stdin','stdout','--psm','6'],input=out.getvalue(),capture_output=True,check=True,env={'OMP_THREAD_LIMIT':'1','PATH':'/usr/bin:/bin'}).stdout.decode(errors='replace')
    def see(self,name,pattern,box=None,budget=30):
        deadline=time.monotonic()+budget
        buf=c.create_string_buffer(256)
        while True:
            while self.x.XPending(self.conn)>0:self.x.XNextEvent(self.conn,buf)
            content=self.snapshot(name,*([box] if box else []))
            if re.search(pattern,content,re.I):return True
            if 'Something went wrong' in content or time.monotonic()>=deadline:return False
            if not self.x.XPending(self.conn) and not select.select([self.fd],[],[],max(0,deadline-time.monotonic()))[0]:
                return bool(re.search(pattern,self.snapshot(name,*([box] if box else [])),re.I))
    def find(self,phrase,box=(380,170,952,807),anchor=None):
        """Return a click point only if a unique OCR line matches in the scoped region."""
        frame=ImageGrab.grab(bbox=box,xdisplay=self.display)
        out=io.BytesIO()
        frame.resize((frame.width*2,frame.height*2)).save(out,'PNG')
        rows=subprocess.run(['tesseract','stdin','stdout','--psm','6','tsv'],input=out.getvalue(),capture_output=True,check=True,env={'OMP_THREAD_LIMIT':'1','PATH':'/usr/bin:/bin'}).stdout.decode(errors='replace')
        lines={}
        for line in rows.splitlines()[1:]:
            info=line.split('\t')
            if len(info)!=12 or info[0]!='5' or not info[-1].strip():continue
            lines.setdefault(tuple(info[1:5]),[]).append(info)
        targets=[]
        for words in lines.values():
            txt=' '.join(w[-1] for w in words)
            if re.fullmatch(phrase,txt,re.I):
                match=[word for word in words if word[-1].lower()==anchor] if anchor else [words[-1]]
                if len(match)!=1:continue
                x,y,w,h=map(int,match[0][6:10])
                targets.append((box[0]+(x+w//2)//2,box[1]+(y+h//2)//2))
        return targets[0] if len(targets)==1 else None
    def close(self):
        self.x.XCloseDisplay(self.conn)

def read_lines(f):
    return [json.loads(l) for l in f.read_bytes().splitlines() if l.endswith(b'}')]
def inspect(r):
    agents={}
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            if (proc/'cwd').readlink()!=r/'work':continue
            cmd=(proc/'cmdline').read_bytes().split(b'\0')
            ppid=int((proc/'stat').read_text().split()[3])
            if bytes(repo/'apps/pipe/src/main.ts') in cmd and b'--agy-wire=direct' in cmd:agents[int(proc.name)]=(ppid,'pipe')
            if (proc/'exe').readlink()==(Path.home()/'.local/bin/agy').resolve() and b'--print=' in cmd:agents[int(proc.name)]=(ppid,'native')
            if bytes(r/'wrapper') in cmd:agents[int(proc.name)]=(ppid,'wrapper')
        except OSError:pass
    return any(role=='native' and agents.get(parent,(0,''))[1]=='pipe' for parent,role in agents.values()) and any(role=='wrapper' for _,role in agents.values())

def drive(r):
    items=[]
    def note(name,state,reason,**facts):
        items.append(dict(name=name,state=state,reason=reason,**facts))
        result_file('ui.json').write_text(json.dumps(items,indent=2))
    def transcripts():return set((r/'home/.gemini/antigravity-cli/brain').glob('*/.system_generated/logs/transcript_full.jsonl'))
    def ledgers():return set((r/'owner').rglob('exchange.sqlite'))
    def logs():
        dirs=transcripts()-before
        dbs=ledgers()-base
        if len(dirs)!=1 or len(dbs)!=1:return [],[]
        with sqlite3.connect(next(iter(dbs)).resolve().as_uri()+'?mode=ro',uri=True) as con:
            operations=con.execute('select operation,phase from exchange order by seq').fetchall()
        return read_lines(next(iter(dirs))),operations
    def inbox():return read_lines(r/'desktop.jsonl')[start:]
    def finished(n):
        # Wait for writes to this owner's journal. A rendered text delta by itself
        # need not be the final native event. No private signal is used to send input.
        dirs=ledgers()-base
        if len(dirs)!=1:return logs()
        lib=c.CDLL(None)
        fd=lib.inotify_init1(os.O_CLOEXEC|os.O_NONBLOCK)
        expect(fd>=0,'no journal watcher')
        try:
            expect(lib.inotify_add_watch(fd,bytes(next(iter(dirs)).parent),2|8|256)>=0,'owner directory gone')
            deadline=time.monotonic()+18
            while True:
                pair=logs()
                if pair[1].count(('terminal','outcome'))>=n:return pair
                if not select.select([fd],[],[],max(0,deadline-time.monotonic()))[0]:return pair
                os.read(fd,65536)
                if time.monotonic()>=deadline:return logs()
        finally:os.close(fd)

    d=None
    try:
        d=Display(r)
        more=len(sys.argv)>2 and sys.argv[2]=='--continue-window'
        if more:
            original=result_file('prior.json')
            previous=Path(json.loads(original.read_text())['directory'])
            baseline=json.loads((previous/'ui.json').read_text())
            proofs=[i for i in baseline if i['name'] in ['New Desktop chat','Question card','Desktop tool list','Question answer','Grouped Send Now']]
            expect({i['name'] for i in proofs if i['state']=='pass'}>={'New Desktop chat','Question answer'},'unverified UI owner')
            expect(inspect(r),'no prior isolated active owner')
            expect(not any((r/'work').iterdir()),'not empty')
            markers={path for path in transcripts() if any(x.get('type')=='PLANNER_RESPONSE' and text_of(x).strip()=='PEAR' for x in read_lines(path))}
            expect(len(markers)==1,'ambiguous prior transcript')
            before=transcripts()-markers
            base=ledgers()-{max(ledgers(),key=lambda f:f.stat().st_mtime)}
            start=len(read_lines(r/'desktop.jsonl'))
            native,events=logs()
            expect(events.count(('terminal','outcome'))==events.count(('ownerRead','observation'))>=2,'owner not idle')
            for proof in proofs:
                if proof.get('image'):proof['image']=str(previous/proof['image'])
                proof['reused']=str(previous)
                items.append(proof)
        else:
            expect(not inspect(r),'other armed foreground session')
            window=(463,334,1172,596)
            if not d.see('ui-ready','up next',window,3):
                note('new session','blocked','Private profile must be at an empty new Code composer',image='ui-ready.png')
                return
            heading=d.snapshot('ui-ready',window).lower()
            expect('manual' in heading and 'neon' in heading and 'work' in heading,'unexpected workspace or mode')
            expect(not any((r/'work').iterdir()),'requires disposable empty workspace')
            before=transcripts();base=ledgers()
            start=len(read_lines(r/'desktop.jsonl'))
            marker='PEAR'
            d.click(580,446)
            d.enter('No tools. Reply only '+marker+'.')
            visible=d.see('ui-chat',r'(^|\n)\s*'+marker+r'\.?\s*(\n|$)')
            native,events=finished(1)
            answers=[text_of(x).strip() for x in native if x['type']=='PLANNER_RESPONSE' and x.get('status')=='DONE']
            users=[v for v in inbox() if v.get('type')=='user']
            ident=inspect(r)
            evidence=ident and len(users)==1 and users[0]['matchesHost'] and answers==[marker] and events.count(('terminal','outcome'))==1
            note('New Desktop chat','pass' if visible and evidence else 'fail','Actual window, launcher, native transcript and return',image='ui-chat.png',
                 facts=dict(ancestry=ident,visible=visible,exact=answers==[marker],inputs=len(users),terminals=events.count(('terminal','outcome')),manifests=events.count(('toolsListed','observation'))))
            if not (visible and evidence):return
            note('Desktop tool list','pass' if ('toolsListed','observation') in events else 'blocked',
                 'Observed initial Desktop registration and native SDK catalog query. Tool invocation is measured separately.')
            d.click(535,765)
            d.enter('Use ask_question once with Red and Blue. Ask Color? No other tools. Reply with just the selected word.')
            ready=d.see('ui-question',r'(?:Needs your input|Red[^\n]*\n[^\n]*Blue)')
            native,events=logs()
            card=ready and ('ask','observation') in events
            note('Question card','pass' if card else 'fail','AskUserQuestion with both choices',image='ui-question.png')
            if not card:return
            # Click only an OCR-verified color answer inside a real question card.
            target=d.find(r'(?:.\s*)?Blue',(445,415,815,737))
            if not target:
                note('Question answer','blocked','Blue button not verified at this layout',image='ui-question.png')
                return
            d.click(*target)
            shown=d.see('ui-answer',r'(^|\n)\s*Blue\.?\s*(\n|$)',(401,222,843,728))
            native,events=finished(2)
            shown=shown or bool(re.search(r'(^|\n)\s*Blue\.?\s*(\n|$)',d.snapshot('ui-answer')))
            matched=shown and events.count(('decision','answered'))==1 and events.count(('terminal','outcome'))==2 and any(x['type']=='PLANNER_RESPONSE' and text_of(x).strip()=='Blue' for x in native)
            note('Question answer','pass' if matched else 'fail','Native decision and matching visible answer',image='ui-answer.png')
            if not matched:return
        # Press the visible arrow on a new prompt, then use the ordinary queue
        # shortcut. No hook readiness or private timing enters the action.
        plans=[('Ordinary Send Now',False)] if more else [('Grouped Send Now',True),('Ordinary Send Now',False)]
        for label,question in plans:
            prefix='ui-group' if question else 'ui-busy'
            addr=len(inbox())
            previous=len(native)
            d.click(535,765)
            if question:
                d.enter('Use ask_question once. Ask Shade? with Red and Blue. If new messages arrive, include them. No other tools.')
                if not d.see(prefix+'-card',r'(?:Needs your input|Red[^\n]*\n[^\n]*Blue)'):
                    note(label,'blocked','The visible question prerequisite did not appear',image=prefix+'-card.png')
                    break
            else:
                d.enter('List several tree names. If additional words arrive, include those instead. No tools.')
                if not d.see('ui-working',r'Ctrl.{0,3}Enter to queue|Thinking|Working|[0-9]s',budget=4):
                    note(label,'blocked','No visible activity after launch',image='ui-working.png')
                    break
            d.click(535,765)
            for term in ('MAPLE','WILLOW'):
                d.key('type','--delay','4','--','Include '+term+'.')
                d.key('key','ctrl+Return' if question else 'Return')
            visible=d.see(prefix+'-pending',r'Send\s*2\s*now',budget=5)
            button=d.find(r'Send\s*2\s*now',(733,295,923,729)) if visible else None
            if button:
                d.click(*button)
                # The installed manager can retain the question while handing off.
                # Resolve only the individually visible color card. This action
                # cannot be inferred from an in-flight hook.
                if question and 'Shade' in d.snapshot(prefix+'-after'):
                    blue=d.find(r'(?:.\s*)?Blue',(421,370,824,735))
                    if blue:d.click(*blue)
            d.see(prefix+'-result',r'couldn.t process|Something went wrong|MAPLE.*WILLOW|WILLOW.*MAPLE',budget=16)
            native,ev=finished(events.count(('terminal','outcome'))+1)
            d.snapshot(prefix+'-final')
            writes=[v for v in inbox()[addr:] if v.get('type')=='user']
            order=[v.get('priority') for v in writes]
            active=[text_of(v) for v in native[previous:] if v['type']=='USER_INPUT']
            tokens=[word for v in active for word in ('MAPLE','WILLOW') if 'Include '+word+'.' in v]
            interrupts=sum(v.get('req')=='interrupt' for v in inbox()[addr:])
            count=len([v for v in inbox()[addr:] if v.get('req')=='set_message_waiting'])
            valid=bool(button) and order[-2:]==['next','now'] and ev.count(('terminal','outcome'))==events.count(('terminal','outcome'))+1 and tokens==['MAPLE','WILLOW'] and len(active)==3 and not interrupts and ev.count(('pickup','observation'))==events.count(('pickup','observation'))+2
            note(label,'pass' if valid else 'fail','Desktop group action, actual priority sequence and native user steps',
                 image=prefix+'-result.png',facts=dict(button=bool(button),waiting=count,priorities=order,markers=tokens,interrupts=interrupts))
            if not valid:
                if ev.count(('terminal','outcome'))<=events.count(('terminal','outcome')):break
            events=ev
        # Only the root Stop on a known synthetic foreground question. Never
        # substitute this control for Stop on an individual task row.
        native,ev=logs()
        balance=ev.count(('ownerRead','observation'))-ev.count(('terminal','outcome'))
        if balance==0 and events.count(('ask','observation'))<=events.count(('decision','answered')):
            addr=len(inbox())
            d.click(535,765)
            d.enter('Use ask_question once with Red and Blue. Ask Hue? No other tools.')
            if d.see('ui-stop-card',r'(?:Needs your input|Red[^\n]*\n[^\n]*Blue)'):
                _,q=logs()
                frame=ImageGrab.grab(bbox=(903,760,909,766),xdisplay=d.display).convert('RGB')
                if q.count(('ask','observation'))==ev.count(('ask','observation'))+1 and max(frame.getextrema()[i][1] for i in range(3))<96:
                    d.click(906,763)
                    native,after=finished(ev.count(('terminal','outcome'))+1)
                    d.snapshot('ui-stop')
                    with sqlite3.connect(next(iter(ledgers()-base)).resolve().as_uri()+'?mode=ro',uri=True) as con:
                        termination=con.execute("select data from exchange where operation='stopHook' order by seq desc limit 1").fetchone()
                    aborts=sum(v.get('req')=='interrupt' for v in inbox()[addr:])
                    confirmed=bool(termination and json.loads(termination[0]).get('termination')=='custom_hook' and aborts==1 and after.count(('terminal','outcome'))==ev.count(('terminal','outcome'))+1)
                    note('Root Stop','pass' if confirmed else 'fail','Foreground question only, separate from task-row Stop',image='ui-stop.png',facts=dict(interrupts=aborts,cooperative=confirmed))
    except Exception as exc:
        import traceback
        result_file('ui.diagnostic').write_text(traceback.format_exc())
        note('Profile or display guard','blocked' if not d else 'fail',type(exc).__name__+' in private display driver')
    finally:
        if d:d.close()
        manual=['Desktop tool list','New Desktop chat','Question card','Question answer','Root Stop','Grouped Send Now','Ordinary Send Now','Stop and sibling','Live child transcript','Completed child reopen','Task attachment','Parent wake','Idle peer burst','Picker with workers','Desktop connector call','Conversation resume']
        for name in manual:
            reasons={
                'Stop and sibling':'Needs two test-owned UI task cards with a known active target. Pipe-level Stop has its own evidence.',
                'Live child transcript':'No selected native child task pane was verified in this graphical fixture.',
                'Completed child reopen':'Needs a completed child pane and persisted transcript source. No writes to personal project caches.',
                'Task attachment':'Cannot safely place a second concurrent UI session on this single-owner launcher.',
                'Parent wake':'Needs the real attached child and an eligible idle graphical parent.',
                'Idle peer burst':'No second UI sender attached to the isolated receiver. Live pipe test uses installed sender functions.',
                'Picker with workers':'The graphical fixture uses print from launch. The separate native picker port has its own continuity test.',
                'Desktop connector call':'No remote connector account is authorized for the fixture. SDK tool RPC is covered separately.',
                'Conversation resume':'A fresh manager session UUID is not the native conversation ID. The private launcher has no trusted recovery map.',
            }
            if not any(x['name']==name for x in items):note(name,'blocked',reasons.get(name,'Required foreground UI state was not verified. See preceding captures.'))
if __name__=='__main__':drive(Path(sys.argv[1]))
