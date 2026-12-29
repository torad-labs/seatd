"""Generate the local print-mode review map. Read metadata only."""
from desktop import here,seat,digest,save
from viewer import e,head
from trace import enclosing,types,calls,call
from scan import gofuncs,gotype,fields,b
import json,re,steering
d,a=[json.loads((here/(k+'.json')).read_text()) for k in ('desktop','agy')]
repo=seat.parents[2]
sources={}
def lookup(data,sections):
 table={}
 for k in sections.split():
  for r in data[k]:table.setdefault(r['name'],r)
 return table
D=lookup(d,'flow controls frames system launch capabilities nested')
A=lookup(a,'stream hooks flags transport hook_types')
go={i:(x,z) for x,i,z,v in gofuncs()}
special={165318138:'release notes · alternate submit',165348449:'release notes · queuedMessages',153720512:'prompt.submit_alternate',257348645:'compare send-immediately',257348704:'compare AlternateQueueMode',257349046:'invoke batch sender from fresh submit',257363074:'invoke same sender for pending input',257340122:'bind shared closure',258148649:'clear transferred batch',155085547:'shared server diagnostic',264870647:'main.main headless selection',264932606:'shouldAttachSharedServer headless guard',264933504:'resolveSharedServerAttachment check',264908352:'main.startDetachedServer',264276754:'signal.NotifyContext call',313815944:'signal 2',166553496:'signal 15',257874345:'optimistic child status change',257874368:'CancelPending assigned',257752105:'Dispatched assigned',263758688:'sendPendingNowCh nonblocking signal',257760465:'TargetUserInputCount read',235754307:'ClientMessageId field assignment',257759471:'pending message association scan',257759648:'dequeue scan',264323328:'synchronous handleStreamMessage call',264315593:'sendUserMessageForFenceWithCTA call',264317738:'pollResponse call',264325248:'unsupported control failure',264325864:'final emission after successful return',264322630:'init call before decoding',264322670:'input decoder call',257715640:'ExtractSubagentInfo call',257715441:'ExtractToolInfo call',264272672:'cleanup cancellation call'}
def native(offset):
 if offset in go:
  name,end=go[offset]
  return f'{name} @ {offset}–{end-1}'
 if offset in types:return f'{gotype(offset)} @ {offset}'
 if offset in special:return special[offset]+' @ '+str(offset)
 name,start,end=enclosing(offset)
 assert start==offset
 return f'{name} @ {start}–{end-1}'
def code(p):
 name,span=p.split(':')
 file='apps/pipe/src/'+('translators/desktop-translator-'+name[1:] if name.startswith('~') else 'adapters/agy-state/agy-'+name[1:] if name.startswith('+') else 'drivers/agy/agy-'+name)+'.ts'
 f=repo/file
 assert int(span.split('-')[-1])<=len(f.read_text().splitlines()),file
 sources[file]=digest(f)
 return file+'#L'+span
def ref(table,x,doc):
 r=table[x];site=r['sites'][0]
 if isinstance(site,dict):site=f"{site['archive']} / {site['member']} @ {site['offset']}"
 anchor='-'.join(r.get('id',x).split())
 if doc=='agy' and x=='Stop':anchor='Stop'
 return dict(name=x,href=doc+'.html#'+anchor,site=site)
groups=[]
def area(slug,title,question):
 groups.append(dict(id=slug,title=title,question=question,topics=[]))
def topic(title,grade,desktop,agy,offsets,files,fact,driver,signal,gap):
 groups[-1]['topics'].append(dict(title=title,classification=grade,desktop=[ref(D,x,'desktop') for x in desktop.split('|')],native=[ref(A,x,'agy') for x in agy.split('|')],implementation=[native(i) for i in offsets],seatd=[code(p) for p in files.split()],observable=fact,current=driver,action_and_confirmation=signal,failure_or_gap=gap))
direct='Native'
join='Needs correlation'
internal='Internal only'
missing='Unverified'
reject='Unsupported on stdin'

area('session','Session and process','Which component owns the work?')
topic('Launch and identify the owner',direct,'launch|initialize|system/init','init|--server|--no-server|--hub',[264332096,264322560,264322630,264322670,264870647,264932606,264933504,155085547,264908352,264276576],
'process.adapter:16-17 process.adapter:55-78 pipe-lines.policy:11-44 connection.adapter:106-153 ~controls.service:33-60',
'Use --print= --input-format stream-json --output-format stream-json. The CLI constructs a backend and enters print mode. The --server diagnostic restricts shared attachment to interactive local sessions. The web UI and detached server are separate paths.',
'seatd starts a CLI child with three pipes, cwd, extra folders and a generated process UUID. It builds a Desktop initialize response and system/init from negotiated wrapper actions and cached state.',
'Bind the Desktop session_id to the init event’s outer conversation_id on this process generation. Inspect init.model, cwd, agent, tools, permission_mode, json_schema and expanded_commands. Track OS PID only for child ownership.',
'No per-setting Desktop delivery confirmation follows from init. Report unsupported launch requirements explicitly. Exact descendant process count and model location are unknown. Do not infer a shared queue from a backend name.')
topic('Resume, fork and close',join,'--resume|fork_conversation|rewind_conversation|end_session','--conversation|--continue|EOF|result',[257810080,257229568,257219040],
'connection.service:57-86 pipe-runner.service:154-185 process.adapter:97-117 pipe-restart.service.test:46-78',
'Resume by chosen ID with --conversation. --continue selects the latest. ForkConversation and RewindConversation are internal operations. No targeted fork or rewind event was found in print input.',
'On unknown-conversation startup the connection can open a fresh one. The watcher starts at the transcript end. The runner may replace a process when its configuration changes.',
'Compare requested and returned conversation_id. Mark a different ID as a separate conversation. Close input, drain streams and account for pending results and exit separately.',
'EOF cannot prove that active work completed. A new ID cannot silently satisfy a resume or fork request. No replay cursor or exact target_message_uuid contract was established.')

area('delivery','Message delivery and Send Now','Does one click send all eligible pending inputs exactly once and in order?')
topic('Write, dispatch and receipt',join,'user|command_lifecycle|correlation','user|step_update|result',[264322304,264322848,264324096,264325696,264313728,257155648,264323328,264315593,264317738,264327648],
'process.adapter:97-111 pipe-turn.service:176-206 ~turns.service:64-120',
'The decoder accepts event=user with message.content. The stream loop calls the turn handler synchronously. Bytes for another line can already be buffered. The internal send occurs inside runTurn. No submission UUID is carried by this input.',
'The process writer returns true before asynchronous flush settles. The driver then sets busy and records given. The translator creates queued from accepted, records dispatched and can echo entered or absorbed. Those are wrapper facts.',
'Keep the Desktop uuid associated with one outstanding write attempt and its process generation. Look for step_type=user_input and subsequent agent_response or tool work when emitted. Bind step_index within conversation_id only.',
'No public dispatch, receipt or started acknowledgement by UUID. Order is only conditional evidence with one unambiguous outstanding input. A flush failure or disconnect may leave delivery unknown. Never match by text or retry blindly.')
topic('New busy input and alternate submission',direct,'user|Send Now|set_message_waiting','user|PreInvocation|Stop',[165318138,165348449,153720512,257331008,257332288,257333280,307998960,257338848,257348645,257348704,257349046,257340122,306222096,258148032,258148649,258149216,257748128],
'hand-over.service:31-39 pipe-intake.service:47-82 pipe-hooks.service:31-81 pipe-lines.policy:46-58',
'Interactive AGY supports mid-turn steering. Alt+M (prompt.submit_alternate) reverses the configured queue choice for one submission. The busy path compares send-immediately with AlternateQueueMode. If eligible, it adds the input to pendingBatch and invokes the batch sender. It may include earlier waiting input.',
'The supervised print path does not invoke the interactive key handler. Busy submissions wait in local intake for PreInvocation.injectSteps or a later turn. The waiting preview alone contains no authorization to submit.',
'When Desktop alone still holds A and B, hand off the ordered group once at a suitable boundary. A live root PreInvocation can carry two userMessage steps. Check for late C and require subsequent evidence of work.',
'A fresh steer is a semantic match. An exact immediate deadline, guaranteed hook, arbitrary key input on a print pipe or safe duplication of already transferred input is unverified. Batch membership can change before the internal drain.')
topic('Native queue and priority',internal,'Send Now|update_queued_message|update_queued_message_v1|interrupt','user|control_request',[309945024,307084688,257335616,257749408,257748128,257759936,257763072,187811488,187811584,262968416,263758656,310109216,263758688,257338848,258148032,258149216,257751520,257752105,257760465,309986960,257363074,257340122,306222096,258148649],
'hand-over.service:31-39 pipe.service:92-125 ~turns.service:77-120',
'The terminal store has PendingInputs, SendingMessages and CanSendPendingNow. SendingMessage has ID, Inputs, Media, Dispatched, Dequeued, AgentMessageID, SessionMessageID and TargetUserInputCount. The terminal setting queuedMessages accepts queue or send-immediately. The Send Now path signals sendPendingNowCh with an empty signal, without a selected ID. It can combine inputs. Dispatched is set before backend submission. Reconciliation checks counts and projected messages.',
'Busy input is pushed into seatd intake. isNow can request reconciliation while stopping. The print writer sends text without priority. AGY’s internal queue is a different path.',
'Let Desktop keep unsent edits. Treat update_queued_message(message_uuid, priority=now) as unavailable unless ownership, identity and a specific outcome can be proven. Do not advertise update_queued_message_v1 on this evidence.',
'No public link between message_uuid and the internal sending ID. No confirmed applied or too_late result. A second write, stopping a turn and resending, or calling a hook cannot establish promotion.')
topic('Local UI targeting',internal,'user|send_task_message|interrupt','user|control_request',[256644320,256644480,257332736,257333280,307998960,257381504,257892928],
'pipe-lines.policy:46-58 process.adapter:55-78',
'Agent View can route active conversation text into handleTargetedUserInput. userInputMsg includes TargetConvID and TargetAccepted. An alternate non-active path exists. sendMessageOrSteerForConv checks a conversation fence. Child input has a separate internal handler.',
'The supervised writer sends event and message. Its exposed user content has no conversation-target or alternate-mode slot. No UI dispatch acknowledgement is exported to the wrapper.',
'Use the process-bound conversation. Distinguish selecting a conversation from selecting one of its pending messages. The UI target path is evidence for native behavior.',
'No supported external control channel into this live print process was established from these methods. Avoid writing terminal keystrokes to the JSON decoder.')
topic('Internal delivery and recall IDs',internal,'command_lifecycle|cancel_async_message|update_queued_message','user|step_update',[235394080,235753792,235754307,309536040,309072192,304344936,307670088,258108768,257756288,257759471,257759648,257752704,235396832,302562176],
'pipe-lines.policy:46-58 pipe-intake.service:47-82 ~turns.service:77-120',
'The backend send path can supply client_message_id. CortexStepUserInput declares client_message_id and is_queued_message. PendingAgentMessagesUpdate carries pending_agent_messages with id, priority and delivery_strategy. An eligible pending ID can be associated by order with an unmatched dispatched entry. A later absence can mark it Dequeued. Internal deletion takes message_id and recipient.',
'The current print writer carries none of these IDs. The wrapper holds its own message UUID for recall while the message is still in intake.',
'Keep ClientMessageId, AgentMessageID, SessionMessageID and Desktop uuid separate. Treat dequeue as a change in pending membership. No equality or public export is established.',
'Neither public input nor StepUpdatePayload exposes client_message_id. Internal recall cannot be assumed to work through print. Counting input steps or observing removal cannot prove receipt or execution of a particular duplicate.')
topic('Steer, edit or withdraw',reject,'cancel_async_message|update_queued_message|Stop','control_request|control_response|PreInvocation|Stop',[257752704,257335424,264324096,264325248,264313536],
'pipe-intake.service:47-80 pipe-hooks.service:31-46 pipe-hooks.service:61-81 delivery.service.integration.test:145-183',
'Print rejects control_request and control_response on an error path that can unwind the stream. Later buffered input may never run. PreInvocation may return injectSteps[].userMessage. Stop may return decision=continue and reason. These are replies to callbacks. Terminal recall exists internally.',
'seatd can remove a UUID before intake consumes it. take() batches messages, marks them given and clears the list when constructing a hook answer. A held Stop can be released. Late arrivals can move to the next turn.',
'Only confirm withdrawal while an unsent owner can atomically remove it. Treat a hook reply as an injection attempt. Require subsequent matching work evidence before reporting an effect.',
'No accepted mutation of a delivered item, no injection receipt by UUID and no guarantee another invocation occurs. Delay or decline edits past handoff. Keep uncertainty visible if cancellation races entry.')

area('tasks','Turn control, subagents and background tasks','Can one child stop while its sibling and the parent keep working?')
topic('Interrupt the root turn',join,'Stop|interrupt|control_cancel_request','Stop|PreInvocation|result|SIGINT · SIGTERM · SIGKILL',[257211840,264270528,264266048,264276576,264276754,313815944,166553496],
'pipe.service:135-157 hook-answers.policy:8-23 pipe-hooks.service:31-81 process.adapter:48-54',
'A future PreInvocation may accept terminationBehavior=terminate. Stop is an AGY callback with fullyIdle, terminationReason, error and continuationActive. Print installs a signal context for SIGINT and SIGTERM. SIGKILL cannot be handled. All three concern the process. stdin has no turn-interrupt control.',
'The driver can deny open asks, request command stops, finish locally and wait for another boundary. A non-idle Stop may be held after the wrapper already reports done. Process close has a separate escalation path.',
'For a cooperative stop, correlate the active root and generation. Wait for a terminal result, inspect finished_reason and reconcile remaining work. Treat a process termination as loss of that owner.',
'No still_queued, cancelled or cancelled_loop_wakeups UUID lists. A held callback may never be reached. Closing the entire process can affect unrelated tasks.')
topic('Identify and follow each subagent',join,'system/task_started|system/task_progress|get_task_output|send_task_message|set_task_model','step_update|HookArgsCommon|PreToolUse|Stop',[224786176,257187232,257187872,257713696,257715640,309447904,257892928,249524768,306426360],
'background.service:82-108 subagents.service:83-121 pipe-output.service:146-160 ~task-facts.service:60-118',
'Read step_update.subagent_info.subagents[] for conversation_id, type_name, role, workspace_uris and optional log_uri. Hooks can carry conversationId, parentConversationId and rootConversationId. Internal subagent metadata includes spawn_step_index, conversation_id and state. The internal store tracks ConvID, Status, Active, CancelPending, Steps and timing, and has HandleSubagentUserInput.',
'The transcript watcher links subagentConversationId to a spawn step. The driver maps step to toolCall.id, tracks seen and running children and can infer a report from a send_message tool request. The translator tracks Desktop task rows.',
'Bind task_id to a unique child conversation in this root. Record the spawn step separately. Attribute progress or output only to that child when present. A parent spawn step ending does not mean the child finished.',
'No child PID follows from conversation_id. Per-child live output, incremental get_task_output(offset), arbitrary follow-up and model replacement lack established print controls. A report attempt does not confirm delivery.')
topic('Stop one child and establish its outcome',internal,'stop_task|system/task_notification|system/task_updated','PreToolUse|PreInvocation|Stop',[257873536,235418272,257874345,257874368,258192512,309447904,249553344,249557056],
'subagents.service:29-46 subagents.service:57-121 hand-over.service:46-90 subagent-stop.service.test:51-91 ~controls.service:121-155',
'Internal CancelSubagent can set Status=killed, Active=false and CancelPending=true before asynchronous backend cancellation. Even that internal status can be optimistic. The internal tool has distinct kill and kill-all handlers. Descendant scope and sibling isolation require testing. A child callback may offer a cooperative stop point. Stop supplies fullyIdle, error and terminationReason where available.',
'seatd marks one child stopping, refuses its outstanding asks, denies its later tools and asks for termination at PreInvocation. A fully idle child Stop can clear it. A separate whole-process path affects siblings and commands.',
'Require an unambiguous live child and root. Keep stop requested distinct from stopped. Wait for child terminal evidence, check errors and watch parent and sibling progress separately.',
'No public stop_task(task_id) or guaranteed next hook. A missing hook, late spawn or vanished owner leaves outcome unknown. Never escalate a single-child request to process termination.')
topic('Background commands and completion',join,'background_tasks|start_shell_task|system/background_tasks_changed|get_task_output|stop_task','step_update|Stop|AGY_ERROR: ',[257900864,257906176,264271520,264266048,296454904,264272672],
'background.service:97-128 connection.adapter:50-90 pipe-output.service:96-113 hand-over.service:62-91 +paths.policy:59-77 process.adapter.integration.test:83-104',
'Native polling checks for root idle with tasks, waits or cleans up on certain exits. Internal KillBackgroundTask exists. The internal taskKey pairs conversationID with index. The driver also recognizes per-task log paths where available. Error details can list tasks with id, description, elapsed_seconds and log_uri. Tool updates carry step_index and state.',
'seatd reads normalized tool_result status RUNNING and backgroundTaskId from the transcript, watches wakeups and can infer the earliest outstanding step. A separate command witness binds call, launch token and process group.',
'Keep backgroundTaskId, child conversation, step, tool call and OS group distinct. Only use an independently verified owned launch for OS-level control. Confirm the specific group ended and reconcile its logical task.',
'An agent becoming idle, an unnamed end step or a disappearing PID cannot establish which task succeeded. No general print task-list, output-offset or selective kill request was found.')

area('asks','Permissions and questions','Which callback is still waiting for an answer?')
topic('Tool permission and cancellation',direct,'can_use_tool|control_cancel_request|hook_callback','PreToolUse|PostToolUse|HookArgsCommon',[264324096],
'hooks-file.policy:24-35 pipe-lines.policy:176-186 pipe-lines.policy:197-217 pipe-asks.service:13-54 pipe.service:216-230',
'PreToolUse supplies toolCall.id, name, args and optional stepIdx. Reply on that hook’s stdout with decision=allow or deny and an optional reason. A PostToolUse hook may return overwriteResult. No permission response is accepted on print stdin.',
'The driver registers PreToolUse, PreInvocation and Stop, starts with the skip-permissions flag, adds a process marker and holds asks by call ID. Withdrawal checks the actual waiting run. It has a separate denial wrapper.',
'Map Desktop request_id and tool_use_id to one waiting hook, root, child and generation. Reply once while active. On cancellation invalidate that exact association. Check ensuing tool occurrence or denial separately.',
'Native hook failure can fail open depending on scope. Never infer approval from silence or reuse a decision after withdrawal. Desktop updatedPermissions and persistent rules have no established one-to-one translation.')
topic('Questions, elicitation and replies',internal,'request_user_dialog|elicitation|can_use_tool','PreToolUse|Stop',[256672160,256675424,256675744,235432736],
'pipe-asks.service:13-46 pipe.service:128-134 pipe-output.service:68-82',
'AGY has internal RespondToAskQuestion and child response or skip methods. A tool request may expose a question through its arguments. No native question-answer input event was established.',
'The driver can encode an answer as a denial reason and settle the call locally. This is a convention specific to that tool path.',
'Keep dialog_kind, payload or requested_schema and the waiting identity. Only answer a recognized callback according to its actual contract. On withdrawal, retire the UI request.',
'A tool denial does not prove acceptance of a form answer. Do not silently turn text into a permission grant or inject an answer into a different turn.')

area('replies','Streaming and recovery','What proves completion after a broken pipe?')
topic('Deltas, results and exits',direct,'stream_event|assistant|result|turn boundary','step_update|result|AGY_ERROR: ',[257713696,264194208,264266048,264325864,264313536,264276320],
'pipe-lines.policy:60-100 pipe-output.service:84-117 pipe.service:194-214 pipe.service:280-295 ~turns.service:180-202',
'Append agent_response.text_delta in arrival order. step_update.state can be ACTIVE, DONE or ERROR. result includes status, finished_reason, response, usage, error and optional structured_output. An AGY_ERROR marker may arrive separately on stderr. The print exit mapper returns 0 for no error, 2 for two command error cases, 3 for AgentError and 1 otherwise. Signals and startup paths can differ.',
'The parser trims a terminal newline and treats a non-ACTIVE step as ended. Transcript output may suppress repeated deltas. The translator may echo an owed opener on success without observing its read.',
'Use generation, conversation_id and step_index. Hold one terminal outcome per unambiguous turn. Check status and finished_reason together. Keep interrupted, timed out, failed and successful separate. Avoid emitting final response text twice.',
'A step ending cannot close the turn. Process exit alone proves no logical outcome. Partial output, conflicting terminal signals or an ambiguous owner require an incomplete result.')
topic('Disconnect, replay and late records',join,'command_lifecycle|result|--replay-user-messages','init|--conversation|HookArgsCommon|EOF',[264322848,264266048],
'connection.service:74-106 connection.adapter:137-153 pipe-turn.service:217-266 pipe-runner.service:109-171 delivery.service.integration.test:184-210 pipe-restart.service.test:91-113',
'Hook metadata includes transcriptPath. A resumed CLI names its conversation. No print input field specifies last-seen sequence, idempotency key or delivery receipt.',
'seatd watches normalized transcript steps, polls to reconcile missed lines and separates late terminal records. A replacement process supersedes the old one. A resumed watcher can start at the end.',
'Fence records by process generation. Reconcile only known conversation and step evidence. Report delivery unknown when a write may have escaped. Ask for a deliberate retry only after surfacing that risk.',
'A reconnect cannot establish whether an identical message ran. Step index is no cross-rewind guarantee. Do not replay old text, old decisions or old results into the next live turn.')

topic('What a transcript can corroborate',join,'command_lifecycle|user|result','HookArgsCommon|step_update',[189588672,198774464,198776064,308576736,296757736],
'+paths.policy:9-10 +paths.policy:59-77 +state.adapter:149-185 connection.adapter:137-153 connection.service:74-106 pipe-output.service:105-159',
'The artifact writer has transcript.jsonl and transcript_full.jsonl paths under .system_generated/logs. Step summaries can contain step_index, source, type, status, exit_code, error_code, model, response_id, token counts, tool_calls and truncated_fields. The writer can append or rewrite.',
'The connection watches the full transcript and normalizes planner, tool result and wakeup records. A poll may fill in delayed step or call information. These derived records differ from the public stream.',
'Use only authorized conversation-scoped evidence. Check for replacement, truncation, changed steps and conflicting generations before treating a cursor as current. Corroborate a known step without copying payloads.',
'The summary declaration has no client_message_id. Its tool call summary declares name and args only. No stable one-to-one identity, guaranteed freshness or immutable offset follows. No transcript contents were read for this analysis.')

area('workspace','Prompt contents and workspace','What actually reaches the model?')
topic('Text, files, images and attachments',direct,'user|prefetch_attachments|read_file|add_directory|set_cwd','user|--add-dir|--project|init',[264301536,257712672],
'connection.service:88-94 connection.adapter:142-154 pipe-lines.policy:32-58 process.adapter:62-78',
'The live user decoder accepts a string or text blocks. Cwd and repeated --add-dir select workspace access at launch. init.cwd reports the starting directory. Listing a path in text cannot confirm file access.',
'The prompt path concatenates text from blocks. A separate attached-file adapter can persist material. Launch passes folders and cwd to AGY.',
'Preserve text order. Validate workspace identity. Distinguish an authorized, staged file reference from actual native media. Only report access after an attributable read or tool outcome.',
'Raw image, document, base64 and Desktop attachment objects are unverified on this input. No in-session mount, cwd or remote file request was identified. Do not silently drop media.')
topic('Context, instructions and media',join,'initialize|system/compact_boundary|seed_read_state','PreInvocation|SessionStart|HookInjectedStep|HookUserMessage',[257712672],
'pipe-intake.service:23-82 connection.adapter:44-48 hooks-file.policy:24-35',
'HookInjectedStep declares systemMessage, ephemeralMessage, userMessage, hookUserMessage and checkpoint among other fields. HookUserMessage has content and media. These are hook declarations.',
'The driver injects marked instructions and context, remembers held marks and can restore marks through transcript inspection. SessionStart is outside its three registered events.',
'Scope context to the intended conversation and hook. Report what was supplied separately from acceptance. Check later transcript evidence where available.',
'Media in a hook declaration does not establish usable file transport or model consumption. No native confirmation matches all Desktop initialize fields, context persistence or file-read cache semantics.')

area('tools','Tools, output, diffs and MCP','Which effects are attributable to a call?')
topic('Observe a tool lifecycle',join,'tool_progress|tool_use_summary|can_use_tool|get_workspace_diff','step_update|PreToolUse|PostToolUse',[257713696,264194208,257715441],
'pipe-output.service:96-115 pipe-output.service:146-160 pipe-lines.policy:176-214 hooks-file.policy:24-35',
'step_update can expose tool_name, tool_info.name, parameters, output, error, state and duration_seconds. Hooks expose toolCall.id, args and stepIdx. PostToolUse can provide result and error.',
'seatd associates step with call ID and owner, deduplicates answered steps and can use a normalized transcript tool_result. It does not register PostToolUse on this path.',
'Join only matching root or child conversation, process and step. Keep parameters separate from output. Require a specific result for completion and concrete change evidence for a file diff.',
'ToolInfo has no declared call ID. A missing hook or reused index can break correlation. A tool invocation alone cannot prove a write, patch, permission or working-tree state.')
topic('MCP and host interactions',missing,'MCP exchange|mcp_set_servers|mcp_message|mcp_call|mcp_status|hook_callback','init|control_request|PreToolUse',[264324096],
'requests.service:55-82 session-protocol.service:42-68',
'init.tools advertises tool names. Configured tools can surface through ordinary progress and hook decisions. The CLI has independent MCP management subcommands.',
'The wrapper tracks outstanding SDK requests for reply_mcp and reply_hook and uses internal action records. These are distinct from the AGY child pipe.',
'Only expose the tool names actually advertised. For a host exchange preserve request_id, server_name and inner message.id independently. Fail unsupported routes explicitly.',
'No evidence for a live host JSON-RPC relay or dynamic mcp_set_servers over native print. A tool name or a local management action cannot establish this contract.')

area('settings','Settings, status and errors','Which changes apply now, and which wait for another process?')
topic('Model, effort and permission policy',direct,'set_model|set_max_thinking_tokens|set_permission_mode|update_settings|get_settings','--model|--effort|--mode|--settings|--dangerously-skip-permissions|init',[256931584,264324096],
'pipe-lines.policy:32-53 process.adapter:62-78 pipe.service:88-92 pipe-runner.service:172-205 ~controls.service:85-119',
'At launch select --model, --effort, --mode and --settings. Help lists accept-edits, auto and plan. init identifies model and permission_mode. Runtime SetModel exists inside the store.',
'The driver supplies model and effort at launch, can defer changes to a replacement process and prefixes plan text. A skip-permissions launch flag changes reliance on hooks.',
'Separate requested, pending and observed configuration. Check init after an intentional restart or resume. Treat effort refusal as a rejected choice. Confirm policy before offering sensitive tools.',
'No typed live model, effort or mode setters were found on print stdin. Effort has no dedicated init acknowledgement. Plan text cannot confirm mode. Do not equate a thinking-token budget with a specific effort level.')
topic('Usage, compaction, throttling and errors',join,'get_usage|get_context_usage|get_status|rate_limit_event|system/compact_boundary|system/api_retry','step_update|result|AGY_ERROR: |HookCheckpoint',[224774112,264266048,264308608,264198368,224747904],
'pipe-output.service:45-53 pipe-output.service:135-145 pipe-runner.service:109-154 pipe-intake.service:23-35 pipe-lines.policy:187-195',
'Step and result usage may include input_tokens, output_tokens, thinking_tokens, cache_read_tokens and total_tokens. The result builder counts user inputs and aggregates usage over the available step snapshot. total_tokens sums input and output there. A checkpoint step exists. Error metadata includes status, error_code, code_kind, retryable, error_id and reason.',
'The driver accumulates usage and recognizes certain effort or unknown-conversation failures. Compaction can clear held context marks. The wrapper’s displayed state and usage can include cached or derived values.',
'Report usage with its actual scope. Prefer an attributable final total and avoid adding step and result totals twice. Never sum overlapping snapshots across turns. Preserve the native error category. Treat retryable as advice, independent of delivery certainty.',
'No complete live rate-limit stream, dollar cost, remaining context, compact-boundary token counts or Desktop retry schedule was proven. A checkpoint alone cannot confirm each of these.')

stages=[
('1 · Local attempt','Desktop uuid and process generation','Pipe write accepted locally. Flush can still fail.'),
('2 · Dispatch','Internal send path','Stream handler enters runTurn and later sends to backend. No public per-input dispatch notification.'),
('3 · Receipt','Conditional user_input step','Conversation and step are visible if emitted. No UUID acknowledgement.'),
('4 · Work','agent_response or tool activity','Evidence of work in that conversation. Unique attribution requires a known turn.'),
('5 · Outcome','result.status and finished_reason','Step DONE, hook Stop, wrapper finish and OS exit are separate boundaries.')]
trials=[
('Two pending messages, one click','A and B have distinct UUIDs and identical text. Verify both once and in order, without interruption. Repeat with distinguishable text. Race C against the drain and check it is neither lost nor incorrectly included.'),
('Late Send Now','Race the request before handoff, while buffered, after observed work and after result. Expect no duplicate submission and no fabricated applied or too_late.'),
('Ambiguous write and reconnect','Break after write before flush or evidence. Resume by ID. Delay the old result. Require visible uncertainty, no automatic replay and no completion of a newer turn.'),
('Two children and one stop','Keep parent, A and B active. Target A before its first hook and again while waiting on a tool. Require A-specific terminal evidence and continued B and parent activity. Repeat without another hook.'),
('Process exit versus success','Cover clean exit without result, ERROR with text, result before exit, non-idle Stop, interrupted and late stderr. Require at most one attributed terminal outcome.')]
def render():
 steering_rows=steering.collect()
 data=dict(steering=steering_rows,desktop_version=d['version'],agy_version=a['version'],agy_sha256=a['sha256'],desktop_archives=d['archives'],seatd_revision=a['seatd_source']['revision'],seatd_files=sources,scope='Native print stream, command hooks and supervised process only. Static evidence. No runtime tests.',areas=groups,delivery=stages,future_checks=trials,direct_calls=[dict(offset=n,caller=enclosing(n)[0],callee=call(n)) for n in calls])
 save('process-map.json',data)
 out=[head('Who owns the work?'),'<p><a href="operations.html">Search every operation and native record →</a><a href="operations.html#steering">Compare steering paths</a></p>','''<style>
 h2{border-top:2px solid #00675c;padding-top:.8em}h3{margin:.2em 0}table{border-collapse:collapse;width:100%;font-size:.94em}td,th{text-align:left;vertical-align:top;padding:.55rem;border-bottom:1px solid #c7d0ce}th{color:#005f57}section{scroll-margin-top:6rem}.route{font-weight:600;padding:.8rem;background:#e6efeb}nav{font-size:.86em;gap:.4em}article{margin:1rem 0;padding:1rem;background:#fff;border-left:3px solid #a6bcb6}article p{margin:.55em 0}address{overflow-wrap:anywhere}.tag{color:#785214;font-size:.86em}details{border:0}summary{padding:.3em 0} @media(max-width:600px){nav{position:static}table{font-size:.8rem}td,th{padding:.25em}article{padding:.75em}} @media print{nav{position:static}article{break-inside:avoid}}</style>
 <small>DESKTOP 20.3155.2 &nbsp; / &nbsp; AGY 1.6.5 &nbsp; / &nbsp; PROCESS REVIEW &nbsp; · &nbsp; <a href="process-map.json">Structured data</a></small>
 <p class="route">Desktop UI ⇄ seatd process wrapper ⇄ AGY print process → backend and work</p>
 <p>Desktop owns UI and unsent edits. AGY owns execution. The proposed wrapper supervises the child and correlates observable work. Keep identifiers and unresolved attempts, without creating another authoritative session or queue.</p>
 <aside><p><strong>Decision for review</strong> · Both Desktop and the AGY terminal can release a group. Desktop chooses eligible waiting IDs. AGY drains its current pending batch. The supervised print process does not expose that button. A live hook can carry an ordered group only if ownership is clear. Preserve duplicate inputs and do not interrupt or resend to simulate promotion.</p></aside>
 <p>Read-only findings from installed code, declarations and driver fixtures. No live verification. Open evidence under each operation for exact locations. The status label applies to the operation and mode described. Native UI support and wrapper reachability are separate.</p>''']
 out.append('<nav>'+''.join(f'<a href="#{g["id"]}">{n} {g["id"].title()}</a>' for n,g in enumerate(groups,1))+'<a href="#tests">Checks</a></nav>')
 out.append('<h2>What a write proves</h2><table><tr><th>Boundary</th><th>Key or signal</th><th>Limit</th></tr>'+''.join('<tr>'+''.join('<td>'+e(x)+'</td>' for x in st)+'</tr>' for st in stages)+'</table>')
 out.append('<p>stdin carries user records. stdout carries init, step_update and result. stderr may carry AGY_ERROR. Each hook command has separate input and reply streams. The current wrapper also watches transcript steps and command launches.</p>')
 out.append(steering.show(steering_rows))
 for n,g in enumerate(groups,1):
  out.append(f'<section id="{g["id"]}"><h2>{n} · {e(g["title"])}</h2><strong>{e(g["question"])}</strong>')
  for t in g['topics']:
   out.append('<article><small class="tag">'+e(t['classification'])+'</small><h3>'+e(t['title'])+'</h3>')
   for key,label in [('observable','AGY'),('current','seatd today'),('action_and_confirmation','Action and proof'),('failure_or_gap','Limit')]:
    out.append('<p><strong>'+label+'</strong> · '+e(t[key])+'</p>')
   out.append('<small>Desktop &nbsp; '+''.join(f'<a href="{e(x["href"])}">{e(x["name"])}</a>' for x in t['desktop'])+'</small>')
   out.append('<details><summary>Evidence and native records</summary>')
   for x in t['desktop']+t['native']:out.append(f'<address><a href="{e(x["href"])}">{e(x["name"])}</a> {e(x["site"])}</address>')
   for site in t['implementation']+t['seatd']:out.append('<address>'+e(site)+'</address>')
   out.append('</details></article>')
  out.append('</section>')
 out.append('<section id="tests"><h2>Verification plan · not run</h2><ol>'+''.join('<li><strong>'+e(n)+'</strong> · '+e(x)+'</li>' for n,x in trials)+'</ol></section>')
 out.append('<p>AGY locators are decimal file bytes in ~/.local/bin/agy. Desktop bytes are relative to the named archive member. Driver lines are relative to products/temple/seatd. Source digests are in the JSON. Inspect the catalog records for field variants and routing conditions.</p></main></body></html>')
 (here/'process-map.html').write_text('\n'.join(out))
 print(len(groups),'areas,',sum(len(g['topics']) for g in groups),'operations,',len(sources),'seatd files')
if __name__=='__main__':render()
