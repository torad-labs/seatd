"""Separate classifier, SDK declarations and callback evidence from ordinary messages."""
import re

def expand(d,source,manager,at,match,record,S,M,A):
 def listed(blob,prefix):
  pos=blob.index(prefix.encode())
  return {m[0].decode():pos+m.start() for m in re.finditer(rb'[A-Za-z_0-9]+',blob[pos:blob.index(b'"',pos)])}
 def by(section,name):
  return next(r for r in d[section] if r['name']==name)
 def add_fields(r,keys):
  r['fields']=sorted(set(r['fields'])|set(keys.split()))
 def attach(r,offsets,kind='field read'):
  r['sites'] += [at(bundle,pos,kind) for bundle,pos in offsets]
 user=by('frames','user')
 add_fields(user,'send_now quick_reply')
 user['values']={'priority':['later','next','now']}
 attach(user,[(M,1604313),(M,1633651),(M,1634215),(M,1639860),(M,1640005)],'scheduling or handoff')
 user['notes']='A holdable nextStep steer can remain in Desktop. atOnce sets send_now on the user object before enqueueCliInput. The ordinary SDK prompt route serializes the object or a spread copy and writes it. Conditional static propagation only. Spares, holds, remote, abort and custom launch routes can differ. This does not confirm receipt.'
 attach(user,[(M,1603902),(M,1560691),(M,1607635),(M,1608781),(M,3390723),(M,2158463),(M,2159224),(M,807682),(M,808044),(S,307922),(S,250476),(S,309071)],'user stream path')
 waiting=by('controls','set_message_waiting')
 waiting['notes']='Waiting state or preview, separate from submission. Quick-reply mode can include messages with uuid, text and image_count. The held branch returns before input enqueue. Desktop can also clear the waiting state.'
 add_fields(waiting,'messages[].uuid messages[].text messages[].image_count')
 attach(waiting,[(M,1558998),(M,1607432),(M,1607506),(M,1625544)],'held preview')
 flow=by('flow','Send Now')
 flow['notes']='Separate a newly arriving user.send_now from priority now, a pending preview via set_message_waiting, an update_queued_message request against an existing UUID, and interrupt.send_now. A held or locally buffered copy can still belong only to Desktop.'
 attach(flow,[(M,1558998),(M,1560691),(M,1606518),(M,1607432),(M,1607635),(M,1608781)],'steer choice')
 flow['notes']+=' Renderer group path selects eligible steer and queued entries, passes a sentTogether suffix and can join deferred IDs with priority next before asking for priority now. The button can act on a group.'
 for part,pos in [('c4324c043',458),('c39f31ec0',178086),('c39f31ec0',180196),('cf74bc599',313059),('cce09bf6c',1533249),('c73198ea4',12463),('c73198ea4',14096),('c73198ea4',14439)]:flow['sites'].append(at(part,pos,'renderer batch path'))
 update=by('controls','update_queued_message')
 add_fields(update,'before_message_uuid')
 update['values']={'priority':['next','now'],'outcome':['applied','too_late']}
 update['notes']='The renderer can join deferred IDs with priority next and before_message_uuid null, then try priority now. One delivering result can cover a renderer group. Values shown are partial.'
 attach(update,[('c73198ea4',11948),('c73198ea4',14096),('c77dd620d',69471)],'conditional renderer request')
 update['values']['outcome'].append('already')
 update['notes']+=' Reorder-only calls can supply before_message_uuid without priority and accept already. The local bridge translates priority requests into host methods. A local applied can mean a deferred reorder or a user frame enqueued with priority next. The alternative direct renderer transport constructs a control.'
 attach(update,[('cce09bf6c',277565),('cef1e6037',39501),('mainView.js',192645),('mainView.js',192861),('eph8iao9',104072),('eph8iao9',104464),(M,1632372),(M,1633651),(M,1634215),(M,1636333)],'local or reorder route')
 flow['notes']+=' Local updateQueued dispatches next to promoteQueuedMessage and now to sendSteeredNow. The latter can flush eligible held messages as a group before the read-now request. A successful host call alone does not prove work began.'
 attach(flow,[('cef1e6037',39501),(M,1632372),(M,1636859),(M,1637543),(M,1295767),(M,1637802)],'local batch handoff')
 sdk_hooks=listed(source,'PreToolUse.PostToolUse.')
 classified=listed(manager,'PreToolUse.PostToolUse.')
 hooks={r['name']:r for r in d['hooks']}
 for name,pos in sdk_hooks.items():
  r=hooks.setdefault(name,record(name,'SDK declaration','Hook event name from the SDK. Individual callback registration depends on the host and active hook set.',[]))
  r['sites'].insert(0,at(S,pos,'SDK hook list'))
  r['evidence']='SDK event name'
  if name in classified:r['sites'].append(at(M,classified[name],'hook classifier'))
 d['hooks']=list(hooks.values())
 builtins=listed(source,'Agent.Artifact.')
 sdk_tools={x:record(x,'SDK declaration','Built-in tool name. Effective availability and input shape depend on the active tool set.',[at(S,pos,'SDK tool list')]) for x,pos in builtins.items()}
 for m in re.compile(rb'(\w+):"(\w+)"').finditer(source,max(builtins.values()),min(sdk_hooks.values())):
  x,canonical=m[1].decode(),m[2].decode()
  if canonical not in sdk_tools:continue
  r=sdk_tools[canonical];r.setdefault('values',{'aliases':[]})['aliases'].append(x);r['sites'].append(at(S,m.start(),'alias'))
 d['builtins']=list(sdk_tools.values())
 for name,route in [('agent_metadata','local agent metadata reader'),('initialization_status','Desktop initialization or SSH state'),('session_updated','Desktop queue notification'),('env_manager_log','environment manager or remote log')]:
  r=by('frames',name);d['frames'].remove(r);r.update(direction='separate route',description='Reference in '+route+'. Local CLI frame delivery unresolved.')
  d['routing'].append(r)
 d['system'].remove(by('system','system/turn_handoff'))
 d['routing'].append(record('turn_handoff','renderer · incoming','The renderer recognizes request.subtype here. No local SDK handler was established.',[match('c5da7eb42','"turn_handoff"','renderer comparison')]))
 for method in ['readCloudSessions','logHostEvents','dictate']:
  d['routing'].append(record(method,'SDK helper','Accepts a supplied request object and returns its response. The method name does not establish a literal wire subtype.',[match(S,'async '+method+'(','pass-through')],open_fields=True))
 for n,p in listed(manager,'init.status.api_retry.').items():
  x='system/'+n;site=at(M,p,'session classifier')
  if not any(r['name']==x for r in d['system']):
   d['system'].append(record(x,'candidate','Listed in the session classifier. Specific receive logic and emission unresolved.',[site],evidence='classifier only',open_fields=True))
  else:by('system',x)['sites'].append(site)
 for x,key,values in [
 ('result','subtype',['success','error_during_execution','error_max_turns','error_max_budget_usd','error_max_structured_output_retries']),
 ('system/status','status',['requesting','compacting',None]),
 ('system/session_state_changed','state',['idle','running','requires_action']),
 ('system/task_notification','status',['completed','failed','stopped']),
 ('system/task_updated','patch.status',['pending','running','completed','failed','killed','paused'])]:
  r=by('system' if '/' in x else 'frames',x);r['values']={key:values};add_fields(r,key)
  r['notes']='Values from the Desktop classifier. Additional values can reach its fallback.'
  attach(r,[(M,manager.index(('"'+values[0]+'"').encode(),2675388)),(M,2676900)],'classification')
 result=by('frames','result');add_fields(result,'total_cost_usd num_turns duration_ms duration_api_ms')
 attach(result,[(A,625190),(A,625704)])
 echo=next(r for r in d['frames'] if r['name']=='user' and r['direction']!='Desktop → CLI')
 add_fields(echo,'isReplay isMeta');attach(echo,[(M,496620),(M,2694096)])
 specific={'message_start':'message','message_delta':'delta usage','message_stop':'','content_block_start':'index content_block','content_block_delta':'index delta','content_block_stop':'index','text_delta':'text','input_json_delta':'partial_json','thinking_delta':'thinking','signature_delta':'signature','citations_delta':'citation','text':'text','thinking':'thinking signature','redacted_thinking':'data','tool_use':'id name input','tool_result':'content tool_use_id is_error','server_tool_use':'id name input','image':'source','document':'source'}
 for r in d['nested']:
  r['fields']=[x for x in r['fields'] if x in ('type '+specific[r['name']]).split()]
 for name,keys in [('initialize','commands models agents account available_output_styles output_style claude_code_version pid user_output_styles_dir hook_on_failure_supported hooks_applied managed_settings_applied settings_applied disallowed_tools_applied additional_directories_applied mcp_servers_applied plugins_applied code_running_mcp_tools_applied'),('interrupt','still_queued cancelled cancelled_loop_wakeups send_now'),('update_queued_message','outcome'),('cancel_async_message','cancelled'),('get_binary_version','version'),('background_tasks','backgrounded'),('set_permission_mode','mode'),('generate_session_title','title'),('mcp_status','mcpServers'),('remote_control','bridge_session_id'),('can_use_tool','behavior updatedInput updatedPermissions message toolUseID'),('elicitation','action'),('mcp_message','mcp_response')]:
  r=next(r for r in d['controls'] if r['name']==name and (name!='mcp_message' or r['direction']=='CLI → Desktop'))
  r['response']={'conditionalKeys':keys.split()}
  if name=='initialize':
   attach(r,[(M,323720),(M,539829),(M,540334),(S,307005),(S,294326)],'initialize reply or claim merge')
   r['notes']='code_running_mcp_tools_applied is visible at claim merge. Separate outer pending arrays from the nested success body.'
  if name=='can_use_tool':
   r['values']={'behavior':['allow','deny']}
   attach(r,[(A,178798),(A,178940),(A,375819),(M,1055300)],'permission broker or decision')
   r['notes']='Allow can include updatedInput and updatedPermissions. Deny can include message. The host may defer a decision. Preserve toolUseID casing on reply.'
 for r in d['controls']:
  if 'unresolved for this entry' not in r.get('reply',''):continue
  x=r['name'];i=source.find(('.request({subtype:"'+x+'"').encode())
  if i<0:continue
  before=source[i-19:i]
  if x=='generate_session_title':r['reply']='Read title from the success body.'
  elif x=='read_file':r['reply']='The SDK returns the response and catches failure as null.'
  elif x=='set_mcp_permission_mode_override':r['reply']='The SDK returns the response and substitutes an empty object when absent.'
  elif before.endswith(b'await this') and (b'(await this' in before or b'=await this' in before):
   r['reply']='The SDK reads or forwards the success body. Inner fields remain open. Correlate errors by request_id.'
  elif before.endswith(b'await this'):
   r['reply']='The SDK waits for the control response without reading a success body here. Correlate errors by request_id.'
