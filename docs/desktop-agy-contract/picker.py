"""Interactive picker comparison in a fresh mount namespace. No account or config mutations outside the test."""
import os,sys,shutil,subprocess,json,shlex,tempfile
from pathlib import Path
from matrix import binary,check,vet
from wire_capture import private_folder
from active_model import prepare

def session(folder,*cmd,**kw):
    return subprocess.run(['tmux','-S',str(folder/'term'),'-f','/dev/null',*cmd],cwd=folder/'work',check=True,env={k:v for k,v in os.environ.items() if k in ('HOME','PATH','LANG','DBUS_SESSION_BUS_ADDRESS','USER')},**kw)
def start():
    os.umask(0o077);vet()
    base=private_folder()
    print(base,flush=True)
    for name in ('work','agy','runtime','data','config','cache'):(base/name).mkdir()
    work=Path(tempfile.mkdtemp(prefix='.seatd-picker-',dir=Path.home()/'Documents/dev')) if len(sys.argv)<3 else Path(sys.argv[2]).resolve()
    check(work.parent==Path.home()/'Documents/dev' and work.name.startswith('.seatd-picker-') and work.stat().st_uid==os.getuid(),'unexpected workspace')
    (base/'workspace').symlink_to(work)
    prepare(work)
    home=Path.home()
    cmd=['bwrap','--ro-bind','/','/','--dev','/dev','--proc','/proc','--unshare-pid','--die-with-parent','--tmpfs','/tmp','--bind',str(base),str(base),
         '--bind',str(base/'agy'),str(home/'.gemini/antigravity-cli'),'--bind',str(work),str(work),'--chdir',str(work)]
    if '--existing-settings' in sys.argv[1:]:
        settings=home/'.gemini/antigravity-cli/settings.json'
        check(settings.is_file() and not settings.is_symlink(),'missing local settings')
        for file in [settings.parent/'cache/onboarding.json']:
            check(file.is_file() and not file.is_symlink(),'missing profile metadata')
            cmd+=['--ro-bind',str(file),str(file)]
    for key,path in [('XDG_CONFIG_HOME','config'),('XDG_CACHE_HOME','cache'),('XDG_DATA_HOME','data'),('XDG_RUNTIME_DIR','runtime')]:
        cmd+=['--setenv',key,str(base/path)]
    cmd+=[str(binary),'--no-server','--model','gemini-4-neon-low']
    session(base,'new-session','-d','-s','review','-x','112','-y','35','-c',str(base/'work'),shlex.join(cmd)+'; tmux -S '+shlex.quote(str(base/'term'))+' wait-for close')
    session(base,'wait-for','done')
def evidence(base,stage):
    from active_model import facts
    from live_probe import text_of
    from collections import Counter
    work=(base/'workspace').resolve()
    logs=list((base/'agy/brain').glob('*/.system_generated/logs/transcript_full.jsonl'))
    check(len(logs)<=1,'extra conversation')
    rows=[json.loads(s) for log in logs for s in log.read_text().splitlines()]
    planner=[r for r in rows if r['type']=='PLANNER_RESPONSE']
    settings=json.loads((base/'agy/settings.json').read_bytes())
    observed=facts(work)
    for item,name in zip(observed,[n for n in ['pulse','sibling'] if (work/(n+'.identity')).exists()],strict=True):
        pid,born=map(int,(work/(name+'.identity')).read_text().split())
        for proc in Path('/proc').glob('[0-9]*'):
            try:
                if (proc/'cwd').readlink()!=work:continue
                if int((proc/'stat').read_text().split()[21])!=born:continue
                nsp=next(line.split()[-1] for line in (proc/'status').read_text().splitlines() if line.startswith('NSpid:'))
                if int(nsp)==pid:
                    item['alive']=True;break
            except (OSError,StopIteration,ValueError):continue
    record=dict(stage=stage,transcripts=len(logs),inputs=sum(r['type']=='USER_INPUT' for r in rows),models=[r.get('model') for r in planner],
        switch_is_prompt=any(text_of(r).strip()=='/model' for r in rows if r['type']=='USER_INPUT'),
        processes=observed,tools=[(r.get('step_index'),r.get('status')) for r in rows if r.get('type')=='GENERIC'],
        test_folder_only=settings.get('trustedWorkspaces')==[str(work)],saved_in_disposable=settings.get('model') in ['Gemini Carbon (Low)','gemini-4-carbon','gemini-4-carbon-low'],
        matched_answer=bool(planner and text_of(planner[-1]).strip()=='CARBONOK'))
    print(record,flush=True)
    with (base/'comparison.jsonl').open('a') as out:print(json.dumps(record),file=out)
if __name__=='__main__':
    if sys.argv[1:2]==['--evidence']:evidence(Path(sys.argv[2]),sys.argv[3])
    else:start()
