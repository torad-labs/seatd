from inspect_sources import *
import re,sys
def alljs():
 for f in ['app.asar','ion-dist.asar']:
  for k,o,s in members(base/f):
   if k.endswith(('.js','.mjs','.cjs')): yield f,k,o,s
from collections import defaultdict
import html
here=Path(__file__).resolve().parent
seat=here.parents[1]/'fixtures/desktop-cli-protocol/desktop-requests.json'
sdk='index.chunk-ojsprf27.js'
mgr='index.chunk-m27u34zt.js'
def save(name,obj):
 (here/name).write_text(json.dumps(obj,indent=2,ensure_ascii=False)+'\n')
def digest(p):
 return hashlib.file_digest(p.open('rb'),'sha256').hexdigest()
def loc(f,k,pos,kind):
 return dict(archive=f,member=k,offset=pos,kind=kind)
def obj(s,pos):
 # Only top-level keys and conditional object spreads in a literal. Skip values.
 parts=[]; st=pos+1; depth=0
 for m in re.compile(rb'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[][(){} ,])''').finditer(s,st,pos+9000):
  c=m[0][:1]
  if c in b'[{(':depth+=1
  if c in b']})':depth-=1
  if depth<0 or (c==b',' and depth==0):
   parts.append(s[st:m.start()]);st=m.end()
   if depth<0:break
 keys=set();spread=False
 for a in parts:
  if a.startswith(b'...'):
   p=a.find(b'{')
   if p>=0 and (a[p-2:p]==b'&&' or p==3):
    ks,unk=obj(a,p);keys.update(ks);spread|=unk
   else:spread=True
  else:
   m=re.match(rb'([\w$]+)(?:$|:)',a)
   if m:keys.add(m[1].decode())
 return sorted(keys-{'subtype'}),spread
def desktop():
 version=json.loads(next(s for k,o,s in members(base/'app.asar') if k=='package.json'))['version']
 assert version=='20.3155.2'
 pins={'app.asar':'8ea4efa264c15b0ef35dcc16a95bc3f77c5f29e5a2a4d0cb7e174967baa4b63a','ion-dist.asar':'a8a0e1d8cf8704c778ba59615a41fe8c000df180530e9f3e19828da3d78594ff'}
 for f in pins:assert digest(base/f)==pins[f],f
 direct=set();lits=defaultdict(list); js={};files=defaultdict(int)
 for f,k,o,s in alljs():
  files[f]+=1;js[k]=s
  for m in re.finditer(rb'\{subtype:"([\w-]+)"',s):
   name=m[1].decode();p=m.start(); call=s[p-9:p]==b'.request('
   if call:direct.add(name)
   keys,spread=obj(s,p)
   lits[name].append(dict(**loc(f,k,p,'request call' if call else 'object literal'),keys=keys,spread=spread))
 extra='add_directory detach_tool_host fork_conversation get_workspace_diff host_sleep_notice initialize list_directory mcp_app_servers mcp_call mcp_message prefetch_attachments remote_tools_announce set_account_disabled_plugins start_shell_task ui_attach ui_client_fault ui_client_module ui_client_press ui_close ui_detach ui_focus ui_input ui_message ui_pane_focus ui_pane_show ui_panes ui_press ui_prompt_edit ui_render ui_scroll ui_select'.split()
 named=['offer_browser_host','detach_browser_host']
 assert set(extra)<=lits.keys()
 rows=[]
 def point(part,token,kind='call path'):
  k=next(k for k in js if part in k and k.startswith('.vite/build/'))
  return loc('app.asar',k,js[k].index(token.encode()),kind)
 for x in sorted(direct|set(extra+named)):
  sites=lits[x]
  if x in named:sites=[point('fbdfcfy0','"'+x+'"','name passed to helper')]
  if x=='initialize':sites=[v for v in sites if 'hooks' in v['keys']];sites.append(point(sdk,'this.request(r)}f'))
  if x=='update_queued_message':sites.extend([point('o0kx','updateQueuedMessage(t,{priority:'),point(mgr,'async askReadNow'),point(mgr,'update_queued_message_v1','feature gate')])
  keys=sorted(set(k for v in sites for k in v.get('keys',[]))|({'priority'} if x=='update_queued_message' else set()))
  cls='SDK builder' if x=='initialize' else 'named helper' if x in named else 'request call' if x in direct else 'constructed payload'
  rows.append(dict(name=x,direction='Desktop → CLI',evidence=cls,fields=keys,open_fields=any(v.get('spread') for v in sites),sites=sites))
 k='.vite/build/'+sdk;s=js[k]
 ms=list(re.compile(rb'e.request.subtype==="(\w+)"').finditer(s,273240,280240))
 for j,m in enumerate(ms):
  x=m[1].decode(); a=s[m.end():ms[j+1].start() if j+1<len(ms) else 280240]
  pat=rb'e.request\.(\w+)' if x not in ['mcp_message','elicitation'] else rb'[tn]\.(\w+)'
  keys=sorted({t.decode() for t in re.findall(pat,a)}-{'subtype','onmessage'})
  rows.append(dict(name=x,direction='CLI → Desktop',evidence='SDK receive branch',fields=keys,open_fields=x.startswith('ui_'),sites=[loc('app.asar',k,m.start(),'handler')]))
 old=json.loads(seat.read_text());prev=set(old['requests']+old['named_by_variable_requests']);now={r['name'] for r in rows if r['direction'].startswith('D')}
 return extend(js,dict(version=version,stage='First pass · CLI comparison, launch, replies, events and conditional routing pending',archives={f:dict(sha256=pins[f],scripts=n) for f,n in files.items()},counts=dict(literal_request_names=len(direct),outgoing=len(now),handlers=len(ms)),previous=dict(version=old['desktop_version'],added=sorted(now-prev),missing=sorted(prev-now)),controls=rows))
import viewer
D='Desktop → CLI'
C='CLI → Desktop'
S='ojsprf27';M='m27u34zt';A='c8ac6vtb';H='cd9rah4i';L='jj8okn82'
def extend(js,d):
 docs={k:v for k,v in js.items() if k.startswith(('.vite/build/','assets/v1/'))}
 def at(part,offset,kind='implementation'):
  k=next(k for k in docs if part in k)
  assert offset<len(docs[k])
  return loc('app.asar' if k.startswith('.vite/') else 'ion-dist.asar',k,offset,kind)
 def match(part,needle,kind='implementation'):
  k=next(k for k in docs if part in k)
  return at(k,docs[k].index(needle.encode()),kind)
 def record(x,dir,desc,sites,fields='',**kw):
  return dict(name=x,direction=dir,description=desc,sites=sites,fields=fields.split(),**kw)
 old=json.loads((here/'baseline-names.json').read_text())
 d['stage']='Desktop-only static audit · installed package and embedded SDK 0.3.358'
 d['source']='/usr/lib/claude-desktop/resources/'
 d['scope']='Zero-based bytes in uncompressed members. Fields combine variants and conditional keys. Unknown spreads are open. SDK and renderer evidence alone does not establish local Code-tab execution. No runtime sample or peer compliance assumed.'
 d['sdk']={'version':'0.3.358','site':at(S,342337)}
 d['flow']=[
 record('launch','Desktop → child','SDK builds argv, environment and cwd, then uses a local or custom spawn and separate stdin and stdout. Preserve newline framing, UTF-8 JSON and stderr separation. Remote attach, SSH and cloud routes have distinct gates. Wrapper policy classes below do not mean every flag is sent.',[at(S,233980),at(S,238224),at(M,1056556),at('hsidchvg',5366,'attach alternative')]),
 record('handshake',D,'Write the first initialize before dependent prompts. Launch fields may move between argv and initialization. Missing confirmation of supplied settings, disallowedTools, additionalDirectories or managedSettings ends the session. mcp_servers_applied must be boolean when requested. False warns on first initialize. Unapplied plugins warn. Blocking hooks require hook_on_failure_supported and checks on hooks_applied. Reinitialization can follow.',[at(S,280504),at(S,281240),at(S,281847),at(S,283396),at(S,284112),at(S,300954)]),
 record('correlation','both','Use request_id on control_request. A control_response nests the same request_id in response. Distinguish this ID from user uuid, command_uuid, session_id, tool_use_id, callback_id and inner MCP id. Abort before writing rejects locally. After writing it also attempts control_cancel_request. The receiver aborts by ID. Duplicate in-flight deliveries are skipped. A closed query rejects pending work.',[at(S,267385),at(S,271600),at(S,272765),at(S,298571),at(S,299211),at(S,312103)]),
 record('Send Now',D,'Check active query, queue ownership, pending echo, held or queued cycle, Stop claims and result-discard window first. With update_queued_message_v1 and eligible local routing, flush held input and ask for priority now on the existing message_uuid. applied succeeds. If write lifecycle is unknown, retry after queued. too_late can decline. Fallback can remove a held or locally buffered copy. For a CLI-owned message require cancelAsyncMessage success and recheck the session, then assign a fresh UUID, migrate references and enqueue at priority now or park for result drain. The SDK also exposes interrupt with send_now and optional message_uuid. These paths are distinct.',[at(M,1621429),at(M,1636390),at(M,1637870),at(M,1639150),at(M,1639840),at(M,1640630),at('o0kx',34993),at(S,290352),at(A,59114)]),
 record('Stop',D,'Interrupt the active turn. For queued withdrawal Desktop requests cancel_queued and uses the cancelled IDs to release claims. still_queued and cancelled_loop_wakeups are separate. A tool task has stop_task. A pending host request has control_cancel_request. Host shutdown can issue end_session with reason host_closing.',[at(M,597959),at(S,289768),at(S,290259),at(S,250780),at(M,254774)]),
 record('turn boundary',C,'Handle command_lifecycle by command_uuid. A user echo, step or block stop does not prove completion. SDK flushes transcript mirroring on result. With bidirectional needs it can await session_state_changed idle, clear the ceiling for requires_action, or end at a configured ceiling. sdk_host_only state is consumed internally. Single-turn mode can close stdin. Keep process exit, resume failure, model-less turn and session stop distinct.',[at('k87yg',11739),at(M,3483940),at(S,268335),at(S,269330),at(S,309071)]),
 record('permission and dialog delivery',C,'Callback routing checks allowedControlRequests. A handler can suppress a response. Initialize can redeliver pending permissions and dialogs. The SDK clears selected transient restrictions and call_token before reprocessing a pending permission. It recognizes pending_elicitation_requests, but this branch only invokes the other two delivery loops. Preserve prompt identity across reconnect.',[at(S,272955),at(S,298080),at(S,299735),at(M,1055300)]),
 record('MCP exchange','both','Route JSON-RPC using server_name and message.id inside the control ID. Desktop can capture initialize and tools/list before the outer initialize, with notifications/initialized and invalidation on notifications/tools/list_changed. Match server replies to pending inner IDs. Outbound unsolicited traffic uses a fresh outer request. Server removal rejects pending work. Re-adding may be needed to change timeout, disableAutoBackground or connectorId.',[at(S,256984),at(S,280720),at(S,287248),at(S,305765),at(S,310530),at(S,311541)]),
 record('hook registration','both','hooks maps event names to matcher lists. Allocate hook_<n> IDs, invoke the matched callback with input and tool_use_id, and return its hook-specific result. Distinguish hook callbacks from hook progress notifications.',[at(S,284565),at(S,276340),at(M,1056750)],'matcher hookCallbackIds timeout onFailure contextOnly replacedByFrame observesOnly judgesSaves whenUnanswered')]
 rows=d['controls']
 rows.append(dict(name='ask_about_blocked_call',direction=D,fields=[],open_fields=True,evidence='forwarded by switch',sites=[at(M,254911,'switch'),match(M,'i&&await i.request(r))?.response','forward')]))
 # The UI helpers put routing functions beside a nested wire object.
 for r in rows:
  x=r['name']
  if x=='stop_task':
   r['fields']=sorted(set(r['fields'])|{'by_person','sends_waiting'})
   r['sites'].extend([at(M,254788,'special waiting side chat'),at(M,255809,'person flag on manager stop'),at(M,3078745,'low memory producer')])
   r['condition']='SDK accepts task_id alone. The local manager adds by_person true for a normal click. A waiting side chat can take sends_waiting instead. quiet and low_memory_* are conditional variants.'
  if x.startswith('ui_') and 'wire' in r['fields']:
   r['fields']=sorted((set(r['fields'])-{'wire','read','typedOf'})|set({'ui_close':['id'],'ui_pane_show':['id','client_id'],'ui_pane_focus':['id','client_id']}.get(x,[])))
   for site in r['sites']:
    if 'wire' in site.get('keys',[]):site['builder_keys']=site.pop('keys')
   r['sites'].append(at('hy9ju',836,'wire spread'))
  if r['direction']==C and x=='mcp_message':r['id']='in-mcp_message'
  if r['direction']==D:
   r['condition']=('Renderer or network route. Local stdio use unconfirmed.' if all(z['archive']=='ion-dist.asar' for z in r['sites']) else 'Shared SDK surface. A Code-tab call depends on session configuration.' if all(sdk in z['member'] or z['archive']=='ion-dist.asar' for z in r['sites']) else 'Conditional Desktop route. Check the indicated caller or builder.')
  else:r['condition']='Host callback, subject to routing and handler availability.'
  if x.startswith('ui_'):r['condition']+=' Requires the corresponding UI host, client or surface.'
  if x in ['offer_browser_host','detach_browser_host','remote_tools_announce','detach_tool_host','host_sleep_notice']:r['condition']='Separate host, attachment or remote path. Local Code stdio delivery unconfirmed.'
  if x=='initialize':r['condition']='First SDK handshake and optional reinitialization. Preserve array and object casing.'
  if x=='mcp_message' and r['direction']==D:r['evidence']='SDK transport write'
  if x=='update_queued_message':r['condition']='Gated by update_queued_message_v1, queue state and session ownership. See Send Now.'
  r['reply']='Correlate control_response by request_id. Check success or error. The exact success body is unresolved for this entry.'
  if r['direction']==C:
   r['reply']={'can_use_tool':'Return the permission callback result plus toolUseID from tool_use_id. A null callback result suppresses the response. Missing callback throws.','hook_callback':'Return the registered callback output. Wait for initialization write if needed.','elicitation':'Return the handler result. A null result suppresses the answer. Missing handler returns action decline.','request_user_dialog':'Dispatch dialog_kind and payload. Suppress if no capable host or callback returns null.','mcp_message':'Return mcp_response. Requests await the server. One-way messages get a JSON-RPC result with id 0 and empty result. Unknown server throws.','oauth_token_refresh':'Return accessToken or null and a conditional reason.','host_auth_token_refresh':'Return authToken or null, or the handler object.','remote_control_work_secret':'Check attached session identity and return work_secret or null.'}.get(x,'Delegate the open payload to the matching uiHost callback and return its output. Missing implementation falls through to unsupported_request.')
  elif x in REPLIES:r['reply']=REPLIES[x]
  if x in ['set_permission_mode','interrupt','end_session','update_queued_message','cancel_async_message','mcp_status','side_question','remote_control','initialize','mcp_set_servers','reload_plugins','background_tasks']:
   for pos in REPLY_SITES.get(x,[]):r['sites'].append(at(S,pos,'reply or outcome'))
  if x=='set_permission_mode':r['values']=['default','acceptEdits','bypassPermissions','plan','dontAsk','auto']
  if x=='request_user_dialog':
   r['values']=['refusal_fallback_prompt','auto_mode_server_fallback','send_to_project_remote_control_offer','blocked_call','blocked_call_for_session','socket_block','file_block','acorn_line']
   r['sites'] += [at(M,2791086,'conditional and dynamic dialogs'),at(M,1099036,'conditional dialogs')]
 rows.sort(key=lambda r:(r['direction']==C,r['name']))
 d['counts']['outgoing']=sum(r['direction']==D for r in rows)
 d['previous']['added']=sorted(set(d['previous']['added']+['ask_about_blocked_call']))
 d['routing']=[record(n,C,'The SDK explicitly leaves this request unanswered for the tool-serving machine.',[match(S,'"'+n+'"','bypass list')]) for n in ['remote_tool_call','remote_plumbing_call','remote_tools_probe','remote_tools_reannounce']]
 d['routing'][0]['sites'].append(at('c8n1',38147,'separate remote handler'))
 d['routing'][2]['sites'].append(at('c8n1',37878,'separate remote handler'))
 d['routing'] += [record(n,D,'SDK prompt stream rejects this reserved type. No ordinary Code-tab write established by this list.',[match(S,'"'+n+'"','reserved list'),at(S,250515)]) for n in ['bash_command','queued_notification','session_notice','workflow_launch']]
 d['routing'] += [record(n,D,'Recognized by classification or scheduling code. A sender is unresolved.',[match(M,'"'+n+'"','classifier')]) for n in ['set_color']]
 # Index literal names once. Avoid making the number of candidates a search multiplier.
 tokens=defaultdict(list);tools=tool_names(old)
 for k,s in docs.items():
  for m in re.finditer(rb'"([a-zA-Z][a-zA-Z0-9_./-]{1,65})"',s):
   x=m[1].decode()
   if x in INVENTORY or x.endswith(('_v0','_v1','_v2','_v3')) or x in tools:tokens[x].append((k,m.start()))
 def evidence(x,kind='token',parts=()):
  pairs=tokens.get(x,[])
  if parts:pairs=sorted(pairs,key=lambda kv:next((i for i,p in enumerate(parts) if p in kv[0]),99))
  return [at(k,p,kind) for k,p in pairs[:3]]
 d['frames']=[
 record('control_request','both','request.subtype selects the operation. interrupted_by is a conditional outer key.',[at(S,298730),at(S,267630)],'type request_id request interrupted_by'),
 record('control_response','both','Inspect response.subtype. Error codes and refusal causes are filtered by the SDK. Do not mix pending redeliveries into ordinary replies.',[at(S,272060),at(S,272201),at(S,299315),at(S,291454)],'type response.request_id response.subtype response.response response.error response.error_code response.refusal_cause response.pending_permission_requests response.pending_user_dialog_requests response.pending_elicitation_requests',values=['success','error']),
 record('control_cancel_request','both','Withdraw an outstanding control by request_id, independently of a user message or task.',[at(S,299211),at(S,272765)],'type request_id'),
 record('user',D,'The Code tab builds user text or block content. Extra metadata depends on input origin, attachments and mode. Priority later and now have separate paths.',[at(M,1603906),at(M,1639850),at(S,347900)],'type uuid session_id parent_tool_use_id client_platform timestamp origin priority message.role message.content',open_fields=True),
 record('update_environment_variables',D,'Host-only update. An ordinary prompt stream may skip it. Only variable names belong in diagnostics.',[at(M,629320),at(M,679271),at(S,250515)],'type variables request_id'),
 record('command_lifecycle',C,'Validate command_uuid and state. A cancelled, refused or discarded item is distinct from a completed command. Desktop can learn session_id before init.',[at('k87yg',11739),at('k87yg',70328),at(M,529941),at(M,3483940),at('cc20d4321',118099)],'type command_uuid state session_id wakeup_source',values=['queued','started','completed','cancelled','discarded','refused'])]
 def observed(x,sub=False):
  refs=[]
  for k,p in tokens.get(x,[]):
   a=docs[k][max(0,p-28):p]
   if re.search((rb'\.subtype[!=]==?$' if sub else rb'\.type[!=]==?$'),a):kind='comparison'
   elif a.endswith(b'case'):kind='case'
   elif a.endswith(b'subtype:') and sub:kind='local builder'
   elif a.endswith(b'type:') and not sub:kind='constructor'
   else:continue
   rank=(0 if kind=='comparison' else 1 if kind=='case' else 3, next((i for i,t in enumerate([S,M,A,'k87yg','emik','n6h1','cb1e2','cc20d4','c06cf','c2720']) if t in k),11))
   if rank[1]>10 and b'parent_tool_use_id' not in docs[k] and b'control_request' not in docs[k] and b'stream_event' not in docs[k]:continue
   refs.append((rank,at(k,p,kind)))
  refs.sort(key=lambda t:t[0]);return [v for _,v in refs[:5]]
 def frame(x,field,sub=False):
  pts=observed(x,sub)
  if not pts:pts=evidence(x,'name only',(S,M,A,'o0kx','cc20d4','cb1e2'))
  if not pts:return
  kind=pts[0]['kind']
  desc='Recognized by Desktop. Specific route and enabled features determine delivery.'
  if kind in ['local builder','constructor','name only']:desc='Only a local construction or a name was identified. Native emission unresolved.'
  if all(v['archive']=='ion-dist.asar' for v in pts):desc+=' Renderer evidence only.'
  if x=='result':desc='Terminal turn report. success can still be is_error. Include model-less and startup failure paths. See turn boundary.'
  if x=='keep_alive':desc='SDK consumes internally and can record a bounded startup mark.'
  if x=='transcript_mirror':desc='SDK batches entries per file and flushes before handling result.'
  if x=='user':desc='Replay or echo. Do not submit it as new input.'
  if x=='stream_event':desc='Inspect event.type and event.index. Partial blocks can precede the complete assistant frame.'
  if x=='commands_changed':desc='Updates the SDK command cache when commands is an array.'
  if x=='session_state_changed':desc='State drives SDK completion. sdk_host_only can suppress forwarding.'
  if x=='init':pts.append(at(A,609480,'session init consumer'))
  # Keep only keys present in a boundary member and preserve key-level reachability limits.
  extra=[]
  for key in field.split():
   for v in pts:
    s=docs[v['member']];p=v['offset'];ii=s.find(key.encode(),max(0,p-1800),p+2400)
    if ii>=0:
     extra.append(key);break
  return record(('system/' if sub else '')+x,C if kind in ('comparison','case') else 'candidate',desc,pts,' '.join(extra),evidence=kind,open_fields=True)
 for x,field in TYPED.items():
  r=frame(x,field)
  if r:d['frames'].append(r)
 d['system']=[r for x,keys in SYSTEM.items() if (r:=frame(x,keys,True))]
 d['nested']=[r for x in NESTED if (r:=frame(x,NESTED[x]))]
 for r in d['nested']:r['direction']='nested content or stream'
 d['capabilities']=[]
 for x in sorted(tokens):
  if not x.endswith(('_v0','_v1','_v2','_v3')):continue
  gates=[]
  for k,p in tokens[x]:
   pre=docs[k][max(p-70,0):p]
   if re.search(rb'(?:\.includes\(|\.has\(|\$I\([^()]{1,48},|Q\$s\([^()]{1,48},|capabilities.{1,35}|\.\w+\(\w+,)$',pre) and (k.startswith('.vite/build/index') or x in CAP):
    gates.append(at(k,p,'feature lookup'))
  if x in CAP or gates and x in ['network_filter_v1','side_chat_v1','mcp_set_servers_starts_in_v1','wait_for_host_v1','sandbox_host_command_v1','rewind_if_unanswered_v1','rewind_refuse_if_open_elsewhere_v1']:
   d['capabilities'].append(record(x,C,'Check the session capability list. Do not infer availability from the Desktop package alone.',gates[:3] or evidence(x,'conditional token'),evidence='check' if gates else 'candidate'))
 d['hooks']=[record(x,'host registration','Event key or matcher reference. Active registration depends on the hook set. Callback IDs are allocated at runtime.',evidence(x,'hook reference',(M,A,'n6h1','epo0','l1lt',S)),evidence='event name') for x in HOOKS if x in tokens]
 d['tools']=[]
 for server,names in servers(old).items():
  for x in names:
   q='mcp__'+server+'__'+x;pts=evidence(q,'qualified reference',(M,H,'kaih')) or evidence(x,'short name',('kaih','m58y','o0kx',H,'lpnz',M))
   if not pts:continue
   if tokens.get(server):pts+=evidence(server,'server reference',(H,'kaih','o0kx','m58y','lpnz'))[:1]
   d['tools'].append(record(q,'MCP','Conditional tool name. Qualified notation uses the server and tool names. Short-name matches alone do not prove registration or binding. Use live tools/list for schemas and effective names.',pts,evidence=pts[0]['kind']))
 d['launch']=[]
 s=docs['.vite/build/'+sdk]
 for m in re.finditer(rb'"(--[a-zA-Z0-9-]+)(?:=[^"]*)?"',s[233940:237765]):
  x=m[1].decode();p=233940+m.start()
  if not any(r['name']==x for r in d['launch']):d['launch'].append(record(x,D,FLAG_DESC.get(x,'Conditional SDK option. Sent only when its corresponding option or mode selects it.'),[at(S,p,'SDK argv')]))
 d['launch'].append(record('--replay-user-messages',D,'Extra argument explicitly set in the Code session builder.',[at(M,1028711,'extraArgs')]))
 s=next(v for k,v in docs.items() if L in k)
 for m in re.finditer(rb'r\("(required|never_sent)",!(\d),\[([^\]]+)\]',s[:1960]):
  for t in re.finditer(rb'"(--[\w-]+)"',m[3]):
   x=t[1].decode();r=next((v for v in d['launch'] if v['name']==x),None)
   if not r:
    r=record(x,D,'Launcher declaration. No direct SDK argv construction matched here.',[]);d['launch'].append(r)
   r['sites'].append(at(L,m.start(3)+t.start(),'launcher declaration'));r['evidence']='launcher class '+m[1].decode();r['takes_value']=m[2]==b'0'
 d['environment']=[]
 for m in re.finditer(rb'\b([A-Z][A-Z_0-9]{3,}):"([a-z_]+)"',s[1980:3900]):
  d['environment'].append(record(m[1].decode(),D,'Launcher policy classification only. No environment values collected.',[at(L,1980+m.start(),'launcher rule')],evidence=m[2].decode()))
 for n,part in ENV.items():
  r=next((r for r in d['environment'] if r['name']==n),None)
  if r is None:
   r=record(n,D,'SDK or Desktop environment reference. Per-session setting is conditional.',[]);d['environment'].append(r)
  r['sites'].append(match(part,n,'environment reference'))
 from enrich import expand
 expand(d,docs['.vite/build/'+sdk],docs['.vite/build/'+mgr],at,match,record,S,M,A)
 d['changes']=[]
 for label,before,after in [
 ('outbound controls',{r['subtype'] for r in old['app_to_cli_requests']},{r['name'] for r in rows if r['direction']==D}),
 ('inbound controls',{r['subtype'] for r in old['cli_to_app_control_requests']},{r['name'] for r in rows if r['direction']==C}),
 ('initialize keys',set(old['initialize_request_fields']),set(next(r['fields'] for r in rows if r['name']=='initialize'))),
 ('received frame candidates',{r['type_subtype'] for r in old['cli_to_app_frames']},{r['name'] for r in d['frames']+d['system'] if r['direction']!=D})]:
  d['changes'].append(dict(name=label,description='Inventory comparison with the 6.28899.6 combined catalog. Different collection scopes can explain a difference. Missing evidence does not establish removal.',values={'newly indexed':sorted(after-before),'not matched':sorted(before-after)},sites=['Historical · baseline-names.json']))
 d['changes'].append(dict(name='seatd request baseline',values=d['previous'],sites=['Historical · seatd/fixtures/desktop-cli-protocol/desktop-requests.json']))
 d['counts'].update({k:len(a) for k,a in d.items() if isinstance(a,list)})
 return d
REPLY_SITES={'initialize':[281240,281847,282411,283396,284112,299735,301400],'interrupt':[289925,290389],'set_permission_mode':[290583,312386],'cancel_async_message':[293163],'update_queued_message':[293287],'remote_control':[296081],'mcp_set_servers':[306960],'side_question':[297459],'reload_plugins':[305315],'mcp_status':[302911],'background_tasks':[265128]}
REPLIES={'initialize':'Read commands, models, agents and account plus delivery confirmations. See handshake and permission delivery. Pending arrays are carried on response, outside the nested success body.','interrupt':'Read still_queued, cancelled and cancelled_loop_wakeups. SDK interrupt returns no structured queue report without still_queued. The Send Now variant reads send_now.','end_session':'Host shutdown awaits a control reply. No structured success value read here.','set_permission_mode':'Read mode. The SDK normalizes manual to default and checks the recognized modes.','cancel_async_message':'Read cancelled before attempting to resend.','update_queued_message':'Read outcome. The session manager tests applied and too_late. Further outcomes are not closed here.','background_tasks':'Read backgrounded, defaulting to true on nullish omission.','get_binary_version':'Read version and use the negotiated capability set.','remote_control':'Read bridge_session_id when enabling. Match the attached session before allowing secret refresh.','mcp_message':'The outbound SDK writes a control envelope directly. Match inner JSON-RPC responses by server name and ID.','mcp_status':'Read mcpServers or the full status body.','side_question':'Read response, synthetic, unfinished and refusal_fallback containing original_model, fallback_model and content. A null answer is handled.','mcp_set_servers':'Read response after SDK registration changes. connect_in_background can change completion timing.','claim_session':'include_initialize defaults true. Merge returned initialize with previously confirmed launch flags.','reload_plugins':'Inspect result or reload_plugins_busy error.','ui_close':'Read closed.','ui_pane_show':'Read shown_id.','ui_pane_focus':'Read focused_id.'}
FLAG_DESC={'--output-format':'SDK base arguments select stream-json.','--input-format':'SDK base arguments select stream-json.','--verbose':'SDK base flag.','--permission-prompt-tool':'The canUseTool callback selects stdio. An explicit prompt tool is an alternative.','--await-initialize':'Conditional on boot reading or launch fields carried in initialize.','--initialize-fields':'Labels settings, disallowedTools and additionalDirectories delivered by initialization.','--thinking-display':'Code extra arguments choose summarized or omitted.','--setting-sources':'Code builder includes user, project and local. Other surfaces vary.','--include-partial-messages':'Enabled in the Code session builder.','--session-id':'Session identity at creation. Preserve separately from the Desktop record ID.','--resume':'Resume the requested CLI session. Check resume failures on result.'}
ENV={'CLAUDE_AGENT_SDK_VERSION':S,'CLAUDE_CODE_HOST_SESSION_ID':M,'CLAUDE_CODE_DESKTOP_APP_VERSION':H,'CLAUDE_CODE_ENTRYPOINT':S,'CLAUDE_CODE_DESKTOP_SKILLS_PLUGIN_DIR':M,'CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL':H,'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING':S,'CLAUDE_AGENT_SDK_MCP_NO_PREFIX':H,'CLAUDE_CODE_HOST_AUTH_ENV_VAR':L}
TYPED={'user':'uuid session_id parent_tool_use_id message isReplay isSynthetic isMeta promptSource','assistant':'uuid session_id parent_tool_use_id message content error','stream_event':'event index delta content_block parent_tool_use_id uuid session_id','result':'subtype is_error result errors api_error api_error_code startup_failure_reason startup_failure_label_length resume_failed session_stopped num_turns duration_ms duration_api_ms total_cost_usd usage modelUsage session_id uuid permission_denials stop_reason','system':'subtype uuid session_id parent_tool_use_id','tool_progress':'tool_use_id tool_name parent_tool_use_id elapsed_time_seconds task_id','tool_use_summary':'summary preceding_tool_use_ids','auth_status':'isAuthenticating output error','prompt_suggestion':'suggestion uuid','rate_limit_event':'rate_limit_info','keep_alive':'mark','transcript_mirror':'filePath entries','active_goal':'goal','autocompact_state':'state','agent_metadata':'agent_id','conversation_reset':'session_id','initialization_status':'status','session_updated':'session_id','env_manager_log':'message'}
SYSTEM=dict.fromkeys('init status compact_boundary informational api_retry api_error commands_changed session_state_changed session_title_changed session_metadata post_turn_summary task_summary session_writes_lost plugin_install model_fallback model_refusal_fallback model_refusal_no_fallback model_consent_fallback hook_started hook_progress hook_response stop_hook_summary task_started task_progress task_notification task_updated memory_recall memory_saved memory_save_end file_snapshot checkpoint_done rewind_stand_in ui_invalidate thinking_tokens background_tasks_changed background_tasks_redelivered bridge_state code_change_published dev_intent file_attachments_missing init_blocked init_milestone local_command local_command_output loops_at_rewind notification peer_message_hold per_turn_effort_changed permission_denied quick_reply shell_cwd turn_handoff turn_preempted ui_audio ui_log ui_notify ui_notify_cancel ui_placed ui_status vcs_state_changed voice_call_talk worker_shutting_down mirror_error'.split(),'message uuid session_id')
SYSTEM.update({'init':'model cwd tools mcp_servers slash_commands capabilities permissionMode plugins agents skills session_id parent_tool_use_id','status':'status permissionMode','compact_boundary':'compact_metadata trigger pre_tokens','commands_changed':'commands','session_state_changed':'state sdk_host_only','api_retry':'attempt max_retries retry_delay_ms error error_status','session_title_changed':'title','post_turn_summary':'summary','task_summary':'summary task_id','shell_cwd':'cwd','ui_invalidate':'op component instance_id','thinking_tokens':'tokens'})
for x in SYSTEM:
 if x.startswith('hook_'):SYSTEM[x]='hook_id hook_name hook_event hook_event_name stdout stderr output exit_code outcome'
 if x.startswith('task_'):SYSTEM[x]='task_id tool_use_id description status summary task_type usage output_file last_tool_name'
NESTED=dict.fromkeys('message_start message_delta message_stop content_block_start content_block_delta content_block_stop text_delta input_json_delta thinking_delta signature_delta citations_delta text thinking redacted_thinking tool_use tool_result server_tool_use image document'.split(),'type index delta text thinking signature partial_json content_block id name input content tool_use_id is_error source')
HOOKS='PreToolUse PostToolUse PostToolUseFailure PostToolBatch PreSkillShellCommand PermissionRequest PermissionDenied UserPromptSubmit SessionStart SessionEnd Setup Stop SubagentStop SubagentStart PreModelSwitch PreCompact PostCompact Notification StopFailure'.split()
CAP=set('ask_remote_control_permission_v1 computer_use_allowed_apps_v1 draft_activity_no_model_request_v1 frame_window_v1 mcp_call_check_permissions_v1 mcp_call_result_not_for_model_v1 mcp_read_resource_v1 mcp_tool_ui_meta_v1 msg_lifecycle_v1 no_session_host_v1 otlp_follows_host_credential_v1 quick_reply_held_v1 quick_reply_v1 reload_plugins_refuse_if_busy_v1 rewind_replaces_restart_v2 side_question_hooks_v1 start_shell_task_v1 ui_surface_v1 update_queued_message_v1 web_fetch_mcp_tool_v1 network_filter_v1 side_chat_v1 mcp_set_servers_starts_in_v1 wait_for_host_v1 sandbox_host_command_v1 rewind_if_unanswered_v1 rewind_refuse_if_open_elsewhere_v1'.split())
INVENTORY=set(TYPED)|set(SYSTEM)|set(NESTED)|set(HOOKS)
def servers(old):
 a={k:list(v) for k,v in old['mcp_servers'].items()};a['ccd_session'].append('offer_new_repository');a['terminal'].append('read_terminal');a['computer-use']=['request_access'];return a
def tool_names(old):
 a=servers(old);return set(a)|{t for s,l in a.items() for x in l for t in [x,'mcp__'+s+'__'+x]}
def render(d):
 sections=[('Session behavior',d['flow']),('Desktop → CLI',[r for r in d['controls'] if r['direction']==D]),('CLI → Desktop',[r for r in d['controls'] if r['direction']==C])]
 sections += [(t,d[k]) for t,k in [('Frames','frames'),('System subtypes','system'),('Nested events and blocks','nested'),('Capability checks','capabilities'),('Hook names','hooks'),('SDK tools and aliases','builtins'),('MCP names','tools'),('Launch flags','launch'),('Environment','environment'),('Routing limits','routing'),('Changes','changes')]]
 viewer.render('desktop','Claude Desktop '+d['version'],'''<aside><p><strong>Code tab · SDK 0.3.358</strong> &nbsp; <a href="#Send-Now">Send Now</a><a href="#Stop">Stop</a><a href="#initialize">Initialize</a><a href="#command_lifecycle">Lifecycle</a><a href="#can_use_tool">Permission</a></p></aside><p>'''+d['scope']+'''</p><p>Frame key lists are partial vocabulary checked near handlers. A comparison, constructor, isolated name and live sender carry different evidence. Short MCP names are inventory candidates only. Search by exact wire spelling.</p>''',f"{d['counts']['outgoing']} outgoing candidates including {d['counts']['literal_request_names']} distinct literal request calls · {d['counts']['handlers']} incoming SDK branches.",sections)
if __name__=='__main__':
 d=desktop();save('desktop.json',d);render(d);print(d['counts'])
