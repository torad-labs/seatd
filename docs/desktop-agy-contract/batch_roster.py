"""Non-inference metadata gate. Never print or persist identities, prompts or auth output."""
from pathlib import Path
import os,sys,re,subprocess,tempfile,json
from matrix import binary
from run_output import result_file

def info(root,external=False):
    # A mounted onboarding marker is visible in place. No secrets copied.
    profile=Path.home()/'.gemini/antigravity-cli'
    marker=profile/'cache/onboarding.json'
    assert marker.is_file() and not marker.is_symlink()
    env={k:os.environ[k] for k in ('HOME','USER','LANG','SHELL','DBUS_SESSION_BUS_ADDRESS','PATH') if k in os.environ}
    env['XDG_RUNTIME_DIR']='/tmp'
    with tempfile.TemporaryDirectory(dir=root,prefix='meta-') as d:
        folder=Path(d)
        (folder/'agy').mkdir(mode=0o700);(folder/'scratch').mkdir(mode=0o700)
        cmd=['/usr/bin/bwrap','--ro-bind','/','/','--dev','/dev','--proc','/proc','--unshare-pid','--die-with-parent','--bind',str(folder/'scratch'),'/tmp','--chdir','/tmp']
        if not external:
            cmd+=['--bind',str(folder/'agy'),str(profile),'--ro-bind',str(marker),str(marker)]
        else:
            (folder/'log').mkdir(mode=0o700)
            cmd+=['--bind',str(folder/'log'),str(profile/'log')]
        def read(command):
            r=subprocess.run([*cmd,str(binary),command],env=env,capture_output=True,stdin=subprocess.DEVNULL)
            body=r.stdout.decode(errors='replace')
            return r.returncode,re.sub(r'\x1b\[[\d;]*[a-zA-Z]','',body)
        status,models=read('models')
        choices=[s.split('\t',1)[0] for s in models.splitlines() if '\t' in s and 'helium' in s.lower() and re.fullmatch('[a-zA-Z0-9._-]+',s.split('\t')[0])]
        code,usage=read('usage')
        tokens=r'(?i)\b(?:[0-9]+h(?:[0-9]+m)?(?:[0-9]+s)?|[0-9]+m[0-9]+s|Helium|Gemini|remaining|refresh|weekly|monthly|reset|resets|limit|exhausted|unavailable|used|available|quota|premium|standard|plan|base|pool|credits|daily|hours)\b|[0-9]{1,3}(?:\.[0-9]+)?%'
        matches=[re.findall(tokens,line) for line in usage.splitlines()]
        return dict(roster_exit=status,usage_exit=code,helium=choices,usage=[m for m in matches if m][:25]),models,usage

def run(root):
    baseline,a,x=info(root,True)
    private,b,y=info(root)
    def who(s):return set(re.findall(r'[\w.+-]+@[\w.-]+\.\w+',s))
    def same(s):return re.sub(r'\b(?:\d+[hms])+','',s).strip()
    out=dict(current=baseline,isolated=private,same_choices=bool(a and a==b),same_usage=bool(x.strip() and same(x)==same(y)),
             same_identity=who(x)==who(y) if who(x) and who(y) else None)
    result_file('roster.json').write_text(json.dumps(out,indent=1))
    print(json.dumps(out),flush=True)
    return out
