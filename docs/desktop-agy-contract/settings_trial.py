"""Check whether an explicit settings path is consumed again. Never edit the user's settings."""
from matrix import Session,vet,check,fresh,binary
from model_trials import observe
from wire_capture import private_folder
from pathlib import Path
import tempfile,json,os,sys,shlex
def live():
    os.umask(0o077)
    report=vet()
    with tempfile.TemporaryDirectory(prefix='sdsetting.') as tmp:
        root=Path(tmp);(root/'work').mkdir()
        path=root/'settings.json'
        path.write_text(json.dumps({'model':'Gemini Neon (Low)'}))
        wrapper=root/'start'
        wrapper.write_text('#!/bin/sh\nexec '+shlex.join([str(binary),'--settings',str(path)])+' "$@"\n')
        wrapper.chmod(0o700)
        c=Session(report,root,fresh(),'settings')
        c.args=[('--agy-bin='+str(wrapper)) if x.startswith('--agy-bin=') else x for x in c.args]
        folder=private_folder();print(folder,flush=True)
        with c:
            c.start()
            launch=next(v.get('model') for v in c.events if v.get('subtype')=='init')
            print('launch',launch,flush=True)
            if launch and 'neon' not in launch:
                c.close();return
            first=observe(c,'No tools. Reply only FIRST.','FIRST')
            path.write_text(json.dumps({'model':'Gemini Carbon (Low)'}))
            second=observe(c,'No tools. Reply only SECOND.','SECOND')
            result=dict(launch=launch,first=first,second=second,one_init=sum(v.get('subtype')=='init' for v in c.events)==1)
            print(result,flush=True)
            (folder/'settings.json').write_text(json.dumps(result,indent=2))
            c.close()
if __name__=='__main__':
    check(sys.argv[1:]==['--live'],'explicit opt in required')
    live()
