"""Offline evidence builder. Only public synthetic wire examples enter the output."""
from viewer import here,head,e
from desktop_reference import code,decision
from sdk_reference import sdk_cases
from builder_reference import builders
from pathlib import Path
import json,sys,subprocess,tempfile,os,shutil,re,collections
from collections import Counter,defaultdict
from functools import lru_cache

repo=here.parents[1]
worktree=repo
src=worktree/'apps/pipe/src'
read=lambda p:json.loads(Path(p).read_text())
def require(ok,w):
    if not ok: raise ValueError(w)

def run():
    script='import {run} from "./apps/pipe/src/drivers/agy/_desktop-offline.adapter.ts";const r=await run(process.env.HOME+"/run");await Bun.write(process.env.HOME+"/records",JSON.stringify(r));'
    with tempfile.TemporaryDirectory(prefix='desktop-offline.') as path:
        d=Path(path);(d/'run').mkdir(mode=0o700)
        subprocess.run(['seatd-pipe','--group','checks','--kind','worker','--ephemeral','--','env','-i','HOME='+path,'TMPDIR='+path,'PATH=/usr/bin:/bin',shutil.which('strace'),'-f','-qq','-e','trace=execve,execveat,connect,sendto,sendmsg,kill,bind,listen','-o',str(d/'syscalls'),shutil.which('bun'),'-e',script],cwd=worktree,check=True)
        return reduce(d)

def uid(n):return '00000000-0000-4000-8000-'+str(n).zfill(12)
N={uid(i+2):v for i,v in enumerate('ABC')}
def wire(entry):return json.loads(entry['serialized'])
def simplified(x):
    if x['type']=='user':
        return dict(type='user',label=N[x['uuid']],priority=x['priority'],fields=sorted(x),content=x['message']['content'])
    h=x['request']
    return dict(type=h['subtype'],label=N.get(h.get('message_uuid')),priority=h.get('priority'),**({'waiting':h['waiting']} if 'waiting' in h else {}))
@lru_cache(maxsize=32)
def reference(mode,cap,accepted,late,removable,equal):
    caps=['update_queued_message_v1','mcp_read_resource_v1','mcp_tool_ui_meta_v1'] if cap else []
    ref=decision(caps,mode=='deferred',removable,'too_late' if late else 'applied',accepted,equal)
    for z in ref['out']:
        if 'fields' in z:z['fields'].sort()
    return ref

def click(i,t,entries):
    cfg=t['config'];m=cfg['mode'];cap=cfg['capability'];equal=cfg['equal']
    ref=reference(m,cap,cfg['accepted'],cfg['late'],cfg['removable'],equal)
    seq=[entries[f'click/{i}/{j}'] for j in range(len(t['sent']))]
    frames=[wire(r) for r in seq]
    received=[simplified(x) for x in frames]
    manager=list(received)
    if cfg['removable']:
        removed=t['removed']
        require(removed['id']==uid(2) and removed['priority']=='next','wrong local removal')
        manager.insert(t['boundary'],dict(type='user',label='A',priority='next',fields=received[0]['fields'],content=removed['content']))
        require(len([x for x in frames if x.get('uuid')==uid(2)])==1,'removal replay')
    labels=[N[x] for x in t['selected']]
    ok=manager==ref['out'] and ref['snapshot']==labels and ref['before']==t['boundary']
    ok=ok and uid(4)==t['arrival']['id'] and t['arrivalAfter']==ref['before']+1==ref['arrived'] and ref['afterArrival']==['A','B','C'] and 'C' not in ref['snapshot']
    for frame,r in zip(frames,seq):
        op=r['received']
        if frame['type']=='user':
            msg='A' if equal else N[frame['uuid']]
            expected='steer' if frame['priority']=='now' else 'defer'
            ok=ok and frame['message']=={'role':'user','content':[{'type':'text','text':msg}]} and frame['session_id']==uid(1) and frame['parent_tool_use_id']==None and frame['client_platform']=='desktop_app'
            ok=ok and op['id']==frame['uuid'] and op['parts']==[msg] and op['kind']==expected
        elif frame['request']['subtype']=='set_message_waiting':ok=ok and op['kind']=='waiting' and op['isWaiting'] is True and not op['previews']
        else:ok=ok and op['target']==frame['request']['message_uuid'] and op['kind'] in ('withdraw','queueUpdate')
    label=' · '.join([m,'update v1' if cap else 'no update','same text' if equal else 'distinct','A accepted' if cfg['accepted'] else 'A + B']+(['too late'] if cfg['late'] else [])+(['removable'] if cfg['removable'] else []))
    return dict(label=label,reference_matched=ok,reference=ref,observed=received,manager=manager,removed=t.get("removed"),series=seq,assumptions=cfg,arrival_after=t['arrivalAfter'],late_item=t['arrival'],outcome='No native group dispatch. The observed Desktop branch is conditional on the supplied outcomes. A removable entry can be taken back before transport.' if cfg['removable'] else 'No native group dispatch. Alternative paths after a rejection are branch fixtures, not replies from AGY.')

def reduce(d):
    data=read(d/'records')
    system=(d/'syscalls').read_text().splitlines()
    calls=Counter(re.findall(r'^\d+\s+(\w+)\(', '\n'.join(system),re.M))
    require(calls=={'execve':1} and 'bun"' in system[0],'unexpected external activity')
    entries={x['label']:x for x in data['records']}
    require(len(entries)==len(data['records']),'duplicate case')
    for item in data['effects']:entries[item['label']].setdefault('boundary',[]).append(item['value'])
    journal=data['journal'];sent=[x for x in data['records'] if 'serialized' in x]
    attempts=[j for j in journal if j['direction']=='to-adapter' and j['phase']=='attempt']
    observed=[j for j in journal if j['direction']=='to-translator']
    require(len(sent)==len(attempts) and len(observed)==sum(len(x['observed']) for x in entries.values()),'journal count drift')
    require([j['seq'] for j in journal]==list(range(1,len(journal)+1)),'journal gap')
    for case,j in zip(sent,attempts):
        require(case['decoded']==case['received'] and case['received']['kind']==j['operation'],'loss between translator and adapter')
        ack=[s for s in journal if s['direction']=='to-adapter' and s['seq']>j['seq'] and s['correlation']==j['correlation'] and s['phase']!='attempt']
        require(ack and ack[0]['phase']==case['disposition'],'journal outcome mismatch')
        case['journal_seq']=[j['seq'],ack[0]['seq']]
        if 'original' in case:
            require(case['received']['id']==case['original']['id'],'id mismatch '+case['label'])
        require(case['disposition'] not in ('written','requested'),'backend dispatch')
    sdk=sdk_cases(data['host']+[dict(id=uid(400+i),name=n,payload={}) for i,n in enumerate(['remote_tool_call','remote_plumbing_call','remote_tools_probe','remote_tools_reannounce'])])
    inventory=read(here/'operations.json')['desktop_rows']
    require(len(inventory)==len(set(x['id'] for x in inventory))==558,'source integrity')
    events={(x['group'],x['name']):x for x in data['events']}
    require(len(events)==len(data['events']),'event collision')
    source=read(here/'desktop.json')
    sites=builders(source['controls'])
    require(not sites.keys() & sdk['captures'].keys() and len(sites)==36,'literal inventory drift')
    sdk['captures'].update(sites)
    declarations={(v['direction'],v['name']):v for v in source['controls']}
    require(len(declarations)==127,'catalog drift')
    for label,table in [('outgoing','Desktop → CLI'),('incoming','CLI → Desktop')]:
        require(set(data['vocabulary'][label])=={name for direction,name in declarations if direction==table},'registry drift')
        for name,keys in data['vocabulary'][label].items():
            declared={s.split('.')[0].removesuffix('[]') for s in declarations[(table,name)]['fields']}
            require(set(keys)==declared,'field registry drift '+name)
    groups=[click(i,t,entries) for i,t in enumerate(data['trace'])]
    expected={'set_model':'selectModel','mcp_set_servers':'replaceTools','end_session':'close','interrupt':'promoteByInterrupt','initialize':'open','get_settings':'settings','get_binary_version':'version','get_task_output':'taskOutput','get_context_usage':'context','stop_task':'stopTask','get_hooks_listing':'hooks','get_status':'status','get_usage':'usage','set_message_waiting':'waiting','update_queued_message':'queueUpdate','cancel_async_message':'withdraw'}
    rows=[]
    supplied={}
    for r in entries.values():
        for f in r['output']:
            kind=f['type']
            supplied.setdefault(('frames',kind),r)
            if kind=='system':supplied.setdefault(('system','system/'+f['subtype']),r)
            if kind=='stream_event':
                for v in [f['event'],f['event'].get('delta',{}),f['event'].get('content_block',{})]:
                    if v.get('type'):supplied.setdefault(('nested',v['type']),r)
    for x in inventory:
        srcrow=x['source'];n=srcrow['name'];g=srcrow['group'];key=x['id'];direction=srcrow['direction']
        status='outside wire inventory'; fidelity='reference only'
        note='Inventory or host configuration. Not a standalone local wire message.'
        trials=[];comparison=None;owner=x['classification'];before=None;close=x['confirmation']
        if g=='controls':
            meta=declarations[(direction,n)]
            lane='requestIntents' if '/out/' in key else 'callbackIntents'
            require(data['vocabulary'][lane][n]==x['intent'],'wrong direction or semantic intent '+key)
            if '/out/' in key:
                r=entries['out/'+n];trials=[r]
                current=wire(r)['request'];kind=r['received']['kind']
                require(current['subtype']==n and kind==expected.get(n,'boundary'),'wrong decoder '+n)
                require(len(r['output'])==1 and r['output'][0]['response']['request_id']==r['original']['id'],'reply ID '+n)
                if n in sdk['captures']:
                    comparison=sdk['captures'][n]
                    fidelity=comparison.get('fidelity','UI body matched' if comparison['bundle']=='hy9j' else 'SDK body matched') if comparison['request']==current else 'mismatch'
                else:
                    refkeys=set(meta['fields'])
                    if n=='check_network_request':
                        refkeys.update(['method','url'])
                        comparison={'evidence':'cd9rah4i @ 6413280 · network request spread accesses method and url. Other properties unknown.'}
                    keys=set(current)-{'subtype'}
                    fidelity='open payload' if meta.get('open_fields') and not keys else 'source fields only'
                    if not keys<=refkeys:fidelity='mismatch'
                before='original missing' if kind=='boundary' or n in ('interrupt','end_session','mcp_set_servers','set_model') else 'other original sample'
                route=r['disposition']
                if kind=='boundary':
                    require(r['received']['fields']==current and r['received']['intent']==x['intent'] and not r.get('boundary'),'scope mismatch '+key)
                    allowed={'host only':{'host_only'},'unknown':{'unverified'},'internal only':{'internal_only'},'unsupported on specified route':{'no_transport'},'composed':{'launch_only','separate_interface','scope_mismatch'}}
                    require(route in allowed.get(owner,set()),'ownership diverged '+n)
                    require(r['output'][0]['response']['subtype']=='error' and r['output'][0]['response']['error'].startswith('seatd ['+route+'] '),'false confirmation '+n)
                    note=x['action']+' Desktop received seatd’s scoped limitation under the original request ID. No provider decision was asserted.'
                    status={'host_only':'host only','unverified':'native route unknown','internal_only':'internal interface only','no_transport':'no print transport','launch_only':'launch scope only','scope_mismatch':'different scope','separate_interface':'separate interface'}[route]
                    if route=='launch_only':
                        trials.append(entries['launch/settings'])
                        note+=' The example projects settings and folders at process creation only. No hot mutation or alternate policy is claimed.'
                elif n=='set_model':
                    require(kind=='selectModel' and route=='launch_only' and r['received']['model']==current['model'],'picker scope')
                    status='launch scope only';note='Typed model selection. Print mode has no live picker. The opt-in terminal route is tested separately.'
                elif route=='isolated':
                    status='I/O isolated';note='Selected the physical boundary shown below. The sink prevented execution. No result from a source or process.'
                elif route=='local':
                    status='local reply';note={'get_status':'No process exists. Status must report disconnected.','get_hooks_listing':'Registration definitions only. No running hooks.','set_message_waiting':'Acknowledged notice locally. No message submitted, held or accepted by the adapter.'}[n]
                else:
                    status='typed but unsupported';note=x['action']+' The direct adapter returned '+route+' for this variant.'
                if n=='mcp_set_servers':note+=' SDK registration projection only. Scope is limited to an already registered SDK bridge, without per-tool policy changes.'
                if n=='initialize':
                    trials.extend(r for label,r in entries.items() if label.startswith('launch/'))
                    note+=' Supports a narrow initial folder, model, effort and single PreToolUse matcher. The supplied init has a fresh fixture address. Reinitialization is blocked while bound.'
                if n=='end_session':
                    trials.append(entries['close/busy']);note+=' host_closing requests EOF only on an idle owner. In-flight work returns busy. EOF is not a turn result.'
                if n=='stop_task':
                    trials.extend(v for k,v in entries.items() if k.startswith(('activity/children','child/')))
                    note+=' A second variant targets a child conversation with an open PreInvocation callback. Only the addressed hook receives termination. An unknown target reaches the isolated witness lookup.'
                if n=='get_task_output':trials.append(entries['child/other-output'])
                for v in data['records']:
                    if v['label'].startswith('variant/') and v.get('original',{}).get('name')==n:trials.append(v)
                if n=='interrupt':trials.extend(r for label,r in entries.items() if label.startswith('interrupt/'));note+=' The send_now variant is distinct from the separately supplied scoped interrupt hook.'
                if n in ('get_task_output','stop_task'):note+=' The lookup boundary is before witness resolution. No task, signal or sibling isolation verified.'
            else:
                before='original missing' if n!='can_use_tool' else 'other original sample'
                ask=entries['in/'+n];reply=entries['reply/'+n];trials=[ask,reply]
                expected_answer=sdk['replies'][n]
                comparison={'sdk_reply':expected_answer,'input_source':'Controlled host callbacks. Null credentials. No AGY request.'}
                fidelity='SDK reply matched' if expected_answer==wire(reply) and ask['output'][0]['request_id']==expected_answer['response']['request_id'] else 'mismatch'
                if n=='can_use_tool':
                    status='supplied hook';note='Synthetic owner/child hook inputs use real translation, call IDs and in-memory reply capture. The bare SDK specimen has no live address and expires.'
                    trials.extend(v for k,v in entries.items() if k.startswith(('permission/','question/')))
                elif n=='hook_callback':
                    status='registered hook only';note='A registered PreToolUse matcher and a supplied AGY tool call select this callback. A block denies the call. Continue asks for separate tool approval. The standalone specimen expires. No other callback family is implied.'
                    trials.extend(v for k,v in entries.items() if k.startswith('review/'))
                elif owner=='host only':
                    status='host only';note=x['action']+' A supplied host specimen tests encoding and reply only. There is no corresponding AGY prompt.'
                elif n=='request_user_dialog':
                    status='no native producer';note='The Desktop dialog broker selects named dialog kinds and parses their payload. A tool question uses can_use_tool instead. No matching print dialog event was found.';close='Need a specific dialog_kind and compatible native payload. See manager @ 2791100–2793109.'
                elif n=='elicitation':
                    status='no native producer';note='The chosen form is a supplied MCP schema challenge. An ask_question option list lacks the original MCP identity, URL and schema.'
                elif n=='mcp_message':
                    status='registered SDK bridge';note='The fixture tests only the supplied notification. An SDK registration permits actual native MCP callbacks and correlated JSON-RPC replies. See separate live tool evidence.'
                else:
                    status='no native producer';note='Typed host request supplied to the shared binding. The mock replies through the translator. No AGY adapter source or reply route established.'
        elif g in ('frames','system','nested','capabilities'):
            status='shape only';fidelity='catalog variant';note='Supplied Desktop envelope decoded by the mock. No AGY producer established. Payload values are synthetic.'
            if (g,n) in events:
                case=events[(g,n)];require(n in case['variants'],'variant mismatch '+n);trials=[case]
            if (g,n) in supplied and '/out/' not in key:
                projected=supplied[(g,n)]
                trials.append(projected);status='supplied projection';note='This frame was emitted through the production translator in an isolated scenario. Inspect the supplying event or rejection.'
            if g=='frames' and '/out/' in key:
                trials=[r for r in data['records'] if r['label'].startswith('variant/') and r['original']['type']==n]
                status='mixed variants' if n=='user' else 'mapping missing'
                note='Compare the serialized input, translated command and blocked or unsupported projection for each variant.'
            if g=='capabilities':note='Supplied in a synthetic init. Recognition does not advertise support. Only the queue capability selects a branch in this matrix.'
            require(trials,'missing frame '+key)
        elif g=='routing':
            if n in sdk['replies']:
                require(sdk['replies'][n] is None,'remote callback unexpectedly answered')
                status='SDK leaves unanswered';fidelity='SDK silence';note='Installed dispatcher intentionally leaves this for the tool-serving machine.'
                trials=[dict(name=n,reply=None)]
            elif 'reserved/'+n in entries:
                status='reserved or unresolved';fidelity='negative shape';trials=[entries['reserved/'+n]]
                note='Synthetic negative only. No local Desktop sender confirmed.'
            else:note='Separate renderer, host, or SDK helper route. Local stdio not established.'
        elif g=='flow':note='Cross-cutting lifecycle narrative. See the scenario traces and constituent wire rows.'
        rows.append(dict(id=key,intent=x['intent'],source_class=owner,before=before,needs=close,name=n,group=g,direction=direction,source=srcrow['href'],status=status,fidelity=fidelity,note=note,trials=trials,expected=comparison,source_candidate=x['action']))
    require(len(rows)==558 and len([r for r in rows if r['group']=='controls'])==127,'incomplete coverage')
    extras=[v for k,v in entries.items() if not k.startswith(('in/','reply/','out/','click/','reserved/'))]
    scenarios=inspect_cases(entries)
    routes={q['kind']:q['facts'] for q in data['reports']}
    scenarios.update({
       'Witness lookup excludes foreign and ambiguous targets':all(data['targetChecks'].values()) and len(data['targetChecks'])==8,
       'Latest planner model overrides a stale starting label':routes['settings']['effective']['model']=='last',
       'Context reads the last completed input only':routes['context']['totalTokens']==5,
       'Usage counts completed steps by model and excludes errors':routes['usage']['session']['model_usage']=={'first':{'inputTokens':7,'outputTokens':2,'cacheReadInputTokens':1},'last':{'inputTokens':5,'outputTokens':3,'cacheReadInputTokens':2}},
    })
    for row in rows:
        if row['group']!='controls':continue
        if row['name'] in ('get_task_output','stop_task'):
            row['trials'].append(dict(label='Supplied witness policy checks only',checks=data['targetChecks']))
        key={'get_settings':'settings','get_usage':'usage','get_context_usage':'context'}.get(row['name'])
        if key:row['trials'].append(dict(label='Pure report projection from synthetic step fields',input=data['suppliedSteps'],output=routes[key]))

    historical=history(entries)
    scenarios.update(historical['checks'])
    breakdown={}
    for lane in ('out','in'):
        subset=[x for x in rows if x['id'].startswith('desktop/controls/'+lane+'/')]
        old=[x for x in subset if x['before']=='original missing']
        require(len(old)==(100 if lane=='out' else 14),'baseline reconciliation')
        breakdown[lane]=dict(original=len(old),original_by_scope=Counter(x['source_class'] for x in old),reconciled_original=Counter(x['status'] for x in old),current_all=Counter(x['status'] for x in subset))
    return dict(version='20.3155.2',breakdown=breakdown,historical=historical,mode='offline only',rows=rows,clicks=groups,source_sites=code()[1],additional=extras,assertions=scenarios,
       counts=dict(rows=len(rows),records=len(entries),requests=len(sent),effects=len(data['effects']),journal=len(journal),variants=len(events),calls=calls,
       controls=Counter(x['status'] for x in rows if x['group']=='controls'),fidelity=Counter(x['fidelity'] for x in rows if x['group']=='controls'),
       clicks=len(groups),click_matches=sum(g['reference_matched'] for g in groups),failed_assertions=[name for name,result in scenarios.items() if not result]))

def history(entries):
    # Only fixture shape information. No recorded payloads, credentials, IDs, text, timestamps or paths are exported.
    fixture=repo/'fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl'
    records=[json.loads(line) for line in fixture.read_text().splitlines()]
    controls={};user=[]
    for x in records:
        f=x['frame']
        if f['type']=='control_request':
            controls[f['request']['subtype']]=sorted(f['request'])
        if f['type']=='user' and x['dir']=='app->cli':
            user.append(f.get('priority')=='default' and isinstance(f['message']['content'],str) and 'kind' in f.get('origin',{}))
    checks={}
    for name,label in [('initialize','variant/25'),('interrupt','variant/26'),('set_model','out/set_model')]:
        checks['Historical field set · '+name]=sorted(wire(entries[label])['request'])==controls[name]
    example=wire(entries['variant/27'])
    checks['Historical string and default priority']=all(user) and len(user)==2 and example['priority']=='default' and isinstance(example['message']['content'],str) and 'kind' in example['origin']
    gaps={}
    for name,keys in controls.items():
        if 'in/'+name not in entries:continue
        current=entries['in/'+name]['output'][0]['request']
        gaps[name]={'absent_from_example':sorted(set(keys)-set(current)),'extra_optional_or_unverified':sorted(set(current)-set(keys))}
    return dict(file='fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl',rows=len(records),checks=checks,callback_shape_differences=gaps)
def inspect_cases(entries):
    def exact_input(label):
        row=entries[label]
        return row['disposition']=='isolated' and len(effects(label))==1 and only(label)['channel']=='stdin' and json.loads(only(label)['line'])=={'event':'user','message':{'role':'user','content':[{'type':'text','text':''.join(row['received']['parts'])}]}}
    def effects(label):return entries[label].get('boundary',[])
    def out(label):return entries[label]['output']
    def disp(label):return entries[label]['disposition']
    def only(label):return effects(label)[0]
    def message(label):return json.loads(only(label)['line'])['message']['content']
    return {
      'No physical route was requested or written':all(r.get('disposition') not in ('requested','written') for r in entries.values()),
      'No ordinary input before initialization':not effects('before-init') and disp('before-init')=='unavailable',
      'No process connection invented':out('out/get_status')[0]['response']['response']['connected'] is False,
      'Launch is native stream-json only':only('out/initialize')['argv']==['agy','--print=','--input-format','stream-json','--output-format','stream-json','--add-dir','<private-hooks>'],
      'Missing task rejected before any lookup':not effects('variant/18') and disp('variant/18')=='invalid',
      'Stop and output lookup retain exact task and owner':all(only('out/'+key)['target']=='task-7' and only('out/'+key)['conversation']==uid(99) for key in ('get_task_output','stop_task')),
      'Different session and incomplete image blocked':all(not effects('variant/'+str(i)) and disp('variant/'+str(i))=='invalid' for i in (8,9)),
      'Text block and string project identically':message('variant/0')==message('variant/1')==message('variant/6')==[dict(type='text',text='A')],
      'Multipart message stays one native command':message('variant/7')==[dict(type='text',text='AB')] and len(effects('variant/7'))==1,
      'No click widened to interrupt or ordinary submit':all((r['received']['priority']=='next' and exact_input(k) if r['received']['kind']=='defer' else not effects(k) and r['received']['kind'] in ('waiting','steer','withdraw','queueUpdate')) for k,r in entries.items() if k.startswith('click/')),
      'Mismatched call ID cannot resolve another child':disp('permission/wrong-child')=='expired' and not effects('permission/wrong-child'),
      'No response to a response, including retries':all(not v['output'] for v in entries.values() if v.get('original',{}).get('type') in ('control_response','control_cancel_request') and v['label']!='review/continue'),
      'Explicit refusal has no allow side effect':only('permission/deny')['reply']['decision']=='deny',
      'A child cannot open a root steering window':not effects('opportunity/no-root') and disp('opportunity/no-root')=='unavailable',
      'Exactly two active child addresses retained from one step':[x['task_id'] for x in out('activity/children')]==[uid(98),uid(97)],
      'Child termination is scoped to one open hook':effects('child/stop-one')==[dict(channel='hook',conversation=uid(98),reply={'terminationBehavior':'terminate'})] and entries['child/sibling-preserved']['supplied']['remaining']==[uid(97)],
      'No child or root signal on a missing target':only('child/unknown')['channel']=='taskWitness',
      'Tool step has its own display ID and late progress is discarded':out('activity/tool')[0]['tool_use_id']==uid(5)+'/step-2' and not out('activity/late'),
      'Registered check correlates one tool and blocks late replies':out('review/check')[0]['request']['callback_id']=='hook_0' and out('review/check')[0]['request']['tool_use_id']=='call-r1' and only('review/blocked')['reply']['decision']=='deny' and not effects('review/late'),
      'Continue is not approval':out('review/continue')[0]['request']['subtype']=='can_use_tool' and out('review/continue')[0]['request']['tool_use_id']=='call-r2' and only('review/then-deny')['reply']['decision']=='deny' and not effects('review/continue'),
      'Unchanged permission input can be approved, changed arguments never silently run':only('permission/unchanged-answer')['reply']=={'decision':'auto_approve'} and only('permission/changed-answer')['reply']['decision']=='deny',
      'No extra reply to an expired or cancelled response':not out('review/late') and not out('permission/late'),
      'Launch setting scope':only('launch/settings')['argv'][6:12]==['--model','example-model','--effort','low','--add-dir','./workspace'] and not effects('launch/duplicate') and not effects('launch/reject'),
      'A supplied initialization advertises no queue update':out('launch/supplied-init')[0]['capabilities']==[] and out('launch/supplied-init')[0]['cwd']=='/synthetic',
      'Idle session close uses only EOF, busy remains explicit':only('out/end_session')['channel']=='eof' and disp('close/busy')=='busy' and not effects('close/busy'),
      'Two waiting notifications never release either UUID':all(not r.get('boundary') and r['disposition']=='local' for r in entries.values() if r.get('received',{}).get('kind')=='waiting'),
      'Released next at idle uses one regular command':only('variant/2')==only('variant/0'),
      'Later and invalid options never start idle work':all(not effects('variant/'+str(i)) for i in [3,28,29]),
      'Idle priority now and send_now submit exactly one unchanged user input':all(entries['variant/'+str(i)]['received']['kind']=='steer' and exact_input('variant/'+str(i)) for i in [4,5]),
      'Host interrupt send-now is separate from scoped termination':entries['out/interrupt']['received']['kind']=='promoteByInterrupt' and not effects('out/interrupt'),
      'Child cancellation denied once, root separately allowed':only('permission/cancel')['reply']['decision']=='deny' and only('permission/allow')['reply']=={'decision':'allow'} and not effects('permission/late'),
      'Withdrawal carries the request ID':out('permission/withdrawn')[0]['request_id']==out('permission/expiring')[0]['request_id'] and not effects('permission/withdrawn-late'),
      'Question choice translated through denial text':only('question/answer')['reply']['decision']=='deny' and '"Color?"="Blue"' in only('question/answer')['reply']['reason'],
      'One scoped injection, no second use':only('opportunity/one')['reply']=={'injectSteps':[{'userMessage':'AB'}]} and not effects('opportunity/late'),
      'Scoped interrupt uses the current address once':not effects('interrupt/wrong') and only('interrupt/scoped')['reply']=={'terminationBehavior':'terminate'} and not effects('interrupt/expired'),
      'Stream ignores foreign owner and duplicate terminal':not out('stream/foreign') and not out('stream/duplicate'),
      'Deltas ordered, one failed terminal under the original ID':''.join(f.get('event',{}).get('delta',{}).get('text','') for k in ('stream/start','stream/delta') for f in out(k))=='AB' and [f['user_message_uuid'] for f in out('stream/error') if f['type']=='result' and f['is_error']]==[uid(5)],
      'Late question answer cannot settle a different tool call':disp('question/wrong-call')=='expired' and not effects('question/wrong-call') and 'Blue' not in only('question/wrong-answer')['reply'].get('reason',''),
      'Host hook input rewrites are never applied silently':only('review/mutation')['reply']['decision']=='deny',
      'Only an explicit interrupted result carries cancellation':out('interrupt/explicit-result')[0]['stop_reason']=='cancelled' and all('stop_reason' not in r for r in out('stream/error') if r['type']=='result'),
      'Disconnect closes stream framing once':sum(f.get('event',{}).get('type')=='message_stop' for f in out('recovery/disconnect'))==1 and sum(f.get('type')=='result' for f in out('recovery/disconnect'))==1,
      'Disconnect reports uncertainty without replay':out('recovery/disconnect')[-1]['is_error'] and 'uncertain' in out('recovery/disconnect')[-1]['result'] and not effects('recovery/late'),
      'Malformed callbacks cannot trigger response loops':all(disp('negative/'+str(i))=='invalid' and not out('negative/'+str(i)) and not effects('negative/'+str(i)) for i in (5,9)),
      'Negative preview count cannot claim a valid notice':disp('negative/10')=='invalid' and not effects('negative/10'),
      'Malformed and unrecognized are distinct':all(disp('negative/'+str(i))=='invalid' for i in [0,1,2,3,5,6,7,8]) and entries['negative/4']['received']['kind']=='unknown',
    }

def pretty(x):return '<pre>'+e(json.dumps(x,indent=2,ensure_ascii=False))+'</pre>'
def report(data):
    z=data['counts'];matched=z['fidelity'].get('literal body matched',0)+z['fidelity'].get('SDK body matched',0)+z['fidelity'].get('UI body matched',0);answered=z['fidelity'].get('SDK reply matched',0)
    s=[head('Desktop mock · offline evidence'),'''<style>td,th{text-align:left;padding:.45em;border-bottom:1px solid #ccd6d1;font-variant-numeric:tabular-nums}table{border-collapse:collapse;width:100%}select{max-width:100%;padding:.6em;background:white;border:1px solid #93aaa5;border-radius:.3em}summary span{font-size:.85rem;color:#804921}summary small{max-width:46%} .columns{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr));gap:.7rem}pre{max-height:35em;overflow:auto}h3{margin-bottom:.25rem}#count{min-width:5em}summary{overflow-wrap:anywhere}a{display:inline-block}details[hidden]{display:none}</style>''',
    '<small>DESKTOP 20.3155.2 · REAL TRANSLATOR AND DIRECT ADAPTER · <a href="offline.json">Offline JSON</a><a href="live.html">Earlier live runs</a></small>',
    f'''<aside><p><b>No AGY execution.</b> The mock supplied deterministic Desktop inputs. The actual binding journaled {z['journal']} entries. A recording sink captured {z['effects']} proposed effects including hook answers. The system trace of the isolated runner recorded one Bun execution, no child launch, network call or process signal. An isolated result is never native acceptance.</p></aside>
    <p><b>{matched} / 112</b> outbound bodies matched one installed SDK, UI or request-literal branch. The network probe uses a partial spread. Two peer operations have opaque spreads, and the blocked-call request passes through without a local body builder. <b>{answered} / 15</b> inbound replies matched installed SDK handlers with controlled host callbacks. Other evidence is limited to field names, shapes or open payloads. Unsupported results are gaps.</p>''',
    '<p>'+e(' · '.join(str(n)+' '+k for k,n in z['controls'].items()))+'</p>',
    f'''<h2>Send Now · {z['click_matches']} / {z['clicks']} conditional traces matched</h2>
    <p>Both local routes expose a renderer bridge. The CLI capability <code>update_queued_message_v1</code> chooses a different manager branch. With it, two held entries produce two notices, A next, B next, then update A now. Without it, enqueueing A now first flushes B next. A previous hand-built probe omitted B.</p>
    <p>Deferred inputs move to next individually. If the manager can still remove A locally it can re-enqueue it now. Otherwise the supplied negative cancellation branch tries the eligible IDs in order. The request list models manager enqueue calls. A removed item may never reach the transport.</p>
    <p>These tests supply a local active session, plain messages, an eligible lane, a controlled input stream and conditional branch results. C enters the supplied renderer list on the first post-click enqueue. A fresh selection sees C while the clicked snapshot does not. This does not exercise a concurrent manager write. The comparison checks the selected suffix, UUID order, message contents, priorities and notices. No actual UI, agent acceptance or uninterrupted steering is inferred.</p>''',
    '<details><summary>Installed functions and assumptions</summary><p>Renderer VA, nb, XF, is, r1 and YF, local bridge, manager Fme, fU, Vme, fL, promoteQueuedMessage, sendSteeredNow, noteCliInput and SDK requests run in memory. Host services and gate inputs are controlled. Full UI scheduling, feature flags, network delivery and late native arrivals remain outside scope.</p>'+pretty(data['source_sites'])+'</details>',
    '<h2>Offline behavior</h2><p>'+e(str(len(data['assertions'])-len(z['failed_assertions']))+' / '+str(len(data['assertions']))+' scoped assertions met.')+'</p><details><summary>Inspect assertions</summary>'+pretty(data['assertions'])+'</details>',
    '<p><strong>Source code</strong> ']
    s.insert(-1,'<details><summary>Historical fixture comparison</summary><p>Keys only. Historical coverage does not establish the current wire.</p>'+pretty(data['historical'])+'</details>')
    s.insert(4,'<h2>Reconcile the original 100 + 14</h2><p>The original numbers counted unmapped selected cases. The outbound group included 41 host features and 15 composed candidates. One request now projects to EOF under a specific condition. Another decodes as a separate Send Now intent. Only an ordinary scoped interrupt can use the termination callback. Of 14 inbound cases, 10 are host features. A registered pre-tool callback now has a conditional route. A supplied reply still does not prove native production.</p><details><summary>Before and after by direction</summary>'+pretty(data['breakdown'])+'</details><p><strong>Blocking evidence</strong> · The print reader has no per-message queue mutation or promotion acknowledgement. Child termination needs a matching open callback or separately verified task witness. A task progress record alone supplies neither. A fresh launch can select a model and effort, but a hot change requires a scoped native setter. Desktop registration, managed policy and MCP ownership must match before any bridge action.</p>')
    previous=data['breakdown']
    lines=['<div class="columns">']
    for lane,title in [('out','112 outgoing controls'),('in','15 incoming handlers')]:
        lines.append('<div><h3>'+title+'</h3><table><thead><tr><th>Measured route</th><th>All</th><th>Original gaps</th></tr></thead><tbody>')
        for k,v in sorted(previous[lane]['current_all'].items(),key=lambda pair:-pair[1]):
            lines.append('<tr><td>'+e(k)+'</td><td>'+str(v)+'</td><td>'+str(previous[lane]['reconciled_original'].get(k,0))+'</td></tr>')
        lines.append('</tbody></table></div>')
    lines.append('</div><p><a href="#desktop/controls/out/update_queued_message">Promotion</a><a href="#desktop/controls/out/interrupt">Interrupt</a><a href="#desktop/controls/out/stop_task">Child stop</a><a href="#desktop/controls/in/hook_callback">Hook callback</a><a href="#desktop/controls/in/can_use_tool">Questions</a><a href="#recovery/disconnect">Disconnect</a><a href="README.md">Methods</a></p>')
    s.insert(5,''.join(lines))
    for label,path in [('Route limits','drivers/agy/agy-operation-limits.policy.ts'),('Native hooks','drivers/agy/agy-direct-hooks.service.ts'),('Typed commands','stream/operation.types.ts'),('Callback projections','translators/desktop-operations.service.ts'),('Desktop encoder','translators/desktop-wire.policy.ts'),('Cases','translators/_desktop-cases.ts'),('Mock','stream/_desktop-mock.adapter.ts'),('Runner','drivers/agy/_desktop-offline.adapter.ts'),('Production adapter','drivers/agy/agy-direct.adapter.ts'),('Focused test','drivers/agy/desktop-offline.adapter.integration.test.ts')]:
        s.append('<a href="'+e('../../apps/pipe/src/'+str(path))+'">'+label+'</a>')
    s.append('</p><h2>Explore exchanges</h2><p>Open a row for the supplied value, exact JSON, actual decoded and received operation, isolation point and returned frames. Host-only items have a scope note. Direct hook inputs and stream errors are supplied examples.</p>')
    filters=sorted({x['status'] for x in data['rows']})
    s.append('<nav><input type="search" aria-label="Find" placeholder="Search names, IDs, outcomes or payloads"><select aria-label="View" id="group"><option value="">All groups</option>'+''.join(f'<option>{e(g)}</option>' for g in ['clicks','scenarios','outgoing','incoming','frames','system','nested','capabilities','routing','inventory'])+'</select><select aria-label="Evidence" id="evidence"><option value="">All evidence</option>'+''.join(f'<option>{e(g)}</option>' for g in sorted(z["fidelity"]))+'</select><select aria-label="Outcome" id="status"><option value="">All outcomes</option>'+''.join(f'<option>{e(g)}</option>' for g in filters+['reference matched','mismatch','scenario'])+'</select><small id="count"></small></nav>')
    def start(key,g,title,status,quality):
        s.append(f'<details data-group="{g}" data-status="{e(status)}" id="{e(key)}"><summary><code>{e(title)}</code><span>{e(status)}</span><small>{e(quality)}</small></summary>')
    for i,case in enumerate(data['clicks']):
        start('click-'+str(i),'clicks',case['label'],'reference matched' if case['reference_matched'] else 'mismatch','native steering unresolved')
        s.append('<p>'+e(case['outcome'])+'</p><div class="columns"><div><b>Installed decision</b>'+pretty(case['reference'])+'</div><div><b>Mock manager calls</b>'+pretty(case['manager'])+'<b>Transport candidates after local removal</b>'+pretty(case['observed'])+'</div></div>'+pretty(case['series'])+'</details>')
    for x in data['additional']:
        start(x['label'],'scenarios',x['label'],'scenario',x.get('disposition','supplied stimulus'))
        s.append(pretty(x)+'</details>')
    for row in data['rows']:
        g=row['group']
        if g=='controls':g='outgoing' if '/out/' in row['id'] else 'incoming'
        elif g not in ('frames','system','nested','capabilities','routing'):g='inventory'
        start(row['id'],g,row['name'],row['status'],row['direction']+' · '+row['fidelity'])
        s.append('<p><b>'+e(row['intent'])+'</b> · '+e(row['source_class'])+'</p><p>'+e(row['note'])+'</p><p>Source candidate · '+e(row['source_candidate'])+'</p><p><b>Still needed</b> '+e(row['needs'])+'</p><a href="operations.html#'+e(row['id'])+'">Mapping</a><a href="'+e(row['source'])+'">Desktop evidence</a>')
        if row['expected']:s.append('<h3>Independent reference</h3>'+pretty(row['expected']))
        for t in row['trials']:s.append('<h3>'+e(t.get('label','Supplied example'))+'</h3>'+pretty(t))
        s.append('</details>')
    s.append('''<script>
    const q=document.querySelector('input'),g=document.getElementById('group'),s=document.getElementById('status'),ev=document.getElementById('evidence'),rows=[...document.querySelectorAll('details[data-group]')];
    function filter(){let n=0;for(let r of rows){r.hidden=(ev.value&&!r.querySelector('summary small').textContent.includes(ev.value))||(g.value&&r.dataset.group!==g.value)||(s.value&&r.dataset.status!==s.value)||!(r.id+' '+r.textContent).toLowerCase().includes(q.value.toLowerCase());if(!r.hidden)n++}document.getElementById('count').textContent=n+' / '+rows.length}
    function jump(){const r=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(r?.tagName==='DETAILS'){q.value=g.value=s.value=ev.value='';filter();r.open=true;r.scrollIntoView()}}
    q.oninput=g.onchange=s.onchange=ev.onchange=filter;onhashchange=jump;filter();jump()</script></main></body></html>''')
    (here/'offline.json').write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n')
    (here/'offline.html').write_text(''.join(s))
    print(z)
    verify_links()
    require(not z['failed_assertions'] and 'mismatch' not in z['fidelity'] and z['clicks']==z['click_matches'],'offline mismatch, see report')
def verify_links():
    from urllib.parse import urlsplit,unquote
    from html.parser import HTMLParser
    class Links(HTMLParser):
        def __init__(self):super().__init__();self.anchors=[];self.hrefs=[]
        def handle_starttag(self,tag,attrs):
            d=dict(attrs)
            if 'id' in d:self.anchors.append(d['id'])
            if 'href' in d:self.hrefs.append(d['href'])
    @lru_cache
    def parsed(p):
        v=Links();v.feed(p.read_text());return v
    page=parsed(here/'offline.html')
    require(len(page.anchors)==len(set(page.anchors)),'duplicate HTML anchor')
    for url in page.hrefs:
        target=urlsplit(url)
        require(target.scheme in ('','file'),'external reference')
        path=here/unquote(target.path or 'offline.html')
        require(path.exists(),'missing file '+url)
        if target.fragment:require(unquote(target.fragment) in parsed(path).anchors,'missing section '+url)
    require({'offline.html','offline.json'}<=set(parsed(here/'index.html').hrefs),'missing index link')
    print(len(page.hrefs),'local links verified')
if __name__=='__main__':
    report(reduce(Path(sys.argv[1])) if len(sys.argv)>1 else run())
