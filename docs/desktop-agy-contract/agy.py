from scan import *
from desktop import save,digest,here,seat
import sys,subprocess
import viewer
from google.protobuf.descriptor_pb2 import FileDescriptorProto,FieldDescriptorProto
def meta(*args):
 cmd='bwrap --unshare-net --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --dev /dev --proc /proc --tmpfs /tmp --ro-bind'.split()+[str(agy)]+ '/agy --clearenv --setenv HOME /tmp --setenv PATH /usr/bin --chdir /tmp /agy'.split()
 return subprocess.check_output(cmd+list(args),text=True,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL)
v=meta('--version').strip()
assert v=='1.6.5'
root=meta('--help');acp=meta('help','acp')
methods={x:(a,z,i) for x,a,z,i in gofuncs()}
def func(part):
 x=next(x for x in methods if x.endswith(part));a,z,i=methods[x];return f'AGY · {x} @ {a}–{z-1}'
schema={}
def js(j):
 out={}
 for n,t,tag,p in fields(j):
  m=re.search(r'json:"([^,"]+)([^"]*)"',tag)
  if m and m[1]!='-':
   typ=t.replace('interface {}','any').replace('jsontext.Value','JSON')
   out[m[1]]=typ+(' · omitempty' if 'omitempty' in m[2] else '')
 return out
for x,j in structs():
 if x.startswith(('steps.','printmode.','messages.','jsonrpc.','schema.')) and js(j) and x.split('.')[1] not in ('base','rawType','errorInfoDetail','errorEnvelope','GetDomainsReply','Domain'):
  schema[x]=dict(name=x,shape=js(j),sites=[f'AGY · Go struct @ {j}'],evidence='JSON tags')
 if j in [287630352,287598904,287636064,287636168,287636320,287636448,287636576,287690776]:
  key='params.'+str(j);schema[key]=dict(name=key,shape=js(j),sites=[f'AGY · anonymous struct @ {j}'])
def shape(*keys):
 return {k:schema[k]['shape'] for k in keys}
def sr(*keys):return [schema[k]['sites'][0] for k in keys]
def row(name,direction,description,sites,**kw):return dict(name=name,direction=direction,description=description,sites=sites,**kw)
def flags(txt,cmd):
 return [dict(name=m[1],description=m[2].strip().split(' (default https:')[0],sites=[f'{cmd} · line {i}'],evidence='launch') for i,l in enumerate(txt.splitlines(),1) if (m:=re.match(r'^  (-[^ ]+) +(.+)',l))]
def commands():
 return [row(m[1],'operator → CLI',m[2],[f'agy --help · line {i}']) for i,l in enumerate(root.splitlines(),1) if (m:=re.match(r'^  ([a-z][\w-]*) +(.+)',l))]
def pipe():
 a='client → AGY';z='AGY → client';d=func('.handleStreamMessage')
 k=['printmode.StreamInputMessage','printmode.StreamInputUserMessage','printmode.streamInputContentBlock']
 rs=[row('user',a,'Write one JSON object per line to stdin. event must be user. message.content accepts a string or a list of text blocks. Each message supplies a turn. No queue handle, priority or edit key appears in the decoder. A role is present in the seatd writer but absent from this input declaration.',[d,func('.PromptText'),'AGY · validation @ 155449544, 155191894, 154671457',*sr(*k),'seatd · agy-pipe-lines.policy.ts / messageLineOf'],shape=shape(*k),example={'event':'user','message':{'content':[{'type':'text','text':'<text>'}]}},reply='Read step_update and result. Retain conversation_id. No per-input acknowledgement ID is declared.'),
 row('control_request',a,'Recognized but unsupported. The dispatcher routes this event to the unsupported-message error. No Claude control is carried here. Errors can unwind the stream before later buffered input runs.',[d,'AGY · comparison @ 264324879 → diagnostic @ 154922115'],evidence='unsupported'),
 row('control_response',a,'Same unsupported branch. Write permission decisions to the hook process or use the separate ACP session.',[d,'AGY · comparison @ 264324957 → diagnostic @ 154922115'],evidence='unsupported'),
 row('unknown / missing event',a,'A missing event or user message is an input error. The default branch warns and ignores unknown event names. A malformed line can fail decoding.',[d,func('.DecodeStreamInput'),'AGY · diagnostics @ 154893855, 155122107, 155122165, 155170017, 154308211']),
 row('EOF',a,'End the input stream. A later process can use --conversation. No in-band cancel is established by EOF.',[func('.runStreamMessages'),'AGY · close diagnostic @ 154863306'])]
 for name,fn,detail,keys in [
 ('init','EmitInit','Session metadata. Retain conversation_id and inspect advertised tools and permission_mode. No client initialize handshake in this transport.','InitPayload ExpandedCommand'),
 ('step_update','EmitStepUpdate','Apply text_delta in order by conversation and step_index. ACTIVE is ongoing. DONE and ERROR are step states. A finished step is distinct from a finished turn. Tool and subagent objects report activity. They do not request an answer on stdin.','StepUpdatePayload ToolInfo ToolError SubagentInfo SubagentSpecInfo JSONUsage'),
 ('result','emitResult','Per-turn result with SUCCESS or ERROR. finished_reason can mark print_timeout, interrupted or error. A partial response can accompany failure. Avoid replaying accumulated text as another delta. Usage and num_turns reflect a step snapshot. Do not sum overlapping result snapshots. json mode returns a final JSONOutput without the stream envelope.','JSONOutput JSONUsage JSONDeniedAction JSONCommand')]:
  ks=['steps.StreamEvent']+['steps.'+x for x in keys.split()]
  rr=row(name,z,detail,[func('(*streamJSONEmitter).'+fn),*sr(*ks)],shape=shape(*ks),reply='No protocol response.')
  if name=='step_update':
   rr['values']={}
   for what in ['State','Type']:
    fn='steps/steps.DeriveStep'+what;a1,z1,_=methods[fn];rr['values']['step_type' if what=='Type' else 'state']=list(dict.fromkeys(y for _,_,y in literals(a1,z1)));rr['sites'].append(func(fn))
  if name=='result':rr['sites'] += [func('steps.BuildJSONOutput'),func('printmode.buildResultOutput'),func('(*streamJSONEmitter).EmitError'),func('(*streamJSONEmitter).EmitFinal'),'AGY · release notes @ 165286524']
  rs.append(rr)
 rs.append(row('command',z,'The stream envelope and final result declare a command object with name and optional data. Separate event emission is unverified. Treat command data as command-specific.',sr('steps.StreamEvent','steps.JSONCommand','steps.JSONOutput'),evidence='declaration',shape=shape('steps.JSONCommand')))
 rs.append(row('AGY_ERROR: ', 'AGY → stderr','A structured error marker can accompany a failed result. Correlate with process exit and preserve retryable. The embedded release notes describe exit 3 for agent or model API failure.',[func('.WriteErrorMarker'),'AGY · @ 152584872, 165364494',*sr('printmode.agentErrorPayload','printmode.abandonedTask')],shape=shape('printmode.agentErrorPayload','printmode.abandonedTask')))
 return rs
def hooks():
 p=b.find(b"\n\x27third_party/jetski/hooks_pb/hooks.proto",151000000)
 fd=FileDescriptorProto.FromString(b[p:b.find(b'proto3',p)+6])
 def typ(f):return ('[]' if f.label==3 else '')+(f.type_name.split('.')[-1] if f.type_name else FieldDescriptorProto.Type.Name(f.type)[5:].lower())
 defs={m.name:{f.json_name:typ(f) for f in m.field} for m in fd.message_type}
 rows=[]
 for ev,stem,comment in [('SessionStart','SessionStart','May supply injectSteps.'),('PreToolUse','PreTool','Return a decision and optional reason. allow and deny are used by seatd. ask, force_ask, deny_unless_prior_grant and auto_approve also occur in release notes. An omitted decision may allow. For a denial, exit successfully with explicit deny. Execution failures can fail open for user and workspace hooks.'),('PostToolUse','PostTool','May supply overwriteResult. Match the original toolCall.id.'),('PreInvocation','PreInvocation','May inject steps. terminationBehavior set to terminate ends the turn before another invocation.'),('PostInvocation','PostInvocation','The result declares injected steps and a termination policy. Exact accepted policy values remain conditional.'),('Stop','Stop','This is a callback at a stopping point. seatd replies with decision continue plus a reason to continue or an empty decision to let the turn end. fullyIdle matters when work remains.')]:
  a=stem+'HookArgs';z=stem+'HookResult'
  refs=[f'AGY · hooks.proto / {a} @ '+str(b.find(a.encode(),p)),f'AGY · {z} @ '+str(b.find(z.encode(),p))]
  if ev=='PreToolUse':refs+=['AGY · release notes @ 165125864, 165155080, 165167202, 165256562','seatd · agy-pipe-asks.service.ts / decide']
  if ev=='PreInvocation':refs+=['AGY · release notes @ 165286104']
  if ev=='Stop':refs+=['seatd · agy-hook-answers.policy.ts / GOES_ON, LETS_END']
  rows.append(row(ev,'AGY → hook → AGY',comment,refs,request={'common':defs['HookArgsCommon'],'eventFields':defs[a]},response=defs[z],evidence='protobuf JSON names',seatd='Configured by the pipe driver.' if ev in ['Stop','PreToolUse','PreInvocation'] else 'Outside the three registered pipe events.'))
 return rows,[dict(name=x,shape=y,sites=[f'AGY · hooks.proto @ {p} / {x}']) for x,y in defs.items()]
def rpc():
 rows=[]
 # Direct call sites in the installed ACP dispatch routine.
 targets={a:name.split('.')[-1] for name,(a,z,i) in methods.items() if '(*Server).handle' in name}
 a,z,_=next(v for n,v in methods.items() if n.endswith('(*Server).handleRequest'))
 dispatch={}
 for call in matches(rb'\xe8([\s\S]{4})',a,z):
  target=call.end()+int.from_bytes(call[1],'little',signed=True)
  if target in targets:dispatch.setdefault(targets[target],[]).append(call.start())
 assert sum(map(len,dispatch.values()))==15
 for m,h,k,z,desc in [
 ('initialize','Initialize','InitializeParams','InitializeResult','Negotiate protocolVersion, client and agent capabilities before opening sessions. Inspect authMethods and sessionCapabilities.'),
 ('authenticate','Authenticate','AuthenticateParams','AuthenticateResult','Choose an advertised methodId. Authentication is separate from prompting.'),
 ('logout','Logout','','','Session authentication lifecycle. Check advertised logout support.'),
 ('session/new','SessionNew','NewSessionParams','NewSessionResult','Open with cwd and optional MCP and directory configuration. Retain the returned sessionId, modes, models and configOptions.'),
 ('session/list','SessionList','ListSessionsParams','ListSessionsResult','List discoverable sessions. Unresumed headless runs started from 1.6.4 onward can be absent even with an exact ID.'),
 ('session/load','SessionLoad','NewSessionParams @287690776','','Reattach by sessionId with workspace options. Load and resume share a handler. Handle replayed updates.'),
 ('session/resume','SessionLoad','NewSessionParams @287690776','','Resume the named session. Check support during initialization. Embedded release notes specify restoration without history replay.'),
 ('session/fork','SessionFork','NewSessionParams ForkSessionParams SessionForkPoint','','Branch a session. A conditional _meta.jetbrains.air.fork can identify a message.'),
 ('session/prompt','SessionPrompt','PromptParams','PromptResult','Send content blocks with sessionId. A live prompt can steer under some conditions. Treat the correlated prompt reply as the turn outcome. No specific queued UUID promotion or edit is established.'),
 ('session/cancel','SessionCancel','@287636064','','Cancel work for sessionId by notification. Observe the outstanding prompt outcome. This does not identify one queued message.'),
 ('session/close','SessionClose','@287636064','','Close a session. Pending interactions can be withdrawn.'),
 ('session/set_model','SessionSetModel','@287636448','','Select an advertised modelId.'),
 ('session/set_mode','SessionSetMode','@287636320','','Use an advertised modeId. Permission semantics depend on that mode.'),
 ('session/set_config_option','SessionSetConfigOption','@287636168','','Send configId and value selected from the current configOptions. Effort depends on the advertised model and options.'),
 ('$/cancel_request','CancelRequest','@287630352','','RPC cancellation by params.requestId. Distinct from session/cancel. Check the direction and ID of the outstanding request.')]:
  keys=['params.'+x[1:] if x.startswith('@') else 'schema.'+x for x in k.split()];r=['schema.'+z] if z else []
  refs=[func('(*Server).handleRequest'),func('(*Server).handle'+h),*sr(*keys,*r)]
  refs.append('AGY · ACP dispatcher call @ '+str(dispatch['handle'+h].pop(0)))
  if m in ['session/resume','session/load','session/fork']:
   r=['schema.NewSessionResult'];refs.extend([func('(*Server).completeSessionSetup'),*sr(*r)])
   desc+=' Shared setup constructs the session result. Exact per-route omissions remain open.'
  if m in ['session/resume','session/load','session/list']:refs+=['AGY · release notes @ 165036887, 165084794, 165280836']
  if m=='session/fork':refs+=['AGY · release notes @ 165145291']
  if m=='session/prompt':refs+=['AGY · release notes @ 165118463, 165213577, 165279156']
  if m=='session/set_config_option':
   r=['params.287598904'];refs+=sr(*r)+[func('sessionconfig/sessionconfig.ModelOptions')]
   desc+=' The handler compares mode, model, thought_level and thinking_level. Use the advertised ID and value. The success body includes configOptions.'
  if m=='session/prompt':
   desc+=' The embedded notes describe an additional prompt steering an active turn. The terminal stopReason can include end_turn or cancelled. Keep the two RPC IDs separate.'
   refs+=[func('.awaitTurnRelease'),'AGY · release notes @ 165280836']
  if m=='session/set_mode':
   desc+=' Release notes name default, accept-edits and plan. Query the active set.'
   refs+=['AGY · release notes @ 165280836']
  rows.append(row(m,'client → AGY' ,desc,refs,request=shape(*keys) if keys else {},response=shape(*r),reply='No response expected.' if m in ['session/cancel','$/cancel_request'] else 'Match the JSON-RPC id. Inspect result or error.' if r else 'An empty result object is constructed on success. Handle errors by id.'))
 for m,h,k,z,desc in [
 ('session/request_permission','requestPermissionFromClient','RequestPermissionParams PermissionOption','RequestPermissionResult AllowedOutcome','Reply to the RPC id using an offered optionId. Inspect options and toolCall.toolCallId. The installed result reads outcome.optionId. The seatd ACP helper additionally uses a nested outcome discriminator selected or cancelled.'),
 ('elicitation/create','elicitQuestionAnswers','CreateElicitationParams ElicitationSchema ElicitationProperty','CreateElicitationResult','A client advertising form support can receive a question. Return action and content keyed by requestedSchema, correlated to the request id. Do not turn answers into permission decisions.'),
 ('session/update','sendStepUpdatesForGen','SessionNotification','','Process update.sessionUpdate per sessionId. No reply.')]:
  keys=['schema.'+x for x in k.split()];r=['schema.'+x for x in z.split()]
  refs=[func('(*Server).'+h),*sr(*keys,*r)]
  if m=='elicitation/create':
   desc+=' The answer reader checks action accept. Use the schema property names, including q<n> and optional q<n>_other when supplied. Chat fallback exists. Other action handling is unresolved.'
   refs+=[func('.questionAnswersFromElicitation'),func('.buildQuestionElicitation'),func('.presentAskedQuestionInChat')]
  if m=='session/update':refs+=[func('.sendToolAndInteractionUpdates'),func('.writeUsageUpdate'),func('.sendAvailableCommands')]
  if m=='session/request_permission':refs+=['seatd · apps/pipe/src/acp/acp-control.policy.ts / permissionOutcomeOf']
  rows.append(row(m,'AGY → client',desc,refs,request=shape(*keys),response=shape(*r)))
 assert not any(dispatch.values())
 rows[-3]['example']={'jsonrpc':'2.0','id':'<same RPC id>','result':{'outcome':{'outcome':'selected','optionId':'<offered optionId>'}}}
 return rows
def variants():
 rows=[]
 for x,(a,z,p) in methods.items():
  if x.startswith('acp/messages/messages.') and '*' not in x and x.endswith(('.SessionUpdate','.Type')):
   key='messages.'+x.split('.')[-2];name=next(literals(a,z))[2]
   rows.append(row(name,'AGY → client' if x.endswith('.SessionUpdate') else 'ACP nested','update.sessionUpdate' if x.endswith('.SessionUpdate') else 'Content discriminator type. Input support varies with capabilities and message context.',[func(x),*sr(key)],shape=shape(key)))
 return rows
def build():
 hook,defs=hooks()
 d=dict(version=v,source='~/.local/bin/agy',sha256=digest(agy),evidence='Offline static inspection and isolated metadata only. No session traces.',stream=pipe(),hooks=hook,acp=rpc(),variants=variants(),flags=flags(root,'agy --help'),commands=commands(),acp_flags=flags(acp,'agy help acp'),hook_types=defs,wire_types=list(schema.values()))
 supplement(d)
 d['counts']={k:len(a) for k,a in d.items() if isinstance(a,list)}
 save('agy.json',d)
 sections=[('Desktop correspondence','comparison'),('Print stream','stream'),('Transport and process','transport'),('Print commands','print_commands'),('Hooks','hooks'),('ACP methods','acp'),('ACP updates and content','variants'),('CLI flags','flags'),('Subcommands','commands'),('Management commands','management'),('Interactive UI','interactive'),('seatd cross-check','driver'),('ACP flags','acp_flags'),('Hook declarations','hook_types'),('JSON declarations','wire_types')]
 viewer.render('agy','Antigravity CLI '+v,'''<aside><p><strong>Native interfaces · static audit.</strong> Installed metadata, executable handlers, Go JSON declarations and protobuf hook descriptors. No live session or captured output. The seatd driver is a separate comparison source.</p></aside><p><strong>Print mode</strong> uses <code>--print= --input-format stream-json --output-format stream-json</code>. Write one <a href="#user">user</a> event per line. Read <a href="#init">init</a>, <a href="#step_update">step_update</a> and <a href="#result">result</a>. Hooks answer on their own channel.</p><p><strong>agy acp</strong> is a separate JSON-RPC stdio server. Start with <a href="#initialize">initialize</a>. See <a href="#session/cancel">session/cancel</a> and <a href="#session/request_permission">permission requests</a>. No exact Send Now or queue editing operation established.</p>''','32 CLI flags · 19 subcommands · 6 native hook pairs · 18 ACP methods · 10 updates · 7 nested variants. AGY offsets are decimal file bytes. JSON tags describe serialization, not required inputs.',[(a,d[k]) for a,k in sections])
 print(d['counts'])

def supplement(d):
 repo=seat.parents[2];agydir=repo/'apps/pipe/src/drivers/agy'
 d['seatd_source']={'root':'products/temple/seatd','revision':subprocess.check_output(['git','-C',repo,'rev-parse','HEAD'],text=True).strip(),'sha256':{}}
 def driver(file,marker):
  src=agydir/(file+'.ts')
  d['seatd_source']['sha256'][str(src.relative_to(repo))]=digest(src)
  a=src.read_text();num=a.count('\n',0,a.index(marker))+1
  return 'seatd · apps/pipe/src/drivers/agy/'+file+'.ts#L'+str(num)
 d['transport']=[
 row('print / text','launch','--print is noninteractive. --prompt and -p are aliases. --input-format text and --output-format text are defaults. --print-timeout is a launch limit. Zero waits for completion. --mode, --agent, --model, --effort and --settings select the session. Model support for a given effort is conditional.',['agy --help',func('(*textEmitter).EmitFinal')]),
 row('print / json','stdout','One final JSON document. Optional --json-schema can affect structured_output. Check status, finished_reason and errors even when there is text.',[func('(*jsonEmitter).EmitFinal'),func('.finishedReason'),*sr('steps.JSONOutput')],shape=shape('steps.JSONOutput')),
 row('print / stream-json','stdin and stdout','Use --output-format stream-json for streamed events. Pair with --input-format stream-json for repeated NDJSON inputs. The pipe driver uses an empty --print= argument. Independent launch options remain separate from live event names. The decoder has one user branch. The handler runs turns synchronously. Input may be buffered before dispatch. Keep a client-side ledger if you need editable queued inputs.',[func('.runStreamMessages'),func('.handleStreamMessage'),driver('agy-pipe-lines.policy','const PIPE_ARGS')]),
 row('hooks.json','external command','A configured command hook receives event JSON on its own stdin and writes a JSON verdict on its own stdout. Merge the common and specific fields shown below for the flat event used by the pipe. The descriptor also contains an internal wrapper. Its nested HookArgs shape is not the seatd command payload. Match conversationId, rootConversationId, stepIdx and toolCall.id as applicable. The driver adds its own process marker. The timeout and hook selection are configuration, not live commands.',['AGY · hooks.proto @ 158072234','AGY · release notes @ 165267089',driver('agy-hooks-file.policy','function hooksFileOf'),driver('agy-pipe-lines.policy','function hookRunOf')],example={'<group>':{'PreToolUse':[{'matcher':'*','hooks':[{'type':'command','command':'<handler>','timeout':'<seconds>'}]}]}}),
 row('portable hooks.json','plugin compatibility','A separate Agent Plugins 1.1.0 compatibility path includes UserPromptSubmit, SessionStart, PreToolUse, PostToolUse and Stop locally. It excludes remote-agent sessions per release notes. Do not assume the six native hook result shapes for portable plugins.',['AGY · release notes @ 165074330, 165063841'],evidence='release notes'),
 row('ACP stdio','bidirectional','agy acp runs a distinct JSON-RPC 2.0 session server. Use a request id for calls and echo it with either result or error. Notifications have no id. The reader and writer have newline and Content-Length paths. Prefer one consistent framing method. No negotiation was performed. Inspect sessionId separately from requestId, messageId and toolCallId.',[func('(*Stream).ReadMessage'),func('(*Stream).WriteMessage'),func('.parseContentLengthHeader'),'agy help acp',*sr('jsonrpc.Request','jsonrpc.Response','jsonrpc.Error')],shape=shape('jsonrpc.Request','jsonrpc.Response','jsonrpc.Error')),
 row('resume and discovery','launch / ACP','--continue or -c selects the latest conversation. --conversation, --resume and -r select by ID. The bundled notes report rejection of unknown IDs and constraints on visibility of headless runs since 1.6.4. Keep IDs from init. ACP session/load and session/resume use session IDs. Cross-mode ID interchange is unverified.',['agy --help','AGY · release notes @ 165196584, 165036632, 165280836']),
 row('SIGINT · SIGTERM · SIGKILL','operating system','Print sets a signal context for SIGINT and SIGTERM. SIGKILL cannot be handled. A result can say interrupted. Do not depend on a reply after termination. The Stop hook is invoked by AGY and cannot be sent as an input event. Use session/cancel for the ACP session path.',[driver('agy-process.adapter','function endProcess'),driver('agy-process.adapter','interrupt: ()'),'AGY · release notes @ 165286524'],seatd='Interrupt sends SIGINT. Close ends stdin and sends SIGTERM. After a 3000 ms grace the process adapter can escalate to SIGKILL. The turn stop path does not always signal the process.'),
 row('server · hub · remote','separate services','--server attaches to an existing shared CLI server for interactive local sessions. The installed headless guard excludes the print stream from this route. --no-server embeds one. --hub serves a web UI. Remote control and --remote-agent choose other routes. These are launch or service-management surfaces. No extra public print-stream request set was established.',['AGY · diagnostic @ 155085547, headless check @ 264932606','agy --help','agy help server','agy help remote-control'])]
 for r in d['transport']:
  if r['name']=='SIGINT · SIGTERM · SIGKILL':r['sites'].extend(['AGY · signal context @ 264276754, 313815944, 166553496',func('printmode.ExitCode')])
  if r['name']=='server · hub · remote':r['sites'].extend(['AGY · shared attachment @ 264870647, 264932606, 264933504, 155085547'])
  if r['name']=='print / stream-json':r['sites'].extend([func('.runStreamTurn'),func('printmode.(*session).runTurn'),'AGY · serial dispatch @ 264323328, 264324396, 264325784'])
 for r in d['variants']:
  if r['name'] in ['tool_call','tool_call_update']:
   r.update(values=['pending','in_progress','completed','failed'],reply='Track by toolCallId. Permission requests and question forms use their own JSON-RPC IDs.')
   r['sites'].append(func('.sendToolAndInteractionUpdates'))
 for r in d['acp']:
  if r['name']=='session/request_permission':
   r['notes']='Examples in the sender include allow_once and reject_once option kinds. allow_conversation is conditional. Never turn an unanswered prompt into a standing approval. The example follows the seatd ACP helper.'
  if r['name']=='elicitation/create':r['example']={'jsonrpc':'2.0','id':'<same RPC id>','result':{'action':'accept','content':{'<schema property>':'<chosen value>'}}}
 for r in d['hooks']:
  if r['name']=='PreToolUse':r['example']={'decision':'deny','reason':'<reason>'}
  if r['name']=='PreInvocation':r['example']={'injectSteps':[{'userMessage':'<text>'}]}
  if r['name']=='Stop':r['example']={'decision':'continue','reason':'<reason>'}
 d['management']=[]
 for cmd in ['agent','models','agentview','conversations','mcp','plugin','remote-control','server','usage']:
  txt=meta('help',cmd)
  for i,l in enumerate(txt.splitlines(),1):
   if (m:=re.match(r'^  ([a-z][a-z-]+)(?: |$)',l)):
    d['management'].append(row(cmd+' '+m[1],'operator → CLI','Separate management subcommand. '+('May change persistent or running state.' if m[1] not in ['list','status','help','validate'] else 'Inspection or help.'),[f'agy help {cmd} · line {i}'],evidence='help only'))
  for opt in flags(txt,'agy help '+cmd):
   if opt['name'] not in ['--help','-h']:opt['name']=cmd+' '+opt['name'];d['management'].append(opt)
 d['print_commands']=[]
 for x in ['usage','quota','credits','model','effort','skills','permissions','hooks','help','changelog','config','agents','plugin']:
  ref='usage' if x=='quota' else x
  rr=[func('printmode.'+ref+'Report'),func('.MaybeRejectLocalSlashCommand')]
  if x not in ['agents','plugin']:rr.append('AGY · release notes @ '+str(165418355 if x in ['usage','quota','credits','model','effort','skills'] else 165411766))
  if x=='plugin':rr.append('AGY · release notes @ 165128210')
  d['print_commands'].append(row('/'+x,'one-shot print','Use the standalone print route. '+('The plugin report and actions can modify installation state. Inspect subcommand help.' if x=='plugin' else 'Local report. No live model or session setting change is implied.')+' Local commands can be rejected in a multi-turn stream. Check --disable-slash-commands and runtime availability.',rr,evidence='report handler' if x=='agents' else 'report and release notes'))
 d['interactive']=[
 row('queued input · Up / Esc','terminal UI','The editor can recall queued or undelivered input. This is terminal behavior. The stream decoder exposes no UUID to recall, replace or reprioritize.',['AGY · release notes @ 165074847, 165344206',func('.handleStreamMessage')]),
 row('/rewind · /resume · /tasks','terminal UI','Interactive navigation, history and task controls are separate from print JSON. No per-message rewind or background-task stop method appears in the scoped ACP dispatcher.',['AGY · release notes @ 165074936, 165127789, 165309862',func('(*Server).handleRequest')]),
 row('/model · /effort','terminal UI','Interactive selection and completion differ from the one-shot read-only reports. Use launch flags or the ACP advertised option set for programmatic selection.',['AGY · release notes @ 165389039, 165389146','agy --help']),
 row('skills and slash expansion','conditional','Print mode can expand configured skills and slash commands. These names are dynamic. A slash prefix in text does not define a new event or an ACP method. Inspect available_commands_update and init.expanded_commands.',['AGY · release notes @ 165425143, 165418722',func('.MaybeRejectUnsupportedSlashCommand'),*sr('steps.InitPayload')])]
 d['driver']=[
 row('launch and parser','seatd','The driver starts the print stream, adds --dangerously-skip-permissions and repeatable --add-dir, and passes configured --model, --effort and --conversation. It reads init, step_update and result, parses AGY_ERROR on stderr, and uses transcript side information. The pipe source comments mention older 1.6.2 and 1.6.3 builds. Tests with fake children do not verify installed behavior.',[driver('agy-process.adapter','const proc = Bun.spawn'),driver('agy-pipe-lines.policy','function readLine'),driver('agy-process.adapter.integration.test','async function agyThat'),driver('_agy-pipe-records','const update')]),
 row('queue and handover','seatd','When idle, send a user turn. While busy, the driver queues input and can answer a held Stop hook. PreInvocation injects queued userMessage steps. isNow triggers reconciliation under a stopping condition. It is not serialized as a priority. Plan text prefixing is a driver convention.',[driver('agy-hand-over.service','give(message:'),driver('agy-pipe.service','if (message.isNow'),driver('agy-pipe-intake.service','take(): JsonRecord'),driver('agy-pipe-lines.policy','function messageTextOf'),driver('agy-delivery.service.integration.test','withdrawn input stays withdrawn')]),
 row('stop and restart','seatd','A turn stop can deny outstanding asks, stop owned commands and finish locally. An idle pipe or held background work changes that path. A subsequent hook, a boundary reconciliation or a process restart can follow. Settings changes can be deferred to the next process. Preserve the conversation ID and ignore late results from previous processes.',[driver('agy-pipe.service','stop(): void'),driver('agy-pipe-hooks.service','async stopped'),driver('agy-pipe-runner.service','class Agy'),driver('agy-pipe-stop.service.test','a stop leaves a background'),driver('agy-pipe-restart.service.test','a turn that ends as it is stopped')]),
 row('permissions and questions','seatd','Only PreToolUse, PreInvocation and Stop are registered here. The shell wrapper substitutes explicit denial if its marked verdict is absent. The driver holds toolCall.id until answered or withdrawn. It can deliver question text as a denial reason and settle it locally. This convention differs from ACP forms.',[driver('agy-hooks-file.policy','function hooksFileOf'),driver('agy-pipe-asks.service','decide(call:'),driver('agy-pipe.service','decide(call:')]),
 row('adapter-only actions','seatd','The action/name/payload envelope, settings actions such as set_effort, permission, question, interrupt, stop_task, and bridge facts such as turn opened belong to seatd. They are not additional print events or AGY RPC methods.',[driver('agy-session-protocol.service','act(action:'),driver('agy-record.policy','function actionLineOf')])]
 def mapping_row(x,rank,desc,refs):
  table={r['name']:r for k in ['stream','acp','hooks','transport','driver','flags','variants'] for r in d[k]}
  return row(x,'Desktop ↔ AGY',desc,[f'AGY catalog · {key} · {table[key]["sites"][0]}' for key in refs],evidence=rank,fields=refs)
 direct='direct operation';adapt='needs adapter';none='no native equivalent established'
 d['comparison']=[mapping_row(*v) for v in [
 ('text submission',direct,'A text message can start a turn on either interface. The envelope, correlation and lifecycle differ.',['user','session/prompt']),
 ('initialize and capabilities',adapt,'Print emits init. ACP negotiates initialization and session setup separately. Desktop launch confirmations require independent evidence.',['init','initialize','session/new']),
 ('Send Now · update_queued_message',none,'No priority mutation by queued UUID found. ACP can steer with a second prompt. A seatd hook can inject queued input at a later boundary. Neither establishes applied or too_late for an existing item.',['session/prompt','PreInvocation','queue and handover']),
 ('edit or cancel queued input · cancel_async_message',none,'Manage unsent input in the client. RPC cancellation does not imply withdrawal of a delivered user message.',['user','$/cancel_request','session/cancel']),
 ('Stop · interrupt',adapt,'ACP has session cancellation. Print uses lifecycle and process boundaries. A Stop callback is a continuation decision. No still_queued or cancelled UUID list established.',['session/cancel','Stop','SIGINT · SIGTERM · SIGKILL']),
 ('set_model and reasoning effort',adapt,'Launch with model and effort. ACP has a direct model selection and config options. Use the model-specific advertised levels.',['--model','--effort','session/set_model','session/set_config_option']),
 ('resume',direct,'Resume by native ID. Maintain a mapping to the Desktop record. Distinguish replay and cross-transport visibility.',['--conversation','session/load','session/resume']),
 ('can_use_tool and request_user_dialog',adapt,'Map tool, request and user decision separately. A permission outcome, form answer and tool denial reason have distinct meanings.',['PreToolUse','session/request_permission','elicitation/create']),
 ('tools and MCP',adapt,'Print reports tool info. ACP sends calls and updates and accepts per-session MCP configuration. Desktop SDK in-process MCP transport is unresolved here.',['step_update','tool_call','tool_call_update','session/new']),
 ('stream and notifications',adapt,'Translate deltas or ACP updates, usage and terminal outcomes. No one-to-one lifecycle acknowledgement or full Desktop system subtype set is established.',['step_update','result','session/update']),
 ('stop_task and background_tasks',none,'Task ownership and queue policy in seatd do not create a public per-task control in the scanned transports.',['stop and restart','session/cancel']),
 ('end_session',adapt,'ACP session/close and print EOF or process termination have different scopes.',['session/close','EOF'])]]
if __name__=='__main__':build()
