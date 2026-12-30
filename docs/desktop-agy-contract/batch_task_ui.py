"""Proof from isolated window, native task address, process birth and pulse files."""
import os,time,re
from pathlib import Path
from PIL import ImageGrab
from batch_verify import expect
from run_output import result_file

LABELS=('elm','fern')
def actors(root,child=None):
    found={}
    for p in Path('/proc').glob('[0-9]*'):
        try:
            if (p/'cwd').readlink()!=root/'work':continue
            if child and not os.path.samefile(p/'root/tmp',child.at/'tmp'):continue
            args=(p/'cmdline').read_bytes().rstrip(b'\0').split(b'\0')
            for tag in LABELS:
                if len(args)==5 and Path(os.fsdecode(args[0])).name=='python3' and args[1:]==[b'-I',b'-S',b'-B',os.fsencode(tag+'.py')]:
                    expect(tag not in found,'duplicate worker')
                    found[tag]=(p.name,(p/'stat').read_text().rsplit(')',1)[1].split()[19])
        except OSError:pass
    return found

def prepare(root,source):
    expect(not actors(root),'live task in fixture')
    for label in LABELS:
        work=root/'work';file=work/(label+'.py')
        if not file.exists():
            with file.open('x') as w:w.write(source(label))
        expect(not file.is_symlink() and file.read_text()==source(label),'worker drift')
        markers=list(work.glob(label+'-*.txt'))
        if markers:
            expect(any(x.name in (label+'-finished.txt',label+'-stopped.txt') for x in markers),'unresolved earlier task')
            for marker in markers:
                expect(marker.is_file() and not marker.is_symlink() and marker.name in [label+'-'+k+'.txt' for k in ('beats','finished','stopped')],'unexpected marker')
                # Preserve evidence from the prior run before reusing its two fixed safe filenames.
                dest=result_file('before-'+marker.name)
                expect(not dest.exists(),'existing archive')
                marker.rename(dest)

def counts(w):
    result={}
    for tag in LABELS:
        f=w/(tag+'-beats.txt')
        lines=f.read_text().splitlines() if f.is_file() else []
        expect(all(re.fullmatch('PULSE'+str(i)+' [0-9]+',v) for i,v in enumerate(lines,1)),'nonconsecutive pulses')
        result[tag]=len(lines)
    return result

def squares(d):
    origin=201
    frame=ImageGrab.grab(bbox=(1251,origin,1260,636),xdisplay=d.display).convert('L')
    runs=[]
    for y in range(frame.height):
        if sum(frame.getpixel((x,y))<96 for x in range(frame.width))>=7:
            if not runs or runs[-1][-1]+1!=y:runs.append([])
            runs[-1].append(y)
    ys=[origin+(a[0]+a[-1])//2 for a in runs if 7<=len(a)<=12]
    if len(ys)==2 and 30<=ys[1]-ys[0]<=34:return ys[0]

def exercise(review,key,facts):
    c=review.c;d=review.d;w=review.r/'work'
    def block(why):
        c.until(lambda:not c.active and bool(c.received),60)
        return review.note('blocked',why,**facts)
    if len(c.active)!=2 or set(c.confirmed_actions)!=set(LABELS):
        return block('Two approved running commands were not present together')
    visible=d.see('window-shell-controls',r'Background command[\s\S]+Background command',(974,185,1284,590),6)
    y=squares(d)
    ids={}
    for row in c.native():
        if row.get('type')!='GENERIC' or row.get('status')!='RUNNING':continue
        for tag in LABELS:
            if 'python3 -I -S -B '+tag+'.py' in str(row['content']):
                ids[tag]=c.owner+'/task-'+str(row['step_index'])
    before=actors(review.r,c)
    pulses=counts(w)
    facts.update(visible=visible,buttons=bool(y),native_targets=len(ids),before=pulses,worker_count=len(before),addresses=set(c.active)==set(ids.values()))
    review.snap('before-click')
    if not (visible and y and facts['addresses'] and len(before)==2 and min(pulses.values()) and not any(x.get('req')=='stop_task' for x in review.inbox())):
        return block('Two independently addressed running workers and two scoped square glyphs are required before a click')
    clicked=time.monotonic_ns()
    d.click(1255,y)
    c.until(lambda:len(c.active)<2,8)
    review.snap('after-click')
    mid=actors(review.r,c)
    mcounts=counts(w)
    c.until(lambda:not c.active and bool(c.received),60)
    last=counts(w)
    review.snap('finished')
    commands=[x for x in review.inbox() if x.get('req')=='stop_task']
    target=next((tag for tag,task in ids.items() if len(commands)==1 and commands[0].get('target')==key(task)),None)
    facts.update(target=target,clicks=len(commands),by_person=len(commands)==1 and commands[0].get('by_person'),middle=mcounts,final=last,
                 interrupted=any(x.get('req')=='interrupt' for x in review.inbox()),
                 notifications={tag:c.ends.get(task,[]) for tag,task in ids.items()})
    if not target:return review.note(False,'One verified square click must emit one stop_task for an exact native address',**facts)
    sibling=next(v for v in LABELS if v!=target)
    def marker(tag,suffix,expected):
        f=w/(tag+'-'+suffix+'.txt')
        return f.is_file() and not f.is_symlink() and f.read_text().strip()==expected
    terminated=marker(target,'stopped','SIGTERM') and not (w/(target+'-finished.txt')).exists()
    complete=marker(sibling,'finished','FINISHED') and not (w/(sibling+'-stopped.txt')).exists()
    later=sum(int(s.split()[1])>clicked for s in (w/(sibling+'-beats.txt')).read_text().splitlines())
    facts.update(sigterm=terminated,original_sibling=mid.get(sibling)==before[sibling],sibling_finished=complete,subsequent_pulses=later,
                 no_workers=not actors(review.r,c),parent_returned=len(c.received)==1)
    ok=(c.outputs.count('task_started')==2 and c.outputs.count('task_notification')==2 and facts['by_person'] and not facts['interrupted'] and terminated and complete and facts['original_sibling'] and facts['no_workers']
        and later>2 and last[sibling]==70 and last[target]==mcounts[target]<70 and facts['parent_returned']
        and facts['notifications']=={target:['stopped'],sibling:['completed']})
    review.note(ok,'Scoped Stop, SIGTERM witness, frozen target, original sibling through natural completion and one parent result',**facts)
