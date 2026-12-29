"""Semantic review types, independent of the two wire formats. No implementation."""
examples={
 'input.submit':dict(arguments={'content':'ContentBlock[]','item':'InputId','schedule':'ordinary | nextStep | immediate | later'},evidence=['attempt','inputSeen','workSeen','turnResult'],risk='A write is not a receipt.'),
 'input.preview':dict(arguments={'waiting':'bool','previews':'Preview[]?'},evidence=['hostState'],risk='No execution.'),
 'input.promote':dict(arguments={'orderedItems':'InputId[]','boundary':'BatchId','owner':'host | backend | uncertain'},evidence=['membershipConfirmed','accepted','workSeen','uncertain'],risk='Preserve duplicates. Never resubmit ambiguous work.'),
 'input.withdraw':dict(arguments={'item':'InputId','owner':'host | backend | uncertain'},evidence=['withdrawn','alreadyTaken','uncertain'],risk='A missing row is not a withdrawal receipt.'),
 'turn.interrupt':dict(arguments={'turn':'TurnId','retainBackground':'bool','queued':'InputId[]?'},evidence=['stopRequested','interrupted','stillRunning','unknown'],risk='Scope can exceed one task.'),
 'task.stop':dict(arguments={'owner':'ExecutionId','task':'TaskId'},evidence=['requested','stopped','alreadyEnded','unknown'],risk='Do not widen scope to siblings.'),
 'task.follow_up':dict(arguments={'task':'TaskId','content':'ContentBlock[]'},evidence=['targetAccepted','childProgress','unknown'],risk='Do not redirect to parent.'),
 'permission.decide':dict(arguments={'request':'RequestId','call':'ToolCallId','decision':'allow | deny | withdraw'},evidence=['callbackSent','effectObserved','closed'],risk='A late answer cannot apply to a different call.'),
 'dialog.ask':dict(arguments={'request':'RequestId','kind':'DialogKind','payload':'Object'},evidence=['answered','declined','withdrawn','unknown'],risk='An answer and a permission decision have distinct scopes.'),
 'session.negotiate':dict(arguments={'session':'SessionId','requested':'Capability[]'},evidence=['identity','supported','unconfirmed'],risk='Advertise proven effects only.'),
 'model.select':dict(arguments={'model':'ModelId','scope':'session | task'},evidence=['requested','effective','rejected','pending'],risk='Pending launch does not equal active selection.'),
 'turn.result':dict(arguments={'turn':'TurnId','outcome':'success | failure | interrupted | unknown'},evidence=['terminalRecord','scopeConfirmed'],risk='Exit code alone is insufficient.')}
def contract(group,direction,name,op,rank):
 kind={'controls':'request','frames':'envelope','system':'notification','nested':'content','launch':'launch option','environment':'environment key','capabilities':'feature check','hooks':'callback name','tools':'tool candidate','builtins':'tool name','changes':'comparison','flow':'sequence','routing':'routing condition'}[group]
 target='host' if rank=='H' else 'session'
 if op in examples:
  if 'task' in examples[op]['arguments']:target='task'
  elif 'turn' in examples[op]['arguments']:target='turn'
  elif 'request' in examples[op]['arguments']:target='pending request'
  elif op.startswith('input.'):target='input group' if op=='input.promote' else 'input'
 return dict(type=op,kind=kind,target=target,signature=examples.get(op),status='proposed review model')
