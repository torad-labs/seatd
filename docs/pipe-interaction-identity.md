# Interaction identity of a protocol agent

The `acp` [adapter](pipe-drivers.md#running-a-driver) tells, as it runs, which input entered which turn, which permission
was asked in it, how it ended and what its reply was ([Pipes and programs](pipes-and-programs.md)). AGY, Claude Code and
Codex are read from Claude Code's stream instead and tell no such trace.

## The trace

The specification is `apps/pipe/src/acp/acp-interaction.types.ts`, and `acp-interaction-work.types.ts` for the work of
a turn. The trace
(`acp-interaction.service.ts`) is told by the adapter at the points where it acts, and gives each fact to its observer
in one order per session, numbered by a `seq` that only rises. Every fact names its `generation`: which of the agent's
connections it is of, counted from 1. The trace reads no clock; whoever keeps a fact stamps when it was kept.

| Fact | Statuses | What it says |
|---|---|---|
| `generation` | `bound`, `retired` | The adapter took a connection, or let it go. A new connection retires the one before it. |
| `input` | `admitted`, `dispatched`, `entered`, `absorbed`, `requeued`, `withdrawn`, `dropped`, `uncertain` | What became of one message, by its uuid: whether Desktop, the `seatd` inbox or a peer sent it, and whether the session had to give it a uuid because its line named none. |
| `turn` | `opened`, `ended` | A turn on one connection, opened by an input or by the agent on its own (opener `null`), ended once with its outcome. |
| `prompt` | `opened`, `settled` | A permission or a question the agent asked (`native` is its request id) and Desktop was asked (`prompt` is that question's id), in the turn open when it was asked, or none between turns, with the call, the tool and the exact input an approval covers. |
| `said` | `text`, `thinking`, `end` | A piece of what the agent wrote, as it came. `end` has no text: the message those pieces are of is whole though no call or turn's end says so, as an attempt the agent throws away is. |
| `tool` | `started`, `ended` | A call the agent made, from its start to its one end. Its `call` is never used again in the session, though the agent may use its own id again: a call of a later connection has that connection's number at the end (`call-1_g2`). A call that opened an MCP app ends with that app's own result (`app`), which Desktop draws the app from. |
| `toolReport` | `shown` | A result the session showed without an open call. It cannot start work or settle a call. |
| `compaction` | `started`, `finished`, `over` | The agent began compacting, compacted its history, or stopped waiting without a boundary. A call left behind the boundary is marked `isCompacted` at its end; losing it does not draw a made-up reply. |
| `task` | `started`, `ended` | Work the session tracks by its own row: a command, schedule or subagent. A command still in the foreground is marked `isForeground`. |
| `used` | `turn` | What a turn that has ended used, and what went wrong in it. It follows the turn's end, because usage is read after it, and comes before the next message is given to the agent. |

A turn ends `succeeded`, `failed`, `interrupted`, `incomplete`, `requeued`, `lost` or `replaced`. Only a succeeded
turn has a reply. A prompt settles `allowed`, `denied`, `answered`, `withdrawn` or `lost`.

### Evidence

Sending an input never proves it entered. An input is `entered` (the turn's opener) or `absorbed` (another input
that joined the turn) only on evidence, which the fact names:

- `read`: the agent's transcript shows it read that very message, matched by its words, not by order;
- `protocol`: the agent answered the turn's last outstanding prompt with `end_turn`. With concurrent steers the last
  request sent can be answered first. While another request in the turn is still running, that answer is a
  handoff, not proof of a read. Stop gives unread typed messages back together, in send order. An inbox
  message with no matching read or confirmed finish remains unconfirmed, not delivered twice. After an
  ambiguous error on its own request, only a matching read can confirm it, not another prompt's finish.
  The trace waits for a failed steer's read window before closing the turn. A positional read alone
  neither proves delivery nor cancels a later native acknowledgment. When the agent is lost, an unread typed steer
  runs on the one opened in its place; an unread inbox message stays unconfirmed whether it opened or joined the turn;
- `transcript`: for a reply, the agent's transcript recorded the same text as its final step.

The adapter reports a turn with a named opener as `incomplete` if the agent reports success but never
confirms entry of that opener. A read of a follow-up, or a late read from a previous turn, is not enough.
Desktop keeps the visible transcript; the adapter does not certify a reply for another consumer.

A turn's `contributors` are the inputs confirmed to have taken part beside its opener, sealed when it ends;
`unconfirmed` are those given into it that nothing confirmed. Taking part is not owning the reply: a consumer that
relies on a reply says which contributors it accepts.

### The reply

A turn's reply is the text the agent drew after its last tool call, exactly as drawn: never words it said before a tool
call, never a thought, never an attempt the agent threw away. When a steer is read after an intermediate answer, only
what follows that answer counts. The driver can prefix the next message with whitespace the transcript omits; comparison
ignores leading whitespace but the trace keeps the exact text. A disagreement otherwise ends the turn `incomplete`
with no reply. The native Desktop session keeps the reply in its transcript and ends a normal turn with
an empty `result` string. A turn the agent started on its own names `null` as its user message.

A hook may answer a message before the agent gets it. The input ends `dropped`, with `hookReply` for the
answer the hook showed. It never enters an agent turn. An input whose agent did not start ends `dropped` too, in
the turn it opened if it had one. The embedded Desktop client can reuse the UUID of an input that was blocked by a
hook, withdrawn before dispatch, or never given to an agent that did not start: Try again sends it once more. That
does not reopen an input that may have run, or a separate client's delivery receipt.

### Generations

A connection's late words, answers and asks reach nothing on the connection that replaced it, even when the agent reuses
a request id. A prompt still open when its connection is lost settles `lost`, and nothing the connection still says
counts. The turn ends as the adapter decides: `lost`, and what was given into it and not confirmed becomes
`uncertain`; or, when the agent had done nothing with its message, `requeued`. The message is then given to a new agent:
a new turn on the new generation, which it must enter again. If no agent can be opened for it, or it is stopped
first, it ends `dropped` or `withdrawn`. When a replacement could not open, `failedAttempt` keeps
the model, context window and duration of the original attempt. A matching transcript read on the
same connection just after a result withdraws the queued retry. It does not open another turn or
produce a second result.

## Limits

- The trace lives in the adapter. The daemon's delivery id for an inbox message is not in it; the message's uuid
  is the join.
- A turn the agent begins on its own has no input. A message given into a turn that nothing confirmed by its end stays
  `unconfirmed`.

The deterministic tests are `apps/pipe/src/acp/acp-interaction*.test.ts`.
