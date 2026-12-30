"""Declarative semantic inventory. The adapter descriptions are research, not executable routing."""
classes={'N':'native','C':'composed','I':'internal only','U':'unknown','X':'unsupported on specified route','H':'host only','R':'reference only'}
# Evidence profiles. Keys denote record shape, availability and the verification boundary for an operation.
profiles={}
def profile(k,mode,refs,offsets,mechanism,confirm):
 profiles[k]=dict(mode=mode,records=refs.split('|') if refs else [],offsets=offsets,mechanism=mechanism,confirmation=confirm)
profile('session','print startup','init|--conversation',[264322630,264322670],'Start or resume and read the outer conversation_id and init metadata.','Compare identity, model, cwd and tools. Confirm only reported settings.')
profile('launch','process','--settings|init',[264332096],'Supply supported launch configuration before starting the owned process.','Check init and startup errors. A successful spawn does not confirm settings.')
profile('version','metadata','',[],'Use isolated version metadata from the selected executable.','Match the version and pinned file digest independently of any live session.')
profile('end','process','EOF|result',[264322848,264276320],'Close input and drain both streams for the owned generation.','Check process exit independently from each result.status and finished_reason.')
profile('user','print input','user|step_update',[264323328,264324396,264315593],'Send event=user with message.content. The decoder can buffer ahead of a serial turn handler.','A write is an attempt. Look for attributable user_input, work and result. No UUID receipt is declared.')
profile('batch','terminal or conditional hook','PreInvocation|Stop|user',[257349006,257349046,257363074,258148649,257748778,264323328],'Interactive submit can drain pendingBatch. A live root hook can receive ordered injectSteps[].userMessage if Desktop still owns every selected input.','Watch subsequent input and work. No public per-ID applied acknowledgement. Unknown ownership rules out resubmission.')
profile('recall','terminal store','user|control_request',[257361223,257752704,235396832],'The terminal store can recall pending inputs and attempt deletion using its internal message ID.','Only local removal before handoff is conclusive without native confirmation. Loss of queue membership is ambiguous.')
profile('stop','hook or process','PreInvocation|Stop|result',[257211840,264276754],'Request cooperative termination at a future invocation. Process termination has whole-owner scope.','Seek interrupted or terminal outcome for the same root, then account for surviving tasks.')
profile('fork','terminal store','--conversation|/rewind · /resume · /tasks',[257229568,257219040],'Native fork and rewind exist internally. Resume alone does not create a branch.','Require the intended source, checkpoint and actual branch identity or a verified rewind outcome.')
profile('state','transcript','HookArgsCommon|step_update',[198776064,308576736],'An authorized transcript can supplement stream steps. The writer can append or rewrite.','Corroborate conversation, generation and step. A cursor or matching text alone cannot prove identity.')
profile('usage','print output','result|step_update|/usage',[224747904,264198508],'Read usage in its actual scope. A result can aggregate the available step snapshot.','Do not sum overlapping snapshots. Check input_tokens, output_tokens, thinking_tokens and cache_read_tokens.')
profile('error','stderr and result','AGY_ERROR: |result',[264313536,264276320],'Inspect short_error, error_code, retryable and result.error.','Correlate process generation and terminal evidence. Retryability never proves non-execution.')
profile('progress','print output','step_update',[257713696,264194208],'Observe conversation_id, step_index, state, step_type and text_delta in order.','Verify ACTIVE, DONE or ERROR within a step. Confirm turn outcome separately.')
profile('result','print output','result|AGY_ERROR: ',[264196800,264325864],'Read status, finished_reason and response. Preserve partial output and error state.','Use a single attributed terminal result. Exit or one completed step is insufficient.')
profile('tool','print and hooks','step_update|PreToolUse|PostToolUse',[257715441,264194208],'Join step_index with hook stepIdx and toolCall.id within the right conversation. ToolInfo includes parameters, output and error.','Require attributable output or error. Presence of a tool or invocation does not establish its effects.')
profile('child','print and hooks','step_update|HookArgsCommon|Stop',[257715640,224786176,309447904],'Observe subagent_info.subagents[].conversation_id and hook parentConversationId and rootConversationId.','Look for the named child’s progress or terminal evidence. Spawn DONE and process PID do not identify completion.')
profile('childinput','terminal store','step_update',[257892928,257893511],'A child input path accepts target conversation context internally.','Require child-specific acceptance and follow-up. Sending to the root cannot stand in for delivery to the child.')
profile('taskstop','conditional child hook','PreToolUse|PreInvocation|Stop',[257873536,257874345,257874368,235418357,257900864],'Internal child and task cancellation exist. A known child can be denied tools and asked to terminate at its next invocation.','Check a targeted outcome, error and sibling continuity. CancelPending, a killed label or a request alone is insufficient.')
profile('bg','transcript and hooks','Stop|step_update|AGY_ERROR: ',[257906176,296454904,264266048],'Track a background task at conversation and step, plus a witnessed task identity when available.','Confirm a named task status. Root idle, parent step end and child process exit are different facts.')
profile('ask','hook','PreToolUse|PostToolUse',[257967456,235428896],'Handle the actual waiting toolCall.id and return decision and reason on the same callback.','Commit a single supported callback reply. Verify effect separately. Retire withdrawn or obsolete hooks.')
profile('question','terminal store or tool hook','PreToolUse|Stop',[256672160,256675424,235432736],'Internal question responders exist. seatd can encode text in a tool denial reason for a known question path.','A denial is not proof of a structured answer. Require a matching live question and evidence of resolution.')
profile('hooks','hook process','HookArgsCommon|PreToolUse|PreInvocation|Stop',[158072234],'Configured callbacks receive independent JSON input and return event-specific JSON.','Match hookEventName, conversationId, executionId and any toolCall.id. Check effects independently.')
profile('model','launch and terminal','--model|--effort|init|/model|/effort',[256931584,257404096,235412320],'Launch with a model and supported effort. Model and effort setters exist internally. Local reports are separate operations.','Read init.model and relevant refusal or report. No per-change print acknowledgement for effort.')
profile('mode','launch and terminal','--mode|init|/permissions',[256906720,235408384],'Select the launch mode. The store has a permission setter and backend policy state.','Compare init.permission_mode and actual policy scope. Similar mode labels are insufficient.')
profile('workspace','launch and internal backend','--add-dir|--project|init',[235372000,264373856],'Supply cwd or repeat --add-dir for a new process. AddWorkspaceDir also exists internally.','Confirm starting cwd. Require separate proof for each accessible root and trust decision.')
profile('file','workspace','--add-dir|user|HookUserMessage',[257712672],'Text and workspace paths are available. Hook media fields are separate declarations.','Only a specific access or transport result establishes a read, upload or attachment.')
profile('mcp','management','mcp|mcp list|init|step_update',[264324096],'AGY has MCP management and tool discovery. Print does not expose Desktop SDK control tunnelling.','Use actual configured server and advertised tool evidence. Do not fabricate a correlated JSON-RPC result.')
profile('plugin','management','plugin|plugin list|/plugin',[],'Inspect the separate plugin management surface. A live print plugin RPC was not established.','Verify inventory and new session visibility independently. Do not change persistent state as a control reply.')
profile('remote','separate service','remote-control|--remote-agent|--server',[155085547],'Separate remote session and service features exist. Shared --server attachment is restricted to interactive local sessions.','Require an explicit matching remote host protocol. A server flag cannot acknowledge a Desktop attachment.')
profile('config','one-shot or launch','/config|--settings|init',[],'Read a local report or supply launch settings. No arbitrary patch command appears in the print decoder.','Separate requested state, pending launch and observed effective settings.')
profile('host','Desktop','',[],'Keep this responsibility with the initiating host. Do not serialize it as AGY input.','Only a host-specific handler can confirm this operation.')
profile('unsupported','print boundary','control_request|control_response|user',[264324096,264325248],'The print dispatcher has a user input path and an error path for the two control envelopes.','Do not forward the control. Use an explicit unsupported outcome if a response is owed.')
profile('preview','host signal','user|PreInvocation',[264324096],'Waiting preview state remains on the host. Never turn preview text or image counts into a submission.','A preview does not transfer ownership or justify reporting a user echo.')
profile('unknown','unverified','init|step_update|result',[264324096,257713696],'No corresponding typed operation was identified in the inspected print and hook surfaces.','Keep the feature unavailable pending an attributable native signal or documented interface.')
profile('catalog','reference','',[],'Historical or classification information only.','No live command or reply follows from this entry.')
spec={}
def bind(section,rows):
 for line in rows.strip().splitlines():
  names,op,rank,key,text=line.split(' ',4)
  for name in names.split(','):
   assert (section,name) not in spec
   spec[section,name]=(op if ',' not in names else op+'.'+name,rank,key,text)
bind('out','''
add_directory workspace.extend C workspace Add mount_path through launch roots where authorized. No hot mount acknowledgement.
apply_flag_settings settings.apply_flags C config Project recognized values into the next launch. Preserve unresolved flags as pending.
ask_about_blocked_call permission.explain_block U ask A blocked-call explanation requires its original decision context. A fresh permission challenge is different.
ask_remote_control remote.elicit U remote Remote schema, URL and elicitation identity require a compatible remote responder.
ask_remote_control_permission remote.authorize U remote Do not turn remote-host authorization into a local tool decision.
background_tasks task.background U bg Observing already backgrounded work does not detach the requested tool_use_id.
cancel_async_message input.withdraw I recall Withdraw only while ownership is certain. Desktop message_uuid and optional task_id do not identify an internal pending record.
channel_enable mcp.enable_channel U mcp Server enablement alone does not establish message channel capability.
check_network_request network.check U ask A network policy verdict is distinct from approval of a tool that may use the network.
claim_session session.claim C session A resume can open an identified conversation. No atomic transfer or merged initialize reply was established.
claude_authenticate,claude_oauth_callback,claude_oauth_wait_for_completion identity H host Claude sign-in is scoped to its own provider. Keep credentials and callbacks outside AGY.
decide_held_peer_message peer.decide U batch A peer-held delivery decision requires peer identity and its original hold reason.
detach_browser_host browser.detach H host Release the offering browser host. No child process shutdown is implied.
detach_tool_host remote.detach U remote Match the original environment and host epoch before any detach.
end_session session.close C end End the owned print conversation process. Preserve reason and report unresolved work.
export_conversation conversation.export C state A transcript is partial corroboration. No complete Desktop export format is established.
file_suggestions workspace.suggest U file A query for path completion should not trigger an agent turn.
fork_conversation conversation.fork I fork Branching exists internally. target_message_uuid and title require a resolved native checkpoint.
generate_session_title conversation.suggest_title U session Title generation and persist are separate from a local display rename.
get_binary_version runtime.version N version Report the installed AGY build under its own identity. Keep Desktop protocol version separate.
get_chrome_browsers,get_chrome_dialog browser H host Device discovery and picker state belong to the browser integration.
get_context_usage context.usage C usage Tokens observed do not establish remaining context window or the requested detail breakdown.
get_hooks_listing hook.list C hooks The standalone /hooks report can describe configured handlers. Active callback IDs are distinct.
get_memory_dialog memory.inspect H host Desktop memory dialog state and outside-file consent need their own UI integration.
get_plan plan.read U state A plan mode or transcript text does not identify a structured current plan.
get_sandbox_dialog sandbox.inspect H host A launch sandbox flag cannot supply an interactive sandbox dialog.
get_settings settings.read C config Report only fields with an equivalent scope and an actual observed value.
get_skills_dialog skills.list C config The /skills report and init expanded commands are partial inventories. Preserve UI-specific metadata separately.
get_spend_tags accounting.tags.read U usage Usage counters do not reveal a billing-tag dictionary.
get_status session.status C session Derive limited readiness from init, pending hooks and steps. Preserve unknown busy and task states.
get_task_output task.output C bg Use an attributable task output source. The Desktop offset and liveReply cursor need stable log identity.
get_usage accounting.usage C usage Result totals or a standalone usage report cannot substitute for all skip_rate_limits and skip_behaviors semantics.
get_workspace_diff workspace.diff U tool Tool changes may evidence individual edits. No verified uncommitted_hunks snapshot.
host_sleep_notice host.sleep H host Host power state must not be treated as a model prompt.
initialize session.negotiate C session Construct only supported capabilities. AGY initiates metadata and does not acknowledge the 35 Desktop request fields individually.
interrupt turn.interrupt C stop Keep cancel_queued, spare_background_tasks, send_now and UUID filters independent. No native cancellation list was found.
launch_fork job.fork U fork A Desktop job with a restricted tool set differs from branching an existing conversation.
list_directory workspace.list U file A model-invoked listing does not implement a client-controlled directory request.
list_permission_rules permission.list C mode Inspect a scoped permissions report. Do not infer all managed rules.
mcp_app_servers mcp.list_apps U mcp Configured servers do not imply support for Desktop application surfaces.
mcp_authenticate,mcp_clear_auth,mcp_oauth_callback_url mcp.identity H host Keep server authentication state scoped to its management owner and callback. No authority to transplant it.
mcp_call mcp.invoke U mcp The client cannot infer support for arbitrary tool invocation, expiry, permission checks or file exchange from a tool list.
mcp_message mcp.to_agent X mcp Preserve server_name and message.id. No print route was found to inject a hosted server response or notification.
mcp_read_resource mcp.resource U mcp A configured tool is insufficient to implement a client read by serverName and uri.
mcp_reconnect mcp.reconnect U mcp A server lifecycle change is separate from restarting the model process.
mcp_set_servers mcp.configure C mcp Management add and remove exist. They do not atomically replace a session server set or acknowledge background connection.
mcp_status mcp.status C mcp mcp list is inventory evidence only. Do not supply connection or configuration-error state without proof.
mcp_toggle mcp.enable C mcp Separate enable and disable commands exist. Verify scope before treating either as a per-session toggle.
message_rated feedback.rate H host A message rating belongs to its original surface and messageUuid.
notify_remote_control remote.notify U remote Delivering a notification to a remote control client requires an addressed channel.
offer_browser_host browser.offer H host Host registration requires a compatible browser bridge.
prefetch_attachments attachment.stage U file Staging files, including selective refresh, is distinct from telling a model their paths.
prompt_draft_activity composer.draft H host Keep draft presence local. Respect no_model_request.
read_file workspace.read U file Require exact path, encoding, range and upload scope. A model request cannot substitute for a bounded client read.
reload_output_styles styles.reload H host Output style registry belongs to the host or SDK.
reload_plugins plugin.reload U plugin No live reload with additions, cache-impact and busy refusal semantics was confirmed.
reload_skills skills.reload U config A listing or terminal reload command does not confirm hot reload in the running print process.
remote_control remote.attach U remote A separate native service does not establish Desktop bridge_session_id or reattachment semantics.
remote_tools_announce remote.tools U remote Host instance, worker epoch and plumbing declarations need an authenticated host exchange.
rename_session conversation.rename I session Internal RenameConversationByID exists. No matching live print command. A local title change is display-only.
report_under_notice feedback.report H host Report submission belongs to its originating service. Do not use a model turn.
rewind_conversation conversation.rewind I fork Internal rewind does not establish UUID resolution, safeguards, held input or compaction behavior.
rewind_files workspace.restore U file Restoring files with dry-run semantics requires an attributable snapshot and a change preview.
sandbox_host_command sandbox.run U tool Host command execution and tool progress are distinct. Never synthesize an execution request from text.
seed_read_state workspace.seed U file A host mtime cannot assert that AGY read a particular version.
select_chrome_browser browser.choose H host Browser device selection requires the provider of the device list.
send_task_message task.follow_up I childinput Resolve task_id to the child conversation. Side chat, after_stop, files and uuid delivery remain unverified.
set_account_disabled_plugins plugin.account H host Account policy must stay separate from local installation state.
set_chrome_browser_hints browser.preferences H host Keep local device hints with the browser host.
set_cwd workspace.change C workspace Start in the chosen authorized directory when a new process is intended. No live trust or path transition confirmed.
set_hook_idle hook.idle U hooks A completed hook reply says nothing about a matcher becoming idle across future calls.
set_host_prompt_open composer.open H host Track the host prompt surface without manufacturing agent work.
set_max_thinking_tokens reasoning.budget U model Effort is a choice of reasoning level. A numeric maximum and thinking_display require independent support.
set_mcp_permission_mode_override mcp.policy U mode Do not widen a server-specific policy into a global permission mode.
set_message_waiting input.preview H preview Treat waiting and optional uuid, text and image_count previews as state only. The user message may still be held entirely by Desktop.
set_model model.select C model A launch setting can select a model. Native internal setters exist. Do not acknowledge a hot change without observing it.
set_peer_delivery peer.policy U batch No messaging policy for addressed peers was established on the stream.
set_permission_mode permission.mode C mode Preserve effective mode and decline unsupported manual, auto or bypass transitions. No live setter on stdin.
set_prompt_suggestions_paused composer.suggestions H host Pausing hints does not stop or suspend a native turn.
set_spend_tags accounting.tags.write U usage No mutation of provider billing tags was identified.
set_task_model task.model U child No verified targeted model or effort change for a running child. A root launch flag affects a different scope.
side_question question.side I question Internal SendSideQuestion exists. A root user event may advance the main conversation and cannot substitute.
start_shell_task task.shell U bg Observing a spawned command does not create a client launch interface with args, cwd, env and timeout.
stop_task task.stop C taskstop Select by task_id and verified owner. Never widen a targeted request to a whole process.
submit_feedback,submit_survey_feedback feedback H host Retain the originating feedback contract. No equivalent native model input.
ultrareview_launch review.run U fork No equivalent job acceptance, confirmation and tool scope was established.
update_queued_message input.promote I batch One click can join deferred inputs with next and then request now. Local applied may mean a host reorder. Reorder-only uses before_message_uuid. AGY has the group effect internally. No live print mutation or per-ID receipt.
update_settings settings.patch C config Apply only recognized launch options at a confirmed process boundary. No source-specific hot patch.
wait_for_host host.wait U remote A held hook is a different wait and cannot establish this host handshake.
''')
bind('in','''
can_use_tool permission.decide C ask Bind request_id and tool_use_id to one live toolCall.id. Return an explicit verdict. updatedInput and persistent permission changes require separate semantics.
elicitation question.elicit U question Requested schema, mode and URL have no verified generic hook response. Preserve decline or cancellation rather than inventing an answer.
hook_callback hook.invoke C hooks A Desktop callback_id selects a registered handler. AGY invokes a process with its own hookEventName. Translate only compatible fields and results.
host_auth_token_refresh identity.host_refresh H host This callback belongs to the requesting host. Never bridge credential material.
mcp_message mcp.to_host X mcp A hosted server request would require server_name and inner message.id plus an outer reply. No such native print ask was found.
oauth_token_refresh identity.refresh H host Keep provider token refresh under its own authority and request identity.
remote_control_work_secret remote.identity H host The attached remote session owns this callback. Do not export secret values.
request_user_dialog dialog.ask C question Recognized tool questions may use a waiting callback. Preserve dialog_kind, cancellation and unknown variants separately.
''')
bind('frames','''
control_request control.request X unsupported Decode subtype in the translator. Use request_id for its own reply. Sending this envelope can terminate the print stream.
control_response control.reply X unsupported Resolve the matching request_id. A hook verdict belongs on that hook’s own output.
control_cancel_request control.withdraw C ask Retire only the corresponding live ask. No generic cancellation by Desktop request_id.
user input.submit N user Submit ordinary text. A new send_now steer, priority later or now and an existing queued update have different handoff rules.
update_environment_variables process.environment X launch Restrict environment handling to the owned process at launch. No print variable update event.
command_lifecycle input.lifecycle C user Accepted, dispatched and observed work differ. A result cannot assign queued, started or completed to every UUID in a batch.
echo input.echo C state A user_input step can corroborate an opener. A Desktop echo may be local or replayed. Do not feed it back as a new request.
assistant reply.message C progress Build visible content only from attributed agent_response deltas and any missing final text. Preserve step boundaries.
stream_event reply.stream C progress Use derived block positions for actual deltas. No native message_start or block-index identity is implied.
result turn.result N result Convey terminal success or failure and usage with scope. Preserve uncertainty for an interrupted or lost owner.
system session.event C session Dispatch on the specific subtype. An init record is not proof of the rest of the system vocabulary.
tool_progress tool.progress C tool An ACTIVE tool step and duration support partial progress. Avoid inventing elapsed time or a call ID.
tool_use_summary tool.summary C tool Summarize only actual completed activity. A summary cannot become a model-authored result.
auth_status identity.status U error A startup rejection can be observed. A complete ongoing sign-in state cannot be inferred.
prompt_suggestion composer.proposed U unknown No dedicated suggestion emitter was established.
rate_limit_event quota.event C error Surface attributable quota failures. No established continuous limit, reset or utilization feed.
keep_alive transport.heartbeat U progress Silence is ambiguous. A supervisor heartbeat cannot be attributed to the model.
transcript_mirror conversation.mirror C state File observation can corroborate steps. It does not implement the SDK mirror protocol or flush acknowledgements.
active_goal goal.status U unknown An inferred goal from assistant prose is not a goal-state record.
autocompact_state context.compaction U progress A checkpoint alone omits automatic compaction state.
conversation_reset conversation.reset U session A changed conversation ID proves identity change only. It does not establish a reset event.
''')
bind('system','''
init session.metadata N session Translate init.model, cwd and tools where available. Do not invent Desktop capability or plugin lists.
status session.phase C progress Surface explicitly observed work and permission waits. No proof of all requesting, compacting and null transitions.
compact_boundary context.checkpoint C progress A checkpoint marker can identify a candidate transition. No pre_tokens or exact compaction metadata confirmed.
informational notice.info C progress A system_message step can carry limited status information. Do not infer an arbitrary subtype from its text.
api_retry request.retry U error A retryable error does not imply an active retry, delay or attempt number.
api_error request.error C error Map only genuine failures. This Desktop name has weak local evidence.
commands_changed commands.changed U session init.expanded_commands describes startup. No ongoing invalidation notification was established.
session_state_changed session.state C progress Derive running or waiting from steps and live asks. A terminal result may coexist with background work.
session_title_changed conversation.title I session Native RenameConversation exists internally. No dedicated print title-change event.
session_metadata conversation.metadata C session Only init or confirmed conversation-scoped fields should update the host record.
post_turn_summary turn.summary U result A final response need not be a separate summary.
task_summary task.summary C child A known child report can support a limited summary. A spawn line cannot.
session_writes_lost conversation.persistence U state A watcher gap does not prove a native write was lost.
plugin_install plugin.install U plugin Plugin management can report a command result. No same-turn installation event confirmed.
model_fallback,model_refusal_fallback,model_refusal_no_fallback,model_consent_fallback model.outcome U model A model failure or different init.model cannot establish the particular refusal, consent or fallback path.
hook_started hook.started C hooks Receipt by a configured command is evidence of invocation. Synthesize a local correlation ID only for that run.
hook_progress hook.progress U hooks A pending hook may be waiting. No generic child-progress notification.
hook_response hook.finished C hooks A written verdict and a completed action are distinct. Preserve hook errors and closure.
stop_hook_summary hook.stop_summary C hooks Stop callback metadata can support an end summary. It does not list every stop hook result.
task_started task.started C child Bind a unique spawn or witnessed command. Do not infer that every tool is a background task.
task_progress task.progress C child Translate only child-attributed steps or command evidence. Preserve missing output.
task_notification task.finished C taskstop Require the named task’s terminal state. Loss of a process cannot confirm completed, failed or stopped individually.
task_updated task.changed C bg Apply only supported observed fields. Avoid mapping root idle to a child status patch.
memory_recall,memory_saved,memory_save_end memory U state A read, write or checkpoint cannot confirm a semantic memory operation or its boundary.
file_snapshot,checkpoint_done,rewind_stand_in workspace.snapshot U file A conversation checkpoint cannot establish a file snapshot or rollback state.
ui_invalidate,ui_audio,ui_log,ui_notify,ui_notify_cancel,ui_placed,ui_status surface H host Route the named surface event only to a matching UI client and instance.
thinking_tokens reasoning.tokens C usage Use thinking_tokens when reported. No reasoning text or continuous stream is implied.
background_tasks_changed task.inventory C bg Build only a partial observed task view. Check identity and remove a row only with specific evidence.
background_tasks_redelivered task.redelivery U bg Resume does not promise replay of every outstanding background row.
bridge_state remote.state U remote Remote service status does not establish Desktop bridge state.
code_change_published workspace.published U tool A local edit or tool completion cannot prove publication.
dev_intent intent.status U unknown Do not infer structured intent from generated text.
file_attachments_missing attachment.missing U file A missing file requires explicit staging or access evidence.
init_blocked session.blocked C error Surface a startup error with the correct generation. Do not claim an exact Desktop initialization stage.
init_milestone session.milestone C session The init event marks an observable boundary. Finer progress remains unavailable.
local_command local.command C config AGY one-shot command reports are a separate mode. Do not submit them as live controls.
local_command_output local.output C result Use an attributable command result only. A separate command stream emitter is unverified.
loops_at_rewind rewind.loops U fork A rewind does not prove a scheduled loop inventory.
notification notice.notify U progress Display actual notices only. No stable push or native notification channel was established.
peer_message_hold peer.wait U batch A queued user item does not establish peer delivery or release.
per_turn_effort_changed reasoning.changed U model Requested effort and observed model identity cannot confirm a turn-level change.
permission_denied permission.denied C ask Distinguish a tool refusal, a question encoded as denial and a denied_actions entry.
quick_reply input.preview_response U batch A waiting preview is a host signal. No AGY quick-reply acknowledgement was found.
shell_cwd shell.directory U workspace A process starting directory cannot establish the current directory of a later command.
turn_preempted turn.preempted U stop An interrupted result does not identify the cause or a replacement input.
vcs_state_changed workspace.vcs U tool A write does not establish repository or branch state.
voice_call_talk voice.status H host Voice interaction is outside the supervised text process.
worker_shutting_down process.closing C end A closing child can be observed locally. Distinguish loss, orderly shutdown and native notification.
mirror_error transcript.error H host Track host mirror failures separately from AGY model errors.
control_request_progress control.progress U unsupported The Desktop classifier names this event. No print control progress envelope exists.
files_persisted attachment.persisted U file A classifier name and a local file path cannot prove remote persistence.
elicitation_complete question.complete U question Resolve an actual question run only. No generic elicitation completion feed was established.
''')
bind('nested','''
message_start reply.begin C progress Open one local message for an attributed response. Track local IDs separately.
message_delta reply.metadata C progress Update only observed response fields. No inferred stop reason mid-step.
message_stop reply.end C progress Close the derived message once. A message boundary does not finish the turn.
content_block_start block.begin C progress Open a block on attributable content. Assign a local index.
content_block_delta block.delta C progress Deliver incremental text once to an open block.
content_block_stop block.end C progress Close an active block on actual boundary evidence.
text_delta text.append N progress Append text_delta only for an appropriate step_type and track step_index.
input_json_delta tool.input_delta U tool Complete parameters cannot reconstruct partial_json timing.
thinking_delta,signature_delta,citations_delta block.private U progress No verified stream of reasoning deltas, signatures or citation deltas. Omit absent data.
text text.content N user Plain text can cross as user input or assistant output. Preserve text order and avoid echo loops.
thinking,redacted_thinking block.reasoning U usage Token counts are not thinking content. Do not mine transcripts for hidden reasoning.
tool_use tool.call C tool Preserve id and name only from observed calls. A tool event does not request permission by itself.
tool_result tool.result C tool Correlate content or error by hook or attributable step. No live user tool result injection.
server_tool_use tool.server U tool Generic tool metadata does not prove a server-side execution origin.
image,document attachment.input U file Hook media declarations do not establish a supported native print input block.
''')
bind('out','''
ui_attach surface.attach H host Bind the host surface and client viewport only to a compatible UI renderer.
ui_client_fault surface.fault H host Preserve client phase and reason as a surface fault.
ui_client_module surface.module H host Resolve the requested client module in its plugin host.
ui_client_press surface.client_press H host Deliver element and event only to the mounted client.
ui_close surface.close H host Close the addressed surface. Report closed only after host confirmation.
ui_detach surface.detach H host Retire the specified client connection. Leave the agent session intact.
ui_focus surface.focus H host Track the named instance and element in the host UI.
ui_input surface.input H host Route handle and value to the component. Do not turn the value into user input.
ui_message surface.message H host Keep arbitrary view data within the surface protocol.
ui_pane_focus surface.pane_focus H host Require an actual host focus change for the requested pane.
ui_pane_show surface.pane_show H host Require an actual shown pane and client match.
ui_panes surface.list H host Query the host pane inventory.
ui_press surface.press H host Resolve the addressed control and deduplicate press_id in the UI.
ui_prompt_edit composer.edit H host Editing a prompt draft is distinct from withdrawing a delivered message.
ui_render surface.render H host Render component properties and viewport with the matching client.
ui_scroll surface.scroll H host Apply a UI offset without advancing a transcript cursor.
ui_select surface.select H host Apply a selection only in its owning component.
''')
bind('in','''
ui_copy clipboard.write H host Use an authorized host clipboard handler. No print request.
ui_prompt_fill composer.fill H host Fill the local editor without submitting it.
ui_prompt_paint composer.paint H host Draw host prompt state without creating model input.
ui_prompt_read composer.read H host Reading draft state is a host operation. No automatic disclosure.
ui_prompt_suggest composer.suggest H host Present an optional host suggestion without committing the draft.
ui_read_selection surface.read_selection H host Scope selection access to its owning host view.
ui_view surface.view H host Delegate to the host view handler only if implemented.
''')
bind('launch','''
--input-format,--output-format stream.format N user AGY accepts stream-json. The event and payload structures differ.
--effort,--model model.launch N model Specify a supported native selection at startup.
--continue,--resume conversation.resume N session Select latest or translate the explicit identity to --conversation. Verify the returned ID.
--add-dir workspace.root N workspace Pass a separate authorized --add-dir for each root.
--json-schema result.schema N result AGY accepts --json-schema at launch. Validate the actual structured_output separately.
--agent agent.launch C launch Match an installed AGY agent by native identity. Do not assume identical names select the same definition.
--settings settings.launch C config Only recognized AGY settings can be projected. Keep incompatible keys out.
--permission-mode permission.launch C mode Launch --mode only when the meanings and effective policy agree.
--fork-session,--resume-session-at,--resume-drops-turn conversation.history I fork Internal history operations exist. These exact launch variants were not established.
--thinking,--max-thinking-tokens,--thinking-display reasoning.launch U model No equivalent budget or display bound follows from --effort.
--allowedTools,--disallowedTools,--tools,--permission-prompt-tool,--permission-prompts tool.policy C ask A configured hook can mediate observed tools. It does not replace a complete startup allowlist or prompt protocol.
--include-partial-messages stream.partial C progress AGY streams step updates. Do not expect exact block or token boundaries.
--include-hook-events hook.events C hooks Observe registered callback processes rather than searching stdout for SDK hook events.
--mcp-config,--strict-mcp-config mcp.launch U mcp Server management is separate from per-process scoped restrictions.
--session-id identity.request U session A named previous conversation may be resumed. Arbitrary caller-assigned native IDs are unverified.
--allow-dangerously-skip-permissions permission.available U mode Allowing an option differs from enabling a bypass. Never enable it as an automatic translation.
--await-initialize,--initialize-fields,--managed-settings-in-initialize,--managed-settings startup.delivery X unsupported AGY emits init first. No Desktop initialization acknowledgement path.
--replay-user-messages,--session-mirror history.delivery U state A transcript or user_input step is not a guaranteed replay or mirror negotiation.
--max-turns,--max-budget-usd,--task-budget budget.limit U usage A time limit cannot enforce these independent limits.
--fallback-model model.fallback U model No verified equivalent automatic fallback strategy.
--verbose,--debug,--debug-file diagnostics H host Wrapper diagnostics and product logging are distinct. Leave them disabled for this research.
--project-config-root,--setting-sources,--plugin-dir,--plugin-dir-no-mcp configuration.source U config Native settings and plugin paths cannot assume the same source precedence or isolation.
--no-session-persistence history.persistence U state No proven equivalent retention guarantee.
--channels,--betas,--session-began-as-copy,--host-auth-is-org-sign-in,--cloud launcher.policy H host The named launcher policy is specific to the originating host or provider.
''')
bind('hooks','''
PreToolUse hook.before_tool N ask A native tool gate exists. Translate the real tool identity, callback result and failure policy.
PostToolUse hook.after_tool N hooks Native PostToolUse includes result and error. Optional overwriteResult is distinct from a Desktop hook output.
PostToolUseFailure hook.tool_failure C tool A PostToolUse error can indicate failure if this callback is configured.
SessionStart hook.session_start N hooks The native session callback can return injectSteps. No universal SDK matcher equivalence.
Stop hook.stop N hooks A native stopping point exists. Preserve fullyIdle and continuation semantics.
SubagentStart,SubagentStop hook.child C child Infer only from a named child spawn or child-scoped Stop. No distinct paired native hook names.
Notification,MessageDisplay hook.notice U progress An observed output step does not establish a registered notification callback.
PermissionRequest,PermissionDenied hook.permission C ask A gate and denial can be observed on covered calls. Their timing differs from separate permission hooks.
UserPromptSubmit,UserPromptExpansion hook.input U user PreInvocation is a model boundary, which may occur many times per user submission.
PreCompact,PostCompact hook.compact U state A checkpoint cannot prove pre- and post-compaction callbacks.
TaskCreated,TaskCompleted,TeammateIdle hook.task C bg Named task facts may support limited projections. No dedicated matching hook.
PreModelSwitch,PostModelSwitch hook.model U model Launch or report state cannot imply callback timing for a model change.
Elicitation,ElicitationResult hook.question U question No matched generic form lifecycle in the six primary hooks.
Interrupt,StopFailure,SessionEnd hook.end U stop A stop callback or process exit may have different scope and timing.
Setup,ConfigChange,WorktreeCreate,WorktreeRemove,InstructionsLoaded,CwdChanged,FileChanged,DirectoryAdded hook.workspace U workspace No callback for this specific workspace transition was established.
PostToolBatch,PreSkillShellCommand hook.special U tool Tool hooks alone cannot identify these boundaries.
''')
bind('builtins','''
Agent,SubagentHandback,ListAgents agent.tool C child Subagent records expose some lifecycle and reporting facts. No compatible callable schema inferred.
TaskStop tool.stop_request C taskstop Distinguish a model tool, a child conversation and an owned command.
AskUserQuestion question.ask C question A recognized waiting question can be mediated conditionally.
Read,Edit,Write,NotebookEdit,Glob,Grep,LSP workspace.tool U file Check the advertised tool schema and actual scope before projecting file or search behavior.
Bash,PowerShell command.tool U bg A shell call may launch a supervised command. No identical arguments or environment are assumed.
ListMcpResourcesTool,ReadMcpResourceDirTool,ReadMcpResourceTool,WaitForMcpServers mcp.tool U mcp Management inventory does not prove a model-callable counterpart.
EnterPlanMode,ExitPlanMode plan.tool C mode Launch policy is a partial semantic match. No established model-tool toggle through stdin.
TaskCreate,TaskGet,TaskList,TaskUpdate,TodoWrite task.tool U bg A model-maintained task list and actual running jobs have separate identities.
SendMessage,SendUserMessage,SendUserFile message.tool U childinput Recipient and content scope must be proven. Never infer an addressed send from text.
''')
