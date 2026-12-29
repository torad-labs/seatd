"""Static UI and process evidence. The observed product goal is separate from branch proofs."""
from viewer import e
records=[
('Button scope','The operator observes one click sending all pending messages together. The renderer confirms a grouped path. It can also offer an individual action under different gates. The protocol UUID is a handle used during group delivery.',
'Visible group membership and button mode are conditional. The active feature configuration was not observed.',
'c4324c043:458 ca8b34310:84732 c39f31ec0:88273 cf74bc599:312548'),
('Choose the eligible group','EK orders steer entries ahead of other lanes. r9 takes the prefix before a peer, filters to steer or queued, excludes locked, seeded and slash inputs and checks earlier barriers. VA attaches the ordered sentTogether IDs. The eligible group excludes parked items.',
'Renderer order governs the group. It can differ from wall-clock order. An earlier accepted prefix is skipped. Grouping is not guaranteed across every lane.',
'c4324c043:458 c4324c043:616 c4324c043:932 ca8b34310:84847 c39f31ec0:88353'),
('Click and snapshot','nb places the grouped action on the last member. is finds the last accepted index. The button takes the remaining suffix and invokes sendTogether. The composition path passes those IDs to sendWaitingTogether and the mutation.',
'This array is a snapshot. C appearing after the click is outside that renderer array. The eventual backend batch may have a different boundary.',
'c39f31ec0:88273 c39f31ec0:178086 c39f31ec0:179278 c39f31ec0:180196 cf74bc599:313059 cce09bf6c:1580275 cce09bf6c:1533249 cce09bf6c:1400512'),
('Join later entries and promote','LV calls r1. For selected queuedDeferred IDs, try updateQueued with priority next and before_message_uuid null. Join eligible waiting entries and rescan. For remaining candidates try priority now via YF, forward with sendSteeredNow and reversed otherwise. Stop after the first delivering outcome. The success path marks the remaining eligible group.',
'Several per-ID calls can serve one button press. No guarantee of one now request per visible input, atomic success, or actual backend execution. Handle unsupported, too_late, no longer waiting and timeout separately.',
'c73198ea4:7656 c73198ea4:11948 c73198ea4:12463 c73198ea4:14096 c73198ea4:14439 c77dd620d:69059 c77dd620d:69471'),
('Local bridge and group release','The local updateQueued bridge maps now to sendSteeredNow and other priority updates to promoteQueuedMessage. The bridge translates a boolean to applied or too_late. A deferred item can move behind previously promoted entries while parked or be emitted as user.priority=next. A separate renderer transport can send update_queued_message directly.',
'The local now path checks held membership, pending echo or an eligible queued cycle. A flush can transfer held items to deferred storage, re-hold ineligible entries or enqueue each eligible one. The subsequent read-now request can report read_together locally. A renderer result can therefore describe a local change. It does not prove the agent executed the entire group.',
'cef1e6037:30895 cef1e6037:39501 mainView.js:192645 mainView.js:192861 eph8iao9:104072 eph8iao9:104464 m27u34zt:1632372 m27u34zt:1633651 m27u34zt:1634215 m27u34zt:1636859 m27u34zt:1637543 m27u34zt:1295767 m27u34zt:1637802 c77dd620d:69122'),
('Held by Desktop','For a holdable steer without escalation, Fme chooses nextStep or atOnce. A held nextStep can return delivered after holdSteer and set_message_waiting. A preview may contain uuid, text and image_count. No user frame is enqueued on that branch yet.',
'Use a held copy only while Desktop still controls it. A preview, a displayed bubble or a local delivered boolean cannot establish AGY receipt. Machine-sent, deferred, held and written states differ.',
'm27u34zt:1558998 m27u34zt:1560691 m27u34zt:1606518 m27u34zt:1607432 m27u34zt:1607506'),
('Immediate arrival and ordinary input','A fresh user frame can carry send_now=true at atOnce. quick_reply is conditional. The same object reaches enqueueCliInput, inputStream and the usual SDK prompt iterator. The writer serializes it or a spread copy before transport.write. priority later, next or now is separate scheduling metadata.',
'This supports propagation on the ordinary SDK route. Holds, abort, alternate launchers and remote delivery remain conditional. It is not an update of an already submitted UUID.',
'm27u34zt:1603902 m27u34zt:1607635 m27u34zt:1608781 m27u34zt:3390723 m27u34zt:2158463 m27u34zt:2159224 m27u34zt:808044 ojsprf27:307922 ojsprf27:250476 ojsprf27:309071'),
('Existing UUID, withdrawal and fallback','The session manager checks queue ownership, echo and stop claims and update_queued_message_v1. An eligible update uses message_uuid and priority now. It can retry after queued. For fallback take back a local copy or confirm cancel_async_message.cancelled before assigning a fresh UUID and migrating references. interrupt.send_now is a distinct control.',
'Never use an ambiguous write as authority to resend. An interrupt can stop work. A fresh send can duplicate work. Neither proves that the original batch advanced.',
'm27u34zt:1621429 m27u34zt:1636390 m27u34zt:1637707 m27u34zt:1639150 m27u34zt:1639840 m27u34zt:1640532 ojsprf27:290342 ojsprf27:293095 ojsprf27:293230'),
('AGY · fresh steering','Interactive queuedMessages defaults to queue. send-immediately reverses that default. Alt+M, prompt.submit_alternate, chooses the opposite behavior. Normal and alternate user entry reach handleUserInput. During eligible busy work the loop compares the configured setting and AlternateQueueMode, checks batch and readiness gates, adds the new item, then invokes its immediate sender.',
'Native steering exists. This is terminal behavior. A new immediate input can drain earlier pending material. Agent View has a targeted conversation input path. Neither is a documented control on an existing print stream.',
'AGY:165318138 AGY:165348449 AGY:153720512 AGY:187811488 AGY:187811584 AGY:257331091 AGY:257332419 AGY:307998960 AGY:257348645 AGY:257348704 AGY:257348899 AGY:257349006 AGY:257349046 AGY:256644962'),
('AGY · drain the pending batch','SendPendingInputsNow and the terminal action use a nonblocking empty signal. The loop checks pending length and eligibility, and calls the same closure as immediate submit. It snapshots and clears pendingBatch, creates a sending record and starts the asynchronous sender. sendImmediateMidTurn claims it, joins nonblank text with a newline and sends to the backend.',
'The current batch is the unit. pendingBatch.takeThrough is a separate prefix split in other branches. No takeThrough call was found inside this immediate closure. Entries included before the transfer can join it. New arrivals processed after the clear belong to subsequent work. Exact scheduling and failure requeue order require observation.',
'AGY:257335616 AGY:263758688 AGY:257362922 AGY:257363074 AGY:257340122 AGY:306222096 AGY:258148032 AGY:258148649 AGY:258148937 AGY:258149153 AGY:258149454 AGY:257748186 AGY:257748256 AGY:257386080 AGY:257748778 AGY:257502912 AGY:258145188'),
('AGY · observe, recall and reconcile','Internal SendingMessage groups inputs and tracks ID, TargetUserInputCount, Dispatched, Dequeued, AgentMessageID and SessionMessageID. Dispatched can precede backend send. Pending updates can bind IDs in order. Recall may use DeletePendingAgentMessage. Count and session projection help reconciliation.',
'A queue signal can be ignored. A recall attempt can be too late. These records do not imply one applied result per UUID. No public print ClientMessageId, receipt, recall reply or batch operation was identified.',
'AGY:307084688 AGY:257749894 AGY:257752105 AGY:257756288 AGY:257759471 AGY:257759648 AGY:257752704 AGY:235396832 AGY:257760224 AGY:257760548 AGY:309072192 AGY:307132216'),
('What the wrapper can do','Use one ordered handoff for A and B only when Desktop still owns both, authorization is current and a suitable root PreInvocation is open. Return injectSteps with two userMessage entries once. A held Stop may request continue with a reason. It cannot itself inject the batch. Print user input otherwise runs serially.',
'This is a conditional composition. The existing driver collects its own queue. A thinner wrapper would need Desktop to supply a complete group at that boundary. A preview or UUID alone is insufficient. No confirmed hook acceptance by input UUID. If AGY may already own either item, do not inject again.',
'AGY:264323328 AGY:264324396 AGY:158072234 seatd:hand-over.service:31-39 seatd:pipe-intake.service:47-82 seatd:pipe-hooks.service:31-81'),
('Acceptance case · not run','Queue A and B with distinct UUIDs and identical text. Click once. Verify both eligible entries steer exactly once in renderer order, with no unintended turn stop. Repeat with distinguishable text to check order. Deliver C before and after the drain boundary. Keep it pending if outside the selected group.',
'Check partial join, late response, loss after write and no further hook. Count identity and content independently. Native newline joining can collapse visible step cardinality. If the evidence cannot distinguish duplicates, report uncertainty rather than success.',
'c39f31ec0:180196 c73198ea4:14096 AGY:258148649 AGY:257386080 seatd:delivery.service.integration.test:145-183')]
def collect():
 from desktop import alljs
 seen={};parts=set(k.split(':')[0] for _,_,_,refs in records for k in refs.split())-{'AGY','seatd'}
 for f,k,o,s in alljs():
  for p in parts:
   if p in k:seen[p]=(f,k,len(s))
 result=[]
 for title,action,limit,refs in records:
  sites=[]
  for spec in refs.split():
   code,val=spec.split(':',1)
   if code=='AGY':site='AGY @ '+val
   elif code=='seatd':site='seatd · apps/pipe/src/drivers/agy/agy-'+val.replace(':','.ts#L')
   else:
    f,k,z=seen[code];assert int(val)<z;site=f+' / '+k+' @ '+val
   sites.append(site)
  result.append(dict(title=title,action=action,limit=limit,sites=sites))
 return result
def show(rows):
 return '<section id="steering"><h2>Send Now · one click for the eligible batch</h2><p>Review target from the operator · A and B together, once, in order. Track C separately when it arrives during the drain. The observed button scope, the renderer algorithm and AGY transport support are separate questions.</p>'+''.join('<details><summary><b>'+e(x['title'])+'</b></summary><p>'+e(x['action'])+'</p><p><strong>Boundary</strong> · '+e(x['limit'])+'</p>'+''.join('<address>'+e(site)+'</address>' for site in x['sites'])+'</details>' for x in rows)+'</section>'
