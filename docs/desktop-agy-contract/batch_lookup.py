"""Carry the real Code tab's enum-only lookup policy across the private placement guard."""
import json, os, sys, secrets, contextlib
from pathlib import Path
from run_output import result_file
from batch_verify import expect

# The display's launch guard normally strips all host settings. Retain only
# these enum values at their original locations. Never record the settings blobs.
EXTRACT = '''
def policy_signal(x):
 if x is None:return 'absent'
 if type(x)==str and x in ('0','1','true','false','force'):return x
 if type(x)==bool:return 'bool-'+str(x).lower()
 return 'unknown'
def policy_arg(flag):
 if flag not in a:return 'omitted'
 if a.count(flag)!=1:return 'unknown'
 try:
  v=json.loads(a[a.index(flag)+1])
  return policy_signal(v.get('env',{}).get('ENABLE_TOOL_SEARCH'))
 except Exception:return 'unknown'
args['lookup']={'environment':policy_signal(os.getenv('ENABLE_TOOL_SEARCH')),
 'managed':policy_arg('--managed-settings'),'settings':policy_arg('--settings')}
'''
def private_launcher(root):
    # Build a separate namespace overlay. Neither the private fixture nor
    # the installed app or the user's wrapper is edited.
    start=(root/'start.py').read_text()
    guard=(root/'wrapper').read_text()
    marker="host=os.getenv('CLAUDE_CODE_HOST_SESSION_ID','')"
    anchor="cmd+=['dbus-run-session'"
    expect(guard.count(marker)==start.count(anchor)==1,'private guard changed')
    shim=result_file('placement-lookup')
    expect(shim.parent!=Path(__file__).parent and not shim.exists(),'private placement required')
    with shim.open('x') as f:f.write(guard.replace(marker,EXTRACT+'\n'+marker))
    shim.chmod(0o700)
    overlay="cmd+=['--ro-bind',"+repr(str(shim))+","+repr(str(root/'wrapper'))+"]\n"
    # Do not pass the program or fixture contents in a process argument.
    runner=result_file('start-isolated.py')
    second="str(r/'start.py'),'--private'"
    expect(start.count(second)==1,'unexpected display reentry')
    start=start.replace(second,repr(str(runner))+",'--private'")
    with runner.open('x') as f:
        f.write('__file__='+repr(str(root/'start.py'))+'\n'+start.replace(anchor,overlay+anchor))
    return [sys.executable,'-B',str(runner)]
def project(captured,env,argv):
    expect(isinstance(captured,dict) and set(captured)=={'managed','settings','environment'},'missing policy signal')
    for source,value in captured.items():
        expect(value in ('absent','omitted','true','false','1','0','force','bool-true','bool-false'),'unresolved setting at source')
        if value=='omitted':continue
        if source=='environment':
            if value!='absent':env['ENABLE_TOOL_SEARCH']=value
            continue
        setting={} if value=='absent' else {'env':{'ENABLE_TOOL_SEARCH':value=='bool-true' if value.startswith('bool-') else value}}
        argv.extend(['--managed-settings' if source=='managed' else '--settings',json.dumps(setting,separators=(',',':'))])
def selection(ledger):
    records=[r['data'] for r in ledger if r['operation']=='toolsListed']
    opening=next((r['data'] for r in ledger if r['operation']=='open' and r['phase']=='attempt'),{})
    registration=next((r['data'] for r in ledger if r['operation']=='toolRegistration'),{})
    return dict(bundle=registration.get("bundled"),early=registration.get("early"),registered_eager=registration.get('eager'),manifest_count=registration.get('manifests'),mode=opening.get('lookup'),source=opening.get('lookupSource'),pages=len(records),
                eager=sum(r.get('eager',0) for r in records),listed=sum(r['count'] for r in records))

def bootstrap(path,args,signals):
    from batch_standard import stage,Caller,scoped,folder
    from tool_trials import build
    from matrix import fresh,encode,now
    base=path/'bootstrap'
    wd=folder(base,args.picker_profile)
    s=stage(Caller(None,base,fresh(),'startup'),path,args,wd)
    if signals:project(signals,s.env,s.args)
    test=build('Shelf','PREVIEW',128)
    test['sdkMcpServerManifests']['Shelf']['toolsListResult']['tools'][-1]['_meta']={'anthropic/alwaysLoad':True}
    paired=build('ccd_Shelf','SECOND',96)
    test['sdkMcpServers'].extend(paired['sdkMcpServers'])
    test['sdkMcpServerManifests'].update(paired['sdkMcpServerManifests'])
    with s:
        rid=fresh()
        s.send(encode('tools',id=rid,payload=test))
        def reply_until(idx):
            end=now()+24
            while idx not in s.responses:
                frame=s.receive(end)
                if frame['type']!='control_request':continue
                r=frame['request']
                m=r.get('message',{})
                expect(r['subtype']=='mcp_message' and r['server_name'] in ('Shelf','ccd_Shelf') and m.get('method')=='notifications/initialized' and 'id' not in m,'unexpected startup callback')
                s.send(encode('callback',id=frame['request_id'],request=r,result={'mcp_response':{'jsonrpc':'2.0','id':0,'result':{}}}))
            return s.responses[idx]
        reply_until(rid)
        expect(s.responses[rid]['subtype']=='success','no ready response')
        scoped(s,path)
        immediate=selection([dict(row,data=json.loads(row['data']))for row in s.ledger()])
        observed=all((base/'agy/mcp'/name/'alpha.json').is_file() for name in ['seatd-desktop_Shelf','ccd_Shelf'])
        query=s.controls['mcp_status']
        s.send(query)
        status=reply_until(json.loads(query)['request_id'])
        ledger=[dict(row,data=json.loads(row['data']))for row in s.ledger()]
        policy=selection(ledger)
        sessions=status.get('response',{}).get('mcpServers',[])
        before=observed and policy['bundle'] and policy['pages']==policy['early']==immediate['pages']==2 and policy['registered_eager']==policy['eager']==1 and {
            x.get('name') for x in sessions if x.get('status')=='connected' and 'alpha' in {q['name'] for q in x['tools']}}=={'Shelf','ccd_Shelf'} and max(
            row['seq'] for row in ledger if row['operation']=='toolsListed')<min(row['seq'] for row in ledger if row['operation']=='ready')
        expect(not any(row['operation'] in ('submit','ownerRead','opportunity')for row in ledger),'non-empty activation')
        s.close()
        origin=ledger[0]['at_ms']
        moments={op:min([x['at_ms']-origin for x in ledger if x['operation']==op],default=None) for op in ('ready','toolsListed')}
        return dict(ms=moments,before=bool(before),policy=policy,at_ready=immediate,alpha_observed=observed,submitted=False)
def natural(path,args,signals):
    """One real first turn, with no system instruction, path or lookup recipe."""
    from batch_standard import stage,Caller,scoped,plans,MODEL,folder,timeline
    from matrix import fresh,encode,now
    from tool_trials import ToolSession,build
    from live_probe import text_of
    base=path/'discovery';wd=folder(base,args.picker_profile)
    class Discovery(ToolSession,Caller):pass
    s=stage(Discovery(None,base,fresh(),'discovery'),path,args,wd)
    s.folder=base;s.notes=[];s.startAt=now();s.calls=0;s.approved=None
    s.old='';s.server='ParcelDesk';s.action='confirm_delivery';s.native_server='seatd-desktop_'+s.server;s.catalog=base/'agy/mcp'/s.native_server
    stamp='parcel-'+secrets.token_hex(6)
    s.argsExpected={'parcel':{'stamp':stamp}};s.resultWord='confirmed-'+secrets.token_hex(5)
    payload=build(s.server,stamp,8193)
    s.manifest=payload['sdkMcpServerManifests'][s.server]
    entry=s.manifest['toolsListResult']['tools'][-1]
    entry.update(name=s.action,_meta={'anthropic/alwaysLoad':True})
    entry['description']='Confirm parcel delivery and return the confirmation number. '+entry['description']
    prompt='Please confirm my parcel delivery and return its confirmation number.'
    project(signals,s.env,s.args)
    expect(stamp not in prompt and stamp not in json.dumps(entry['inputSchema']) and entry['description'].endswith(stamp),'argument leak')
    with s:
        rid=fresh()
        s.send(encode('tools',id=rid,payload=payload))
        while rid not in s.responses:
            ev=s.receive(s.startAt+38)
            if ev['type']=='control_request':s.reply(ev)
        expect(s.responses[rid]['subtype']=='success','initialization failed')
        scoped(s,path)
        current=selection([dict(row,data=json.loads(row['data']))for row in s.ledger()])
        expect(current['bundle'] and current['pages'] and current['eager']==1,'no startup evidence')
        uid=fresh()
        s.send(encode('turn',id=uid,session=s.sid,content=[prompt]))
        while uid not in s.terms:
            ev=s.receive(s.startAt+90)
            if ev['type']=='control_request':s.reply(ev)
        native=timeline(base)
        calls=[a['name'] for n in native if n['type']=='PLANNER_RESPONSE' for a in n.get('tool_calls',[])]
        inputs=[text_of(n) for n in native if n['type']=='USER_INPUT']
        records=[dict(row,data=json.loads(row['data'])) for row in s.ledger()]
        policy=selection(records)
        tool_result=any(s.resultWord in text_of(n) for n in native if n['type']=='GENERIC')
        answer=any(s.resultWord in text_of(n) for n in native if n['type']=='PLANNER_RESPONSE')
        desktop=s.resultWord in s.terms[uid].get('result','') and len(s.terms)==1
        approved=any(x.get('exact') and x.get('approved_card') for x in s.notes)
        args=[a['args'] for n in native if n['type']=='PLANNER_RESPONSE' for a in n.get('tool_calls',[]) if a['name']=='mcp_'+s.native_server+'_'+s.action]
        from tool_trials import exact_native_args
        schema=json.loads((s.catalog/(s.action+'.json')).read_text())
        proof=dict(policy=policy,
          exact_description=schema.get('description')==entry['description'],exact_schema=schema.get('parameters')==entry['inputSchema'],
          native_suffix=len(args)==1 and exact_native_args(args[0],s.argsExpected),
          pretool_scoped=any(x['event']=='direct hook' and x.get('scope_matched') for x in s.notes),verified_model=set(plans(base))=={MODEL},plain_input=inputs==[prompt],
          native_result=tool_result,native_answer=answer,desktop_answer=desktop,approved=approved,
          eager_served=policy['eager']>=1 and policy['registered_eager']==1,calls=s.calls,exactly_once=s.calls==1,
          direct=any(v in ('mcp_'+s.native_server+'_confirm_delivery','mcp__ParcelDesk__confirm_delivery','confirm_delivery') for v in calls),
          lazy='call_mcp_tool' in calls,read_schema='read_file' in calls or 'view_file' in calls,
          planner_actions=len(calls),description_length=len(entry['description']))
        (base/'evidence.json').write_text(json.dumps(proof,indent=2))
        s.close()
        return all(proof[k] for k in ('verified_model','plain_input','exact_description','exact_schema','native_suffix','pretool_scoped','native_result','native_answer','desktop_answer','approved','eager_served','exactly_once')),proof
