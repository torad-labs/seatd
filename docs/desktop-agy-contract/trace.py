"""Pinned, read-only Go function, direct call and record checks for the process map."""
from scan import b,u32,reloc,fields,gotype,struct
def enclosing(p):
 base=0x58e14f0
 low=0
 high=0x42719
 while low+1<high:
  i=(low+high)//2
  if u32(base+i*8)+0xa121080<=p:low=i
  else:high=i
 j,x,k=struct.unpack_from('<III',b,base+8*low)
 v=0x20082a8+u32(base+x+4)
 assert j+0xa121080<=p<k+0xa121080
 return b[v:b.find(b'\0',v)].decode().split('/')[-1],j+0xa121080,k+0xa121080
def call(n):
 assert b[n]==232,n
 p=n+5+struct.unpack_from('<i',b,n+1)[0]
 name,start,_=enclosing(p)
 assert p==start
 return name
calls={264933504:'shouldAttachSharedServer',264334786:'NewServerBackend',264338080:'printmode.run',264338112:'Close',264338339:'ExitCode',264322630:'emitInit',264322670:'DecodeStreamInput',264322351:'makechan',264322480:'newproc',264327823:'Decode',264323156:'selectgo',264323328:'handleStreamMessage',264324396:'runStreamTurn',264325784:'runTurn',264315593:'sendUserMessageForFenceWithCTA',257159429:'sendBackendUserMessage',264317738:'pollResponse',264325248:'fail',263758688:'selectnbsend',258149454:'sendImmediateMidTurn',257748186:'claimSendingMessage',257748256:'joinNonBlankInputs',257748778:'sendBackendUserMessage',257760224:'countUserInputSteps',257760548:'convHasProjectedSessionMessage',258108803:'applyPendingAgentMessages',257714545:'DeriveStepState',257714586:'DeriveStepType',257715441:'ExtractToolInfo',257715640:'ExtractSubagentInfo',264194798:'emit',235418357:'cancelConversation',264272672:'CancelSteps',264276754:'NotifyContext',198775424:'GetTranscriptPath',198775520:'GetFullTranscriptPath',198776593:'StepToSummaryJSON',198777026:'Append',198777227:'Rewrite',249525292:'resolveWorkspaceURIs',249525530:'NewString',249526002:'GetTranscriptPath',249553996:'GetDirectSubagents',264196920:'buildResultOutput',264198508:'BuildJSONOutput'}
calls.update({257331091:'handleUserInput',257332419:'handleUserInput',256644962:'handleTargetedUserInput',257332986:'handleUserInput',257334835:'selectgo',257348899:'recordAlternateSubmit',257349006:'add',257349802:'appendQueuedInput',257361223:'recallSendingMessages',257363028:'RecordAlternateSubmit',258148937:'addSendingMessageWithMedia',258149153:'newproc',257748963:'removeSendingMessage',257382416:'sendUserMessageForFenceWithCTA'})
types={307998960:'store.userInputMsg',306222096:'store.pendingBatch',309945024:'types.Conversation',307084688:'types.SendingMessage',309447904:'types.SubagentState',296454904:'store.taskKey',310109216:'store.Manager',304344936:'jetski_cortex_go_proto.PendingAgentMessagesUpdate',307670088:'cortex_go_proto.AgentMessage',309536040:'language_server_go_proto.SendUserCascadeMessageRequest',309072192:'cortex_go_proto.CortexStepUserInput',302562176:'language_server_go_proto.DeleteAgentMessageRequest',308576736:'chatconverters.stepSummary',296757736:'chatconverters.toolCallSummary',306426360:'cortex_go_proto.SubagentMetadata',309986960:'types.CliSetting'}
def check():
 for n,name in calls.items():assert call(n).endswith(name),(n,call(n),name)
 for n,t in types.items():assert gotype(n)==t
 for addr,name,key in [(310109216,'sendPendingNowCh',2352),(307084688,'Dispatched',80),(307084688,'TargetUserInputCount',56),(309447904,'Status',72),(309447904,'Active',88),(309447904,'CancelPending',105),(309536040,'ClientMessageId',336),(307524128,'Usage',128),(307524128,'NumTurns',72)]:
  offsets={f[0]:u32(reloc[addr+56]+i*24+16) for i,f in enumerate(fields(addr))}
  assert offsets[name]==key
 assert dict((n,t) for n,t,g,v in fields(310109216))['sendPendingNowCh']=='chan struct {}'
 assert b[0x91069a7:0x91069a7+6]==b'killed'
 assert b[0x90f848e:0x90f848e+5]==b'queue'
 assert b[155085547:155085620].startswith(b'--server is only supported for interactive local sessions')
 assert u32(313815944)==2 and u32(166553496)==15
 assert {n for n,t,g,p in fields(296757736)}=={'Name','Args'}
 assert 'ClientMessageId' not in {n for i in (296658088,294411048,307132216,308576736) for n,t,g,p in fields(i)}
 print('AGY process evidence verified',len(calls),'direct call targets and',len(types),'internal record identities')
