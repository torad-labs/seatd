"""Effective evidence per case and launch mode. Measure each assertion only at its original source."""
import sys, json, html
from collections import Counter
from pathlib import Path
from viewer import head,here
e=html.escape
def read(p):return json.loads(p.read_bytes())
def counts(seq):return dict(Counter(x['state'] for x in seq))
def render(path,*,portable=False):
    from batch_history import active_stages,reconcile
    from batch_picker_readback import readback
    stages=active_stages(path)
    rows,history=reconcile(path,stages)
    for item in rows:
        readback(item,Path(item.get('reused',path)))
        item['earlier']=history.get(item['case_id'],[])
        for previous in item['earlier']:
            readback(previous,Path(previous.get('reused',path)))
    assert len(rows)==len(set(item['case_id'] for item in rows))
    start=read(path/'start.json');end=read(path/'end.json')
    ops=read(here/'operations.json')
    inventory=ops['desktop_rows']+ops['native_rows']
    assert len(inventory)==len(set(r['id'] for r in inventory))==734
    offline=read(path/'offline.json') if (path/'offline.json').exists() else {}
    old={r['id']:r for r in read(here/'matrix.json')['rows']}
    direct={r['id']:r for r in offline.get('rows',[])}
    evidence={}
    # Retirement annotations must not erase unrelated real control checks
    # collected in the same historical file.
    origin={s['stage']:Path(s.get('reused',path)) for s in stages if any(r['state']!='skipped' for r in s['cases'])}
    retired={(r['stage'],r['name']) for r in rows if r['state']=='skipped'}
    prior=read(path/'prior.json') if (path/'prior.json').is_file() else None
    for r in rows:
        r['measurement']='prior isolated run' if 'reused' in r else 'current invocation'

    for label in ('recheck','edges'):
        f=origin.get(label,path)/(label+'.json')
        if f.exists():
            for k,checks in read(f)['checks'].items():
                evidence.setdefault(k,[]).extend(dict(stage=label,measurement='current invocation' if f.parent==path else 'prior isolated run',**v) for v in checks if (label,v.get('case')) not in retired)
    assert set(evidence)<=set(old) and set(direct)<=set(old)
    # Dedicated runs have different scopes from the broad sweep. Keep the concrete
    # negative example on the same detail page when adding a positive variant.
    tests={s['stage']:s for s in stages}
    def link(k,stage,reason,verify):
        s=tests.get(stage,{})
        result=next((x for x in s.get('cases',[]) if x['state']=='pass' and x['name']==stage),None)
        if k in old and result and verify(result.get('facts',{})):
            evidence.setdefault(k,[]).append(dict(stage=stage,status='native observed',reason=reason,
                measurement='prior isolated run' if s.get('reused') else 'current invocation'))
    link('desktop/controls/out/set_model','picker','PTY picker only, same two tasks and verified next planners. Print control separate.',lambda f:f.get('original_workers')==2 and not f.get('extra_inputs'))
    for stage in ('shell','child'):
        link('desktop/controls/out/stop_task',stage,'Known active target and independent completion evidence. Earlier missing target was a different stimulus.',lambda f:f.get('stopped')==f.get('completed')==1)
        for name in ('task_started','task_notification'):
            link('desktop/system/in/system_'+name,stage,'Two separate task identities with scoped stop and sibling completion',lambda f:f.get('started')==2 and f.get('completed')==1)
    link('desktop/controls/in/mcp_message','forward','SDK RPC list and matched call result',lambda f:'tools/call' in f.get('methods',[]))
    link('desktop/controls/out/mcp_set_servers','refresh','Replacement proved with a different tool listing and suffix-dependent invocation',lambda f:f.get('warmup') and f.get('exact_suffix_calls')==1)
    for stage in ('nested','peers'):
        link('desktop/frames/out/user',stage,'Directed input with source-built host call or continuation',lambda f:f.get('ordered') or f.get('correlated'))
    # Keep the two print clicks separate. This evidence is specific to
    # the opt-in interactive owner, the physical click and its exact variant.
    for case in rows:
        if case['state']!='pass':continue
        facts=case.get('facts',{})
        keys=[]
        if case['mode'] in ('ui · PTY','ui · standard') and all(facts.get(k) for k in ('button','correlated','lifecycle','control_target','ack','early_end','button_gone','both_words')):
            keys=['controls/out/update_queued_message','frames/out/user','frames/in/command_lifecycle','frames/in/result']
        if case['mode'] in ('live · PTY','live · standard') and all(facts.get(k) for k in ('recalled','natural','removed_absent','correlated','ordered')):
            keys=['controls/out/cancel_async_message','frames/out/user','frames/in/command_lifecycle']
        if (case['stage']=='standard-scope' and case['name']=='Picker with two active workers'
                and facts.get('switch_journal') and facts.get('next_planners')==['gemini-4-neon-low']
                and facts.get('same_after') and facts.get('matched_ends')):
            keys.extend(['controls/out/set_model','system/in/system_task_started','system/in/system_task_notification'])
        if case['stage']=='standard-tools' and case['name']=='Native pre-input SDK registration' and facts.get('before') and facts.get('alpha_observed'):
            # The command queries seatd, which reports an independently written
            # catalog. It does not send an MCP status command to the model.
            keys.extend(['controls/out/mcp_status','controls/out/initialize'])
        if (case['stage']=='standard-windows' and case['name']=='Ordinary first-turn Desktop lookup' and facts.get('positive_rpc')==1
                and facts.get('lookup',{}).get('source')=='managed' and facts.get('signals',{}).get('managed')=='force'
                and facts.get('verified_model') and facts.get('visible')):
            keys.extend(['launch/out/managed_settings','controls/in/mcp_message','controls/in/can_use_tool'])
        if case['stage']=='standard-discovery' and all(facts.get(k) for k in ('approved','native_suffix','native_answer','exactly_once','desktop_answer')):
            keys.extend(['controls/in/mcp_message','controls/in/can_use_tool','frames/in/result'])
        for key in keys:
            k='desktop/'+key
            if k in old:evidence.setdefault(k,[]).append(dict(stage=case['case_id'],status='native observed',reason=case['reason'],measurement=case['measurement']))
    catalog=[]
    for item in inventory:
        k=item['id'];ref=item['source'];o=direct.get(k,{})
        checks=evidence.get(k,[])
        statuses={v['status'] for v in checks}
        state='not run'
        if statuses&{'failed','unconfirmed'}:state='fail'
        elif statuses&{'owner matched','native observed'}:state='native evidence'
        elif statuses&{'Desktop observed'}:state='Desktop event'
        elif checks:state='local only'
        elif ref['group'] not in ('controls','frames','nested','system','stream','hooks','routing','capabilities'):state='inventory'
        elif o.get('trials'):state='offline only'
        catalog.append(dict(id=k,group=ref['group'],name=ref['name'],direction=ref['direction'],state=state,
            reason=o.get('note') or item['action'],classification=item['classification'],offline=o.get('status'),
            variants=[dict(label=t.get('label'),disposition=t.get('disposition')) for t in o.get('trials',[])],
            fidelity=o.get('fidelity'),checks=checks,baseline=old[k]['status']))
    assert len([x for x in catalog if x['id'].startswith('desktop/controls/out/')])==112
    assert len([x for x in catalog if x['id'].startswith('desktop/controls/in/')])==15
    totals={p:counts([r for r in rows if r['phase']==p]) for p in ('offline','live','ui')}
    fresh={p:counts([x for x in rows if x['phase']==p and not x.get('reused')]) for p in totals}
    reused={p:counts([x for x in rows if x['phase']==p and x.get('reused')]) for p in totals}
    controls={k:counts([x for x in catalog if x['id'].startswith('desktop/controls/'+k+'/')]) for k in ('in','out')}
    out=dict(prior=prior,fresh=fresh,reused=reused,controls=controls,digest=start['digest'],end_digest=end['digest'],drift=start!=end,totals=totals,inventory=counts(catalog),
        offline=offline.get('counts'),cases=rows,catalog=catalog)
    staged=[r for r in rows if r['stage'].startswith('standard-')]
    if staged:
        out['standard']={phase:counts([r for r in staged if r['phase']==phase]) for phase in ('offline','live','ui')}
        deck=next((Path(r.get('reused',path))/'standard-controls.json' for r in staged if r['name']=='Desktop control correlation and no injected input'),None)
        if deck and deck.is_file():
            checked={row['name']:row for row in read(deck)}
            for r in catalog:
                if not r['id'].startswith('desktop/controls/out/'):continue
                name=r['id'].split('/')[-1]
                if name in checked:r['entry_probe']=checked[name]
                elif name=='set_model':
                    trial=next((v for v in staged if v['name']=='Picker with two active workers'),None)
                    if trial:r['entry_probe']=dict(status=trial['state'],case=trial['case_id'],measurement=trial['measurement'],reason=trial['reason'])
                elif name=='set_task_model':r['entry_probe']={'status':'Separate child operation outside parent picker scope'}
                else:r['entry_probe']={'status':'See launch and close stages'}
    out['history_count']=sum(len(r['earlier']) for r in rows)
    out['helium']=counts([x for x in rows if x.get('planner')=='gemini-helium-low'])
    out['by_mode']={k:counts([x for x in rows if x['mode']==k]) for k in sorted(set(x['mode'] for x in rows))}
    out['helium_cases']=[dict(case=r['case_id'],state=r['state'],run=r['source_index'],measurement=r['measurement']) for r in rows if r.get('planner')=='gemini-helium-low']
    out['by_source']=[dict(index=i,digest=next(x['source_digest'] for x in rows if x['source_index']==i),
                          totals=counts([x for x in rows if x['source_index']==i]),
                          helium=counts([x for x in rows if x['source_index']==i and x.get('planner')=='gemini-helium-low']))
                      for i in sorted({x['source_index'] for x in rows})]
    out['limitations']={
       'Live child transcript':'The earlier live child Stop and sibling isolation passed. Child wire text and tool results were observed separately. This window did not exercise an actual child pane.',
       'Completed child reopen':'Retrieval after completion requires a real Desktop pane backed by the child transcript. The earlier Stop result is independent.',
       'Picker with workers':'The earlier picker display trial used JSON print. The earlier PTY switch and switch-back had two other model IDs. The separate standard-entry parent trial tested the window for an SDK request. This graphical case remains distinct.',
       'Conversation resume':'The one-owner resume passed at the pipe. A new Desktop launch supplies a different host session identity and needs a trusted native resume address.',
       'Idle peer burst':'The first fixture stopped after one serial approval pair. The later batch checks both the native reads and rendered sender replies.',
    }
    for r in rows:
        if r['state']=='blocked' and r['name'] in out['limitations']:r['current_limit']=out['limitations'][r['name']]
    dest=here if portable else path
    if portable:
        if prior:out['prior']=dict(source=prior['source'],requested=prior['requested'])
        import re
        for row in catalog:
            for i,variant in enumerate(row['variants']):
                if re.fullmatch(r'child/[0-9a-f-]{36}',variant['label'] or ''):
                    variant['label']='child/fixture-'+str(i)
        # Export only test labels, semantic results and approved aggregates.
        for item in rows:
            for variant in [item,*item['earlier']]:
                for field in ('private','image','reused'):variant.pop(field,None)
            fact=item.get('facts',{})
            if any(key in fact for key in ['token','secret','credentials','prompt','command','messages','messages_raw']):
                raise ValueError('unreviewed evidence field')
    body=json.dumps(out,ensure_ascii=False,indent=2)+'\n'
    if portable:
        import re
        if re.search(r'/home/|/var/tmp/|/tmp/|file://|Bearer |[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}',body):raise ValueError('nonportable result')
    (dest/'behavior.json').write_text(body)
    private_header=head('Desktop and AGY · batch').replace('href="','href="'+here.as_uri()+'/')
    h=[private_header,'<h1>Desktop &amp; AGY · behavior batch</h1><p>Measured evidence · <a href="behavior.json">JSON</a> · <a href="start.json">Start</a> · <a href="end.json">Finish</a> · <a href="'+(here/'failures.md').as_uri()+'">Failure register</a></p>',
       '<p><code>'+start['digest']+'</code> · '+('source drift' if start!=end else 'unchanged')+'</p>']
    if portable:
        h=[head('Desktop and AGY · batch'),'<h1>Desktop &amp; AGY · behavior batch</h1><p><a href="index.html">Catalog</a> · <a href="behavior.json">JSON</a> · <a href="batch.py">Runner</a> · <a href="failures.md">Failure register</a></p><p>Product and runner digest at launch · <code>'+start['digest']+'</code> · '+('source drift' if start!=end else 'unchanged at finish')+'</p>']
    if staged:
        h.append('<h2>Managed launcher · standard native path</h2><p>Private mount. Only these rows ran without a wire override. The source and history columns distinguish earlier launches. The legacy print failures remain in the history below.</p>')
        h.append('<p>'+e(str(out['standard']))+'</p>')
        url='tool-lookup.html' if portable else (here/'tool-lookup.html').as_uri()
        h.append('<p><a href="'+url+'">Lookup policy and native loading</a> · Each link below opens one measured case with its original source, prior attempts and evidence.</p><ul>')
        for item in sorted(staged,key=lambda item:(item['state']=='pass',item['name'])):
            h.append('<li><a href="#run-'+str(rows.index(item))+'">'+e(item['state']+' · '+item['name']+' · source '+str(item['source_index']))+'</a></li>')
        h.append('</ul>')
    if prior and prior.get('resumed'):
        h.append('<aside>Focused continuation. Each prior measurement was retained with its original source and conditions. Earlier successes do not certify the new code. Changes since prior run · '+str(len(prior['modified']))+' · current stages · '+e(', '.join(prior['requested']))+'</aside>')
    if prior and portable and not prior.get('resumed'):
        h.append('<aside>Retained evidence from the original batch is marked separately. Reran '+e(', '.join(prior['requested']))+' and all offline stages. Original digest · <code>'+prior['source']+'</code></aside>')
    if prior and not portable and not prior.get('resumed'):
        h.append('<aside><strong>Focused rerun</strong> · <a href="'+(Path(prior['directory'])/'behavior.html').as_uri()+'">Previous evidence</a>. Reran '+e(', '.join(prior['requested']))+' plus the offline checks. All reused cases are marked.</aside>')
    h+=['<h2>Latest outcome for each case and launch mode</h2><p>Confirmed Helium Low planner · '+e(str(out['helium']))+' · '+str(out['history_count'])+' superseded results kept under their case, excluded from totals. Prior results reflect the original build.</p>']
    if prior and not portable:h.append('<p><a href="'+(Path(prior['directory'])/'behavior.html').as_uri()+'">Previous batch</a></p>')
    h.append('<p>Cases are assertions, not model calls. A single launch can provide more than one assertion. Rows sharing the same source number refer to the same batch.</p>')
    h.append('<h3>Native pending inputs</h3><p>PTY and print have separate results. The physical update targets the head of the pending group. The native keypress, visible rows, explicit input and natural end are separate observations. One owner receipt may cover multiple Desktop addresses.</p><table><tr><th>Case</th><th>Pending rows</th><th>Native receipts</th><th>Desktop pickups</th><th>After update, ms</th></tr>')
    for item in rows:
        f=item.get('facts',{})
        if not f.get('current_rows'):continue
        timings=' · '.join(k+' '+str(t) for k,t in f.get('action_timeline_ms',[]) if k in ('terminalGesture','inputReceipt','terminal','stopHook'))
        h.append('<tr><td>'+e(item['name'])+' · '+e(item['state'])+'</td><td>'+e(' → '.join(map(str,f.get('row_counts',[]))))+'</td><td>'+str(f.get('native_receipts',f.get('receipts','—')))+'</td><td>'+str(f.get('projected_pickups','—'))+'</td><td>'+e(timings)+'</td></tr>')
    h.append('</table><h3>Verified Helium Low cases</h3><ul>')
    for row in out['helium_cases']:
        h.append('<li>'+e(row['case'])+' · '+e(row['state'])+' · source '+str(row['run'])+' · '+e(row['measurement'])+'</li>')
    h.append('</ul><p>Other model evidence stays with its original run. The caller issues one group control. Several UUIDs may share one native step. Safe negative cancellation replies do not count as steering.</p>')
    for key,c in totals.items():h.append('<p><b>'+e(key)+'</b> · '+e(str(c))+' · fresh '+e(str(fresh[key]))+' · reused '+e(str(reused[key]))+'</p>')
    h+=['<p>Cases count independent assertions. An offline pass means the named contract check held. A missing seatd route cannot establish a provider refusal. UI rows require a real private window. The 734-row inventory combines the control sweeps and specifically matched variants. Open a row to distinguish a valid target from a refusal. Host-only, unavailable and uncertain are never native receipts.</p>',
        '<p>'+e(str(counts(catalog)))+'</p>',
        '<nav><input type="search" placeholder="Search names, stages, evidence"><select><option value="">All phases</option><option>offline</option><option>live</option><option>ui</option><option>catalog</option></select><select><option value="">All states</option>'+''.join('<option>'+e(k)+'</option>' for k in sorted(set(counts(rows))|set(counts(catalog))))+'</select><b></b></nav>']
    for n,r in enumerate(rows+catalog):
        phase=r.get('phase','catalog');ident=r.get('id','run-'+str(n));state=r['state']
        h.append('<details data-phase="'+e(phase)+'" data-state="'+e(state)+'" id="'+e(ident)+'"><summary>'+e(('PRIOR · ' if r.get('measurement')=='prior isolated run' else '')+phase+' · '+state+' · '+r.get('id',r.get('case_id',r['name'])))+'</summary><p>'+e(r['reason'])+'</p>')
        if 'current_limit' in r:h.append('<p><strong>Current scope</strong> · '+e(r['current_limit'])+'</p>')
        if 'id' in r:h.append('<a href="'+('operations.html' if portable else (here/'operations.html').as_uri())+'#'+e(ident)+'">Operation</a>')
        if r.get('image'):h.append('<a href="'+e(r['image'])+'">Private capture</a>')
        if not portable and r.get('stage'):
            src=Path(r.get('reused',path))
            for extension in ('.diagnostic','.log','.json'):
                log=src/(r['stage']+extension)
                if log.exists():h.append('<a href="'+log.as_uri()+'">'+e(log.name)+'</a>')
        if not portable and r.get('facts',{}).get('offline_readback') and r['name']=='Picker with two active workers':
            report=path/'worker-window.json'
            report.write_text(json.dumps(dict(reason=r['reason'],facts=r['facts']),indent=2)+'\n')
            h.append('<a href="'+report.as_uri()+'">Worker and selector timeline</a>')
        if not portable and r.get('stage')=='standard-discovery':
            for filename in ['discovery/evidence.json','discovery/tools.json']:
                report=Path(r.get('reused',path))/filename
                if report.is_file():h.append('<a href="'+report.as_uri()+'">'+e(filename)+'</a>')
        if r.get('private'):h.append('<a href="'+Path(r['private']).as_uri()+'/">Trial directory</a>')
        h.append('<pre>'+e(json.dumps({k:v for k,v in r.items() if k!='earlier'},indent=2,ensure_ascii=False))+'</pre>')
        if r.get('earlier'):
            h.append('<h3>Superseded evidence</h3>')
            for item in reversed(r['earlier']):
                if item.get('image'):h.append('<a href="'+e(item['image'])+'">Earlier capture</a>')
                h.append('<pre>'+e(json.dumps(item,indent=2,ensure_ascii=False))+'</pre>')
        h.append('</details>')
    h.append("""<script>
const q=document.querySelector('input'),[phase,state]=document.querySelectorAll('select'),rows=[...document.querySelectorAll('details')];
function apply(){let count=0;for(const r of rows){r.hidden=!!((phase.value&&r.dataset.phase!==phase.value)||(state.value&&r.dataset.state!==state.value)||!r.textContent.toLowerCase().includes(q.value.toLowerCase()));if(!r.hidden)count++}document.querySelector('nav b').textContent=count+' matches'}
function jump(){const r=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(r){if(r.hidden){q.value=state.value=phase.value="";apply()}r.open=true;r.scrollIntoView()}}
q.oninput=phase.onchange=state.onchange=apply;onhashchange=jump;apply();jump()</script></main></body></html>""")
    (dest/'behavior.html').write_text(''.join(h))
    print(totals,dest/'behavior.html')
if __name__=='__main__':render(Path(sys.argv[1]),portable='--portable' in sys.argv[2:])
