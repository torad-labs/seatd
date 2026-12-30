"""One explicitly requested, synthetic owner only. Redact before storage. Never use on existing sessions."""
import os, re, sys, time, json, hashlib, html, tempfile, shutil, subprocess, fcntl
from pathlib import Path

# Preserve whitespace and punctuation. Keep only categorical literals and this caller's synthetic values.
labels=set('''init system user text result step_update message assistant control_request control_cancel_request
control_response initialize end_session interrupt can_use_tool AskUserQuestion ask_question hook_callback
PreToolUse PreInvocation Stop terminate deny allow decision expired stopped terminal_custom_hook interrupted
EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK EXECUTOR_TERMINATION_REASON_USER_CANCELED
SUCCESS ERROR DONE ACTIVE success error failed stop completed complete end_turn cancelled default
tool agent_response subagent question Color? Blue Red blue red idle running session_state_changed
command_lifecycle started hook_started hook_response hook_progress status started completed
open ready close submit ack progress toolProgress ask withdrawn terminationSent stopHook custom_hook
decision answer terminal unavailable hook to-translator to-adapter outcome attempt observation local
flushed partial unwritten requested transferring written answered parent root eof true false'''.split())
operations=set("""open close boundary version hooks settings usage context status submit steer decision cancel
defer waiting queueUpdate promoteByInterrupt withdraw hostReply unknown stopTask taskOutput interrupt unmapped
invalid ready ack progress terminal ask review toolProgress childProgress hostRequest withdrawn opportunity
stopHook unavailable pickup transferred terminationSent lost taskStarted taskEnded childMessage ownerRead toolsListed toolRpc transport replaceTools selectModel""".split())
labels.update(operations)
labels.update("seatd host_route transport_gap launch_scope scope translation_gap malformed expired_address missing_evidence busy_route unknown_outcome failed_io io_error originating_endpoint execution_endpoint".split())
labels.update("set_task_model SIBLINGORBIT SECONDSTAR".split())
labels.update("command agent set_model gemini-4-neon-low gemini-4-carbon-low gemini-4-carbon gemini-4-neon user_input stream_event tool_use message_start message_stop content_block_delta content_block_start content_block_stop text_delta".split())
labels.update("unsupported isolated unknown unverified host_only internal_only separate_interface no_transport scope_mismatch launch_only invalid uncertain busy failure".split())
labels.update("""invoke_subagent run_command read_file view_file task_started task_progress task_notification local_agent
local_bash task_output stop_task get_task_output by_person background_tasks_changed subagent agent_response
MOONSTONE CHILDORBIT PARENTORBIT PARENTOK DENIED tool_result tool_call tool_response tool_progress
RUNNING FINISHED COMPLETED FAILED CANCELLED CANCELED running stopped completed failed error natural
NO_TOOL_CALL no_tool_call seatd-hook child command_status wait_for_subagent""".split())
labels.update(['','Use ask_question once with exactly Red and Blue as choices. Ask "Color?". ',
               'Do not call other tools. Reply with just the chosen word.'])
labels.add('Use ask_question once with exactly Red and Blue as choices. Ask "Color?". Do not call other tools. Reply with just the chosen word.')
literal=re.compile(r'"(?:[^"\\]|\\.)*"')
identifier=re.compile(r'[A-Fa-f0-9]{8}-(?:[A-Fa-f0-9]{4}-){3}[A-Fa-f0-9]{12}')
field=re.compile(r'[A-Za-z_][A-Za-z_0-9]{0,39}')
sensitive=re.compile('password|credential|secret|bearer|authorization|api.?key|cookie|access.?token|signature',re.I)
def alias(s):return 'ref-'+hashlib.sha256(s.encode()).hexdigest()[:12]
def mask(raw):
    count=0
    try:
        txt=raw.decode()
        obj=json.loads(txt)
        if not isinstance(obj,dict):raise ValueError()
    except (ValueError,RecursionError):
        return '[malformed or non-object record withheld]\n','malformed',1
    def replace(m):
        nonlocal count
        s=json.loads(m[0])
        key=txt[m.end():].lstrip().startswith(':')
        if key and field.fullmatch(s) and not sensitive.search(s):return m[0]
        if not key and (s in labels or re.fullmatch(r'(?i)(?:EXECUTOR_TERMINATION_REASON_)?(?:TERMINAL_CUSTOM_HOOK|USER_CANCELED|NO_TOOL_CALL)',s)):return m[0]
        count+=1
        if identifier.fullmatch(s.split('/task-')[0]) or re.fullmatch('[0-9a-f]{64}',s):return json.dumps(alias(s))
        return json.dumps('[field]' if key else '[redacted]')
    safe=literal.sub(replace,txt)
    # Do not keep long numerical identifiers. Diagnostic timing is stored separately.
    safe=re.sub(r'(?<![\w.-])\d{10,}(?![\w.-])','0',safe)
    return safe,'redacted' if count or txt!=safe else 'exact',count
def emit(folder,channel,data,stamp=None):
    safe,mode,n=mask(data)
    event=dict(ns=stamp or time.monotonic_ns(),channel=channel,size=len(data),mode=mode,hidden=n,record=safe)
    with (folder/'trace.jsonl').open('a') as out:
        fcntl.flock(out,fcntl.LOCK_EX)
        out.write(json.dumps(event)+'\n');out.flush()
def plugin(source,folder):
    # This copy has no service entry, network listener, launch shim replacement or persistent logging.
    # Bun's stdin/stdout streams are unchanged. A temporary pass-through also sees the shell's hook reply.
    from matrix import repo
    shutil.copytree(repo/'apps/pipe/src',source)
    shutil.copyfile(repo/'apps/pipe/package.json',source.parent/'package.json')
    (source.parent/'node_modules').symlink_to(repo/'apps/pipe/node_modules')
    (source.parent.parent/'node_modules').symlink_to(repo/'node_modules')
    def patch(path,changes):
        p=source/path
        s=p.read_text()
        for a,b in changes:
            if s.count(a)!=1:raise ValueError('capture point drift: '+path)
            s=s.replace(a,b)
        p.write_text(s)
    this=str(Path(__file__).resolve())
    cmd=json.dumps([sys.executable,'-B',this,'record',str(folder)])
    extra="""
function tap(name:string, data:string | Uint8Array): void {
  const result=Bun.spawnSync({cmd:[...CMD,name], stdin:typeof data==="string"?new TextEncoder().encode(data):data,stdout:"ignore",stderr:"ignore"});
  if(result.exitCode!==0)throw new Error("trace failed");
}
function tapped(input:ReadableStream<Uint8Array>) {
  let pending=Buffer.alloc(0);
  return input.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk,ctl) {
      pending=Buffer.concat([pending,chunk]);
      let pos;
      while((pos=pending.indexOf(10))!==-1) {
        tap("AGY stdout",pending.subarray(0,pos+1));pending=pending.subarray(pos+1);
      }
      ctl.enqueue(chunk);
    },
    flush(){if(pending.length)tap("AGY stdout partial",pending);}
  }));
}
""".replace('CMD',cmd)
    patch('drivers/agy/agy-process.adapter.ts',[
      ('=>writer.write(text),','=>{tap("AGY stdin attempt", text); return writer.write(text);},'),
      ('readLines(proc.stdout,','readLines(tapped(proc.stdout),'),
      ('function startAgyProcess(',extra+'\nfunction startAgyProcess(')])
    patch('adapters/sqlite/exchange.sqlite.ts',[
      ('function exchangeJournal(',extra+'\nfunction exchangeJournal('),
      ('JSON.stringify(summary(exchange, alias)),\n        );','JSON.stringify(summary(exchange, alias)),\n        ); tap("Binding",JSON.stringify({direction:options.direction,phase:options.phase,correlation:alias(exchange.id),exchange}));')])
    script=json.dumps([sys.executable,'-B',this,'hook',str(folder)])
    patch('acp/acp-launch-witness.adapter.ts',[
      ('hooksJson: JSON.stringify(hooksFileOf(hookArgv.map(shellWord).join(" "))),','''hooksJson: JSON.stringify(hooksFileOf(hookArgv.map(shellWord).join(" ")),(key,value)=>key==="command" && typeof value==="string" ? [...SCRIPT,value].map(shellWord).join(" ") : value),'''.replace('SCRIPT',script))])
    return source/'main.ts'
def view(folder,journal):
    records=[json.loads(x) for x in (folder/'trace.jsonl').read_text().splitlines()]
    flat=[{**r,'correlation':alias(r['correlation']),'data':mask(r['data'].encode())[0]} for r in journal]
    (folder/'journal.json').write_text(json.dumps(flat,indent=2))
    j=iter(journal); linked=0
    rows=[]
    for i,event in enumerate(records,1):
        name=event['channel'];text=event['record'];tag=''
        if name=='Binding':
            x=json.loads(text);db=next(j,None)
            if db is None or x['correlation']!=alias(db['correlation']) or x['direction']!=db['direction'] or x['phase']!=db['phase'] or x['exchange']['kind']!=db['operation']:
                tag=' · after SQLite insert (readback unavailable)'
            else:
                tag=' · SQLite #'+str(db['seq'])+' · '+db['operation']+' / '+db['phase']
                event['seq']=db['seq'];linked+=1
        f='%03d.txt'%i
        (folder/f).write_bytes(text.encode())
        ms=(event['ns']-records[0]['ns'])/1e6
        rows.append(f'<section><h3>#{i} · {ms:.2f} ms · {html.escape(name+tag)}</h3><a href="{f}">{event["mode"]} · original {event["size"]} B</a><pre>{html.escape(text)}</pre></section>')

    (folder/'timeline.json').write_text(json.dumps(records,indent=2))

    (folder/'index.html').write_text("""<!doctype html><meta charset="utf-8"><title>Isolated native wire trace</title>
<style>body{font:16px system-ui;margin:auto;padding:2rem;max-width:980px;color:#21314a}section{border-top:1px solid #bccaca}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eef5f6;padding:1rem}input{padding:.7rem;width:100%;position:sticky;top:0}a{color:#126271}</style>
<h1>Isolated native wire trace</h1><p>Isolated synthetic trial. Observation order at each tap. Desktop writes and AGY stdin are attempts. Hook reply is the real hook shell output. Binding rows are decoded values observed after SQLite insert. Only numbered SQLite links have separate readback. Their bytes are diagnostic JSON. Capture adds latency. No stderr, environment or raw transcript.</p>
<p>Exact records preserve original bytes. Redacted records preserve safe tokens, separators and line endings. IDs have local aliases. Unrecognized strings and sensitive keys are hidden. Malformed records retain position and size only. <a href="timeline.json">Timeline</a> · <a href="journal.json">SQLite projection</a></p>
<input placeholder="Filter by AGY stdout, Stop, SUCCESS, terminal, ref-…" oninput="for(const s of document.querySelectorAll('section')) s.hidden=!s.textContent.toLowerCase().includes(this.value.toLowerCase())">
"""+''.join(rows))
    print(folder/'index.html',len(records),'records,',linked,'journal rows')
    if linked!=len(journal) or linked!=sum(x['channel']=='Binding' for x in records):raise ValueError('incomplete journal comparison')
def private_folder():
    root=Path('/var/tmp')/('seatd-wire-review-'+str(os.getuid()))
    root.mkdir(exist_ok=True,mode=0o700)
    if root.is_symlink() or root.stat().st_uid!=os.getuid() or root.stat().st_mode&0o077 or any((p/'.git').exists() for p in (root,*root.parents)):
        raise ValueError('need private non-repository destination')
    return Path(tempfile.mkdtemp(prefix='stop-',dir=root))
def selfcheck():
    with tempfile.TemporaryDirectory() as d:
        folder=Path(d);rows=[]
        for reason in ['TERMINAL_CUSTOM_HOOK','terminal_custom_hook','EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK','USER_CANCELED','NO_TOOL_CALL']:
            raw=json.dumps(dict(terminationReason=reason,secret='must-hide',cwd='not-the-workspace',message='hidden-message')).encode()
            text=mask(raw)[0]
            if json.loads(text)['terminationReason']!=reason or any(k in text for k in ('must-hide','not-the-workspace','hidden-message')):raise ValueError('redaction drift')
        for i,name in enumerate(sorted(operations),1):
            key=hashlib.sha256(name.encode()).hexdigest()
            emit(folder,'Binding',json.dumps(dict(correlation=key,phase='observation',direction='to-translator',exchange=dict(kind=name))).encode())
            rows.append(dict(seq=i,correlation=key,phase='observation',direction='to-translator',operation=name,data='{}'))
        emit(folder,'AGY stdout',b'not JSON')
        view(folder,rows)
        rows[-1]['operation']='wrong'
        try:view(folder,rows)
        except ValueError as err:
            if str(err)!='incomplete journal comparison':raise
        else:raise ValueError('mismatched journal accepted')
        print('All operation names, 5 reason forms, malformed record, hidden literals and mismatched readback checked')
def run(isLive):
    import matrix
    from matrix import Session,vet,turn,prompt1,fresh
    os.umask(0o077)
    report=vet()
    # Never overwrite the measured public report with this private trace.
    report.save=lambda stage:None
    with tempfile.TemporaryDirectory(prefix='sdwire.') as tmp:
        root=Path(tmp);(root/'work').mkdir()
        folder=private_folder() if isLive else root
        src=plugin(root/'pipe/src',folder)
        class Capture(Session):
            def send(self,line):
                emit(folder,'Desktop write',(line+'\n').encode())
                super().send(line)
            def received(self,raw):emit(folder,'Desktop receive',raw)
        assert mask(b'{bad')[1]=='malformed' and 'fixture-secret' not in mask(b'{"credential":"fixture-secret"}')[0]
        if not isLive:
            selfcheck();print('Capture points and redaction checked. No provider launched.');return
        c=Capture(report,root,fresh(),'question')
        c.args[1]=str(src)
        print('Private directory',folder,flush=True)
        try:
            with c:
                c.start()
                turn(c,'Synthetic stop trace',prompt1,'stop')
                c.close()
        finally:
            view(folder,c.ledger() if list(c.run.glob('seatd-exchange-*/exchange.sqlite')) else [])
        print(report.notes[-1]['status'])
if __name__=='__main__':
    if len(sys.argv)==4 and sys.argv[1]=='record':emit(Path(sys.argv[2]),sys.argv[3],sys.stdin.buffer.read())
    elif len(sys.argv)==4 and sys.argv[1]=='hook':
        folder=Path(sys.argv[2]);data=sys.stdin.buffer.read()
        emit(folder,'AGY hook request',data)
        p=subprocess.run(['/bin/sh','-c',sys.argv[3]],input=data,stdout=subprocess.PIPE)
        emit(folder,'AGY hook response',p.stdout)
        sys.stdout.buffer.write(p.stdout);sys.exit(p.returncode)
    elif sys.argv[1:] in ([],['--stop']):run(len(sys.argv)==2)
    else:raise SystemExit('Use --stop for one real synthetic trial.')
