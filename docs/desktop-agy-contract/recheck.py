"""Regressions against a fresh native owner. Baselines stay immutable. No live launch by default."""
from run_output import result_file
import json, os, sys, tempfile
from pathlib import Path
from matrix import Session, check, vet, turn, prompt1, fresh, steps, here
from matrix_report import Report
class Batch(Report):
    def save(self, stage):
        safe = dict(stage=stage, notes=self.notes, checks={k:v['checks'] for k,v in self.rows.items() if v['checks']})
        result_file('recheck.json').write_text(json.dumps(safe,indent=2)+'\n')
        print(stage,len(safe['checks']),flush=True)
def regress():
    os.umask(0o077)
    old=vet()
    report=Batch(old.src, json.loads((here/'operations.json').read_bytes()))
    with tempfile.TemporaryDirectory(prefix='seatd-batch.') as parent:
        root=Path(parent)
        work=root/'work'
        work.mkdir()
        (work/'sample.txt').write_text('PEBBLE\n')
        with Session(report,root,fresh(),'combined') as c:
            c.start()
            for label,mode in [('Two messages',False),('Equal independent IDs',True),('Five held messages','five')]:
                if not turn(c,label,prompt1,'question',mode):break
            c.sweep()
            c.close()
            c.reconcile()
            report.save('First owner closed')
            owner=c.owner
            before=steps(owner)
        with Session(report,root,fresh(),'reopened',owner) as c:
            c.start(True)
            check([s['step_index'] for s in before if s['type']=='USER_INPUT']==[s['step_index'] for s in steps(owner) if s['type']=='USER_INPUT'],'unexpected replay')
            report.notes.append(dict(case='Resume',status='same owner ID, no replay on initialization'))
            if turn(c,'Read isolated file then cancel question',[f'Use view_file on {work}/sample.txt once. Then ask_question with Red and Blue. If cancelled, return only the word from the file. No other tools.'],'read'):
                turn(c,'Question stop',prompt1,'stop')
            c.close()
            c.reconcile()
    report.save('Completed')
if __name__=='__main__':
    if sys.argv[1:]==['--live']:regress()
    elif not sys.argv[1:]:vet()
    else:raise SystemExit('No argument for offline verification, --live to exercise isolated owners')
