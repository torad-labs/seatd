# Interaction identity on the agy bridge

Step 1 of [pipes and workflows](pipes-and-workflows.md#part-4-build-plan): the `agy` bridge (`seatd-pipe --agy`, Claude
Desktop to `agy`'s own pipe) tells, as it runs, which input entered which turn, on which `agy` connection, which permission
was asked in it, how it ended and what its reply was. The `agy` [adapter](pipe-adapters-v2.md#running-a-driver)
reads these records in the session process for Desktop, or over `--agy-wire=record` for a separate consumer.
The Desktop translator uses `inputShown` for echo order and `messageBoundary` for the transcript's message
id and last line UUID. Neither record is evidence of entry or permission.

## The trace

The specification is `apps/pipe/src/acp/acp-interaction.types.ts`, and `acp-interaction-work.types.ts` for the work of
a turn. The trace
(`acp-interaction.service.ts`) is told by the bridge at the points where it acts, and gives each fact to its observer
in one order per session, numbered by a `seq` that only rises. Every fact names its `generation`: which of the session's `agy`
connections it is of, counted from 1. The trace reads no clock; whoever keeps a fact stamps when it was kept.

| Fact | Statuses | What it says |
|---|---|---|
| `generation` | `bound`, `retired` | The bridge took an `agy` connection, or let it go. A new connection retires the one before it. |
| `input` | `admitted`, `dispatched`, `entered`, `absorbed`, `requeued`, `withdrawn`, `dropped`, `uncertain` | What became of one message, by its uuid: whether Desktop, the `seatd` inbox or a peer sent it, and whether the session had to give it a uuid because its line named none. |
| `turn` | `opened`, `ended` | A turn on one connection, opened by an input or by `agy` on its own (opener `null`), ended once with its outcome. |
| `prompt` | `opened`, `settled` | A permission or a question `agy` asked (`native` is its request id) and Desktop was asked (`prompt` is that question's id), in the turn open when it was asked, or none between turns, with the call, the tool and the exact input an approval covers. |
| `said` | `text`, `thinking`, `end` | A piece of what `agy` wrote, as it came. `end` has no text: the message those pieces are of is whole though no call or turn's end says so, as an attempt `agy` throws away is. |
| `tool` | `started`, `ended` | A call `agy` made, from its start to its one end. Its `call` is never used again in the session, though `agy` may use its own id again: a call of a later connection has that connection's number at the end (`call-1_g2`). A call that opened an MCP app ends with that app's own result (`app`), which Desktop draws the app from. |
| `toolReport` | `shown` | A result the session showed without an open call. It cannot start work or settle a call. |
| `compaction` | `started`, `finished`, `over` | The agent began compacting, compacted its history, or stopped waiting without a boundary. A call left behind the boundary is marked `isCompacted` at its end; losing it does not draw a made-up reply. |
| `task` | `started`, `ended` | Work the session tracks by its own row: a command, schedule or subagent. A command still in the foreground is marked `isForeground`. |
| `used` | `turn` | What a turn that has ended used, and what went wrong in it. It follows the turn's end, because usage is read after it, and comes before the next message is given to `agy`. |

A turn ends `succeeded`, `failed`, `interrupted`, `incomplete`, `requeued`, `lost` or `replaced`. Only a succeeded
turn has a reply. A prompt settles `allowed`, `denied`, `answered`, `withdrawn` or `lost`.

### Evidence

Sending an input never proves it entered. An input is `entered` (the turn's opener) or `absorbed` (another input
that joined the turn) only on evidence, which the fact names:

- `read`: `agy`'s transcript shows it read that very message, matched by its words, not by order;
- `protocol`: `agy` answered the turn's last outstanding prompt with `end_turn`. With concurrent steers the last
  request sent can be answered first. While another request in the turn is still running, that answer is a
  handoff, not proof of a read. Stop gives unread typed messages back together, in send order. An inbox
  message with no matching read or confirmed finish remains unconfirmed, not delivered twice. After an
  ambiguous error on its own request, only a matching read can confirm it, not another prompt's finish.
  The trace waits for a failed steer's read window before closing the turn. A positional read alone
  neither proves delivery nor cancels a later native acknowledgment. When `agy` is lost, an unread typed steer
  runs on the one opened in its place; an unread inbox message stays unconfirmed whether it opened or joined the turn;
- `transcript`: for a reply, `agy`'s transcript recorded the same text as its final step.

The adapter reports a turn with a named opener as `incomplete` if the agent reports success but never
confirms entry of that opener. A read of a follow-up, or a late read from a previous turn, is not enough.
Desktop keeps the visible transcript; the adapter does not certify a reply for another consumer.

A turn's `contributors` are the inputs confirmed to have taken part beside its opener, sealed when it ends;
`unconfirmed` are those given into it that nothing confirmed. Taking part is not owning the reply: a consumer that
relies on a reply says which contributors it accepts.

### The reply

A turn's reply is the text `agy` drew after its last tool call, exactly as drawn: never words it said before a tool
call, never a thought, never an attempt `agy` threw away. When a steer is read after an intermediate answer, only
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

A connection's late words, answers and asks reach nothing on the connection that replaced it, even when `agy` reuses
a request id. A prompt still open when its connection is lost settles `lost`, and nothing the connection still says
counts. The turn ends as the bridge decides: `lost`, and what was given into it and not confirmed becomes
`uncertain`; or, when `agy` had done nothing with its message, `requeued`. The message is then given to a new `agy`:
a new turn on the new generation, which it must enter again. If no `agy` can be opened for it, or it is stopped
first, it ends `dropped` or `withdrawn`. When a replacement could not open, `failedAttempt` keeps
the model, context window and duration of the original attempt. A matching transcript read on the
same connection just after a result withdraws the queued retry. It does not open another turn or
produce a second result.

## The driver witness in a check run

`seatd-pipe --check` keeps the trace as the run's driver witness. The check names a file in
`SEATD_CHECK_INTERACTION_WITNESS` beside the run's mark (`SEATD_AGENT_CHECK_RUN`); the translator reads it before it
starts anything and takes it out of its environment, so `agy` and every other child never see it. Each fact is kept
as a record without text (`apps/pipe/src/check/check-interaction-record.policy.ts`), and only those of the first four
kinds: ids, statuses, generation,
opener, confirmed contributors and outcome, and of a reply only its length, a digest of its whole text and a digest
of each of its words, salted per translator. The check puts each record on the run's timeline as the `driver` source,
and `--keep` keeps it in `timeline.jsonl` with the rest.

The `turn-ends-at-reply` and `parallel-commands` questions are now also held to *the first message's own turn
answered it* (`check-interaction.policy.ts`). It passes only when the one turn the first message opened ended in
success on the connection it entered on, its final reply holds the word the scenario asked for, and Desktop was given
one result for that message that is no error, even an empty one. The same words in `agy`'s own turn, in another
message's turn, after a Stop, in progress text before a tool call, or under an error or ownerless result fail it. A
run that kept no witness, including every run kept before this change, answers *identity unavailable*: unanswered,
never passed.

## Limits

- Only the `agy` bridge is traced. Claude native and Codex sessions keep their earlier behavior and tell no trace.
- The trace lives in the translator. The daemon's delivery id for an inbox message is not in it; the message's uuid
  is the join, since the inbox gives the translator the delivery's line with that uuid.
- The record wire carries display notices beside the trace. Subagent progress and a silent wake can change
  what Desktop shows without opening a turn, confirming a delivery or granting permission.
- A turn `agy` begins on its own has no input. A message `agy` read but that the transcript never showed, and that
  `agy` did not end the turn on, stays `unconfirmed`.
- A file the agent can write could be forged by a hostile agent with access to the run's folder; the witness guards
  against the agent's output imitating it, not against the agent editing the run's files.

## Verifying with a real agent

Build this tree and run the check against the real `agy` on a machine where it is logged in:

```
bun run build seatd-pipe
runs=$(mktemp -d)
dist/seatd-pipe --check antigravity --keep "$runs"
dist/seatd-pipe --check --answer "$runs"/antigravity-*
```

`turn-ends-at-reply` and `parallel-commands` each print the new measure, `the first message's own turn answered it`,
with what was seen. `--keep` names the parent directory; `--answer` takes the **run directory** the check prints
(the `kept` field with `--json`). The example uses a fresh parent so the glob selects only one run. Replay starts
no agent and uses the current check rules. The `driver` records contain no reply text, but the rest of the kept
timeline contains the conversation. Keep it private.

The deterministic tests are `apps/pipe/src/acp/acp-interaction*.test.ts` (the trace, lifetimes, inputs, prompts,
replies and one whole interaction through the real session, with Desktop's lines compared observed and unobserved)
and `apps/pipe/src/check/check-interaction*.test.ts` (the witness through real files, the judge, and a real session's
witness reaching the judged question).
