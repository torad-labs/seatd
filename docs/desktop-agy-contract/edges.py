"""Regress distinct visible triggers. Use a new owner once, never replay a previous input."""
from run_output import result_file
import hashlib,sys,tempfile,os,json
from pathlib import Path
from matrix import Session,check,vet,turn,prompt1,fresh,here,binary,repo,shutil
from recheck import Batch
def snapshot():
    def digest(p):
        with p.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
    files=[*sorted((repo/'apps/pipe/src').rglob('*.ts')),repo/'bun.lock',*sorted(here.glob('*.py')),*sorted(here.glob('*.ts'))]
    return {'project':{str(p.relative_to(repo)):digest(p) for p in files},'bun':digest(Path(shutil.which('bun'))),'agy':digest(binary)}
class Edge(Batch):
    def save(self,label):
        safe=dict(stage=label,notes=self.notes,checks={k:v['checks'] for k,v in self.rows.items() if v['checks']},manifest={**self.start,"project":[{"path":path,"sha256":value} for path,value in self.start["project"].items()]})
        result_file('edges.json').write_text(json.dumps(safe,indent=2)+'\n')
        print(label,flush=True)
def run():
    os.umask(0o077)
    old=vet()
    r=Edge(old.src,json.loads((here/'operations.json').read_bytes()))
    r.start=snapshot()
    with tempfile.TemporaryDirectory(prefix='edge.') as temp:
        root=Path(temp)
        (root/'work').mkdir()
        with Session(r,root,fresh(),'visible') as c:
            c.start()
            for label,items,gate,mode,click in [('No question',['Use no tools. Answer only READY.'],False,'plain',False),('Open question',prompt1,True,'question',False),('Question stop',prompt1,True,'stop',None)]:
                if not turn(c,label,items,mode,click,at_question=gate):break
            c.close()
            c.reconcile()
        check(r.start==snapshot(),'source drift during test')
        r.save('Completed')
if __name__=='__main__':
    if sys.argv[1:]==['--live']:run()
    else:vet()
