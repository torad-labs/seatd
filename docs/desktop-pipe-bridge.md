# Desktop pipe bridge

`seatd-pipe` translates between Claude Desktop's session protocol and managed agent drivers (`agy`, `claude-stream`, `codex` and `acp`) across model switches, conversation clears, background subagent tasks and permission hooks. For the process boundary and supervision overview, see [Architecture](architecture.md#what-runs-where) and [Pipe drivers](pipe-drivers.md).

A Gemini session in Desktop never speaks ACP to `agy`. It runs `agy` itself and drives it over `agy`'s own pipe and
the hooks it runs (`apps/pipe/src/drivers/agy`), with the translator under `apps/pipe/src/acp` (a folder name, not the
protocol). ACP reports no subprocesses, so over it a subagent could not be stopped, watched, read or announced as
ended, and the session would not behave as Claude Code does. The `acp` driver is for other programs. Three things
hold this in the code: the dependency-cruiser rule `desktop-agy-never-speaks-acp` (no import of the ACP adapter),
the ast-grep rule `agy-bridge-speaks-no-acp` (no ACP session method by name), and the launcher itself, which runs
`agy` through its own adapter when the `desktop` translator is asked to speak ACP to it, and says so on standard error.
Two more import rules keep the path single: `agy-bridge-has-two-doors` (the bridge session is started only by the
Desktop launch and by the bridge process, both behind the record the `agy` adapter reads) and
`agy-starts-in-one-place` (only the `agy` connection starts `agy`).

## The Desktop return stream

The launcher writes one stream to Desktop. A child seat and the program each know only their own tasks;
Desktop replaces its whole task list on each `background_tasks_changed`. At a complete line boundary the
launcher combines the two snapshots for the same session. A completion removes only that producer's row.
Subagent output still goes to Desktop but never opens or ends the parent turn or dismisses its questions.
A result ends a turn once. A result marked a replay, a copy of one already seen on the launch (the same UUID in
any case, from the running program or the one it replaced), a subagent's or sidechain's result and a line that is
no JSON end no turn and dismiss no question. The launcher decides this on the decoded line, however the line is
spelled, for every launch, with `fleet-v1` or without (`pipe-result.policy.ts`); the turn ledger hears first, then
the open questions. Another message's result leaves the running turn open and its questions too, and a question or
permission a subagent asked (`agent_id`) outlives the turn, as a background subagent does: only its answer, the
program's cancellation or the program's replacement closes it. So does one the program asked with no turn running, as
the Codex translator asks whether to restart Codex.
What the session has used is counted from the facts the same lines were read into, by the same
rule and the same meter as a managed pipe's (`apps/pipe/src/metering`), and reported with the ledger's word on whether a turn
is open (`pipe-fleet-report.service.ts`). A
finished turn a program shows again, an echo the launch has seen before and then its earlier result, is history:
it leaves no turn open, so replacing that program adds nothing for Desktop. An echo not seen before, or any sign
of work after it, is a turn that runs, and an earlier result coming by again leaves it open.

A Stop of a child seat pressed while seatd is away is held, and sent once the launcher is connected again
(`pipe-child-seats-stop.service.ts`): it names one episode, so it can reach no other seat. It is answered as failed
only when the launcher ends or seatd refuses the seat for good.

For each block of a Gemini message the launcher streams the pieces, sends a single-block `assistant`
frame with that block’s transcript UUID, then sends `content_block_stop`. All blocks share the message ID.
The stop reason follows in `message_delta`. This lets Desktop merge live output with history by UUID
even when a progress update precedes several parallel calls. Closing the message never resends those blocks.
A late compaction copies the open message into the resumed history without displaying it again.

When `agy` marks a reply's content as shortened, the Desktop watcher reads the full reply for that conversation
and step from `transcript_full.jsonl` before comparing it with the live stream. If the full record does not arrive
in time, the stream supplies the text. The preview with a missing middle never becomes a separate answer.

The `agy` translator takes news from the driver of one connection, never by the most recent prompt.
What it says beside an answer goes in informational frames and is never a Desktop control request. Model and effort readback reports the session's
applied values, not host configuration files.

For an inbox message waiting at the next model call, Send now can reclaim the original before the hook
takes it. Once the hook takes it, the daemon waits for that UUID's outcome, even past the quick polling
window. Intake completes Send now without a second copy. Only a confirmed withdrawal permits a fresh
priority UUID. Losing the bridge without a verdict still leaves delivery uncertain.

A seat inbox message that `agy` was given, in a turn stopped before `agy` showed that it read it, is not
given again, because `agy` may have read it. Its sender is told `uncertain` (`write-unconfirmed`).
`seatd inbox send --wait` then exits 6, prints the message back and names the one command that sends it
again under a new id. `seatd inbox status SEAT ID` says the same later, without the text
([inbox](cli-reference.md#inbox)). On a Codex model the sender is told `entered`: Codex is given a
message's words in the request that asks for its turn, and the message's row is written then.

A failed turn writes a system `turn_duration` record with the reason as well as its live result, so a
transcript reader need not infer ongoing work from the last tool result. Silence alone ends no turn.

A first inbox message stays accepted until its launcher asks for input. A write is not proof of entry:
`agy`'s transcript showing the message is, or `agy` finishing the turn it was given in. A turn that ends any other
way keeps its watcher through one final transcript poll. A matching read confirms that input, not the
success of the turn. Read evidence
for a joined retry is checked before any resend. A connection kept for this poll cannot serve
an MCP refresh: reconnection waits for its replacement. An inbox message still unread when a turn is
stopped, fails or loses `agy` stays unconfirmed and is not given again.
Claude Code writes the record of a command it runs itself, as `/compact`, only when the command is over, so its
transcript alone reads as a message still waiting. The launcher sees the program say it began the message and tells
the daemon, which then reports the message entered instead of held. The daemon keeps that word in memory, so each time
the launcher registers the seat again it says it once more for every message that began and is not over.

A pipe line handed over before a daemon restart is restored in the session and judged from the transcript, never
handed again; one the launcher never confirmed and the transcript never shows is `uncertain`. Each restored line is
read on its own cursor, from its row's mark, by its uuid alone and record by whole record, until it is judged, so
neither another line's mark nor a record half written when the daemon looked can hide it; a line whose child was
replaced is read from its original transcript. The restarted daemon knows no launcher's child until the launcher
asks for input, so an unknown or pending target spares a restored line within the first poll's window, and a pending
one after it only while the launcher still asks; once it has asked and names no child, or another, or has stopped
asking, the line's bridge was replaced.
The daemon uses the target launcher's own Desktop capability for a model change. A missing answer is
uncertain, not permission to switch again on a different connection.

## Who wrote a message

Claude Desktop is told who wrote a user message twice: on the frame it is shown while the session runs, and on the row
of the Claude transcript, which it reads when the session is opened again or forked. It draws both by one rule, so both
must say the same. One policy holds that for Gemini and Codex (`acp-user-author.policy.ts`): the frame is the message's
line as a replay, the row's marks are read from the same line, and a line seatd writes itself is made there with the
marks both read. Its test has one case for each kind of author, with what the frame and the row say of who wrote it.

- The person's own message, typed in Desktop, has no `origin`.
- The person's message sent through the seat inbox has no `origin` on its frame either. Its row is written as Claude
  Code writes a typed message that came through the SDK: the origin kind `human` and `promptSource` `sdk`. Desktop
  counts a row as the person's own turn when it has no `origin`, or the kind `human` with that `promptSource`. An
  origin of any other kind, or of no kind, is a message nobody typed.
- What seatd notes on an inbox message's row is in that origin: `seatdInbox`, the `agy` conversation that was given
  the message (`agySessionId`), and `inboxIntake: "pending"` while `agy` has yet to show it took the message in. The
  daemon reads `origin.inboxIntake` there (`pipeInbox.records.provisional`), and the hand-over reads the note from the
  origin whatever kind it names. The origin is made and read in the one policy.
- A message no person wrote (`isSynthetic` on its line: a program's notice, Desktop's own continuation, a stop request
  for `agy`) is recorded under `isMeta`, with the origin kind `unclassified` where its line names none. Desktop draws
  neither the frame nor the row.
- Another session's message (origin kind `peer`) is recorded under `isMeta` too, and drawn as received both times.
- A wake-up of the session's own schedule is marked as Claude Code marks one, `isMeta` and `wakeupSource` with no
  `origin`, which Desktop draws as a trigger line. The schedule it is of is kept on the queued action, not on the line.

Desktop is shown a message it sent as it wrote it. One it never sent, a socket peer's or a wake-up, crosses the record
wire in the `inputShown` fact with what is needed to draw it, and the `desktop` translator makes the frame from that.

## Which call a task's row is under

Desktop draws one row for a Bash call. It draws a row of its own only for a task whose call it never drew. So the row
of a command left running is told under the call Desktop drew, from its start to its one end, and Desktop keeps the
one row it has. Desktop is never told the task's own name.

- One policy decides the tool use a row is told under, for both routes (`desktop-task-row-call.policy.ts`). The
  session knows the task by its own name. It says which call the row was left of on the row's start
  (`of_tool_use_id`). The policy keeps that call with the row until the row ends.
- For Gemini the `desktop` translator applies it to the record's facts. Codex has no translator, so it applies it to
  each frame as the frame leaves for Desktop (`codex-open.service.ts`).
- Desktop asks of a command by the call it drew (`background_tasks`). The same policy turns that call into the task's
  name for the session. A call open again under the same id is asked of as itself.
- A row carried over a lost `agy`, or into a resumed session, keeps its call in its record. It names the call again
  when it is shown again, so a launcher started since tells it under the same call. A row recorded before the call
  was kept names none, and such a launcher tells it under its task's name.
- What Desktop is told a call is stays unique across a lost `agy` and a resume. `agy` keeps no call ids apart from
  an earlier connection's, so a call made under an id Desktop still holds a carried command's row under is shown
  under an id of its own (`openCall`), and a Stop of that command is never read as the call made since. A carried
  row whose record is read only after this connection told Desktop a call under its id is told under its task's
  name instead.

A foreground call that failed or was cancelled has its row end before its error result. Desktop holds a failed or
stopped end on a call with no result yet, and drops it when the result is an error. An end that comes after the
result is drawn as "Background command failed" beside the call. The bridge decides this order where it ends a call
(`endCall` in `acp-turn-call-end.service.ts`). It is a decision about what Desktop draws, so it moves to the
translator when Desktop's frames leave the bridge.

## Starting agy signed in

`agy` reads its sign-in from the password store. When the store does not answer within 5 seconds, `agy`
writes `~/.gemini/antigravity-cli/cache/antigravity-keyring-unavailable`, and every `agy` started in the
next hour skips the store and says that it is signed out (agy 1.6.4). `agy-sign-in.service.ts` is the
one way the translator starts `agy`: for its models, for a conversation, for each process after it, and
for an answer aside. When `agy` says that it is signed out and that file is there, the file is removed
and `agy` started again, four starts in all. The file is left alone otherwise: an `agy` that keeps its
sign-in in a file runs with it there. A sign-out is believed once `agy` said it twice in a row with no
file there, since another session may have removed the file in between. The person is then told to sign
in, or, when the store never answered, that the store may be locked or busy. The next message in the
same session starts `agy` anew.

## One agy process per conversation

A message during work goes to the running process through its next invocation hook. A waiting Stop hook wakes
for steering even when the task list is empty or late. Stopping a turn cancels its commands and keeps the pipe.
Send Now and withdrawal follow the message UUID through the adapter until the hook or pipe takes it.
A failed attachment produces a Desktop warning and leaves the rest of the message intact.

After a Stop or a background wakeup, the next message can still be waiting for a hook when the previous
turn has no caller left. If that input or a change after Stop is still pending after 15 seconds,
seatd reconciles the transcript. A pending permission, tool call, command or subagent keeps its owner. Otherwise
seatd retires the stalled process, waits for exit and gives the unclaimed input to the same conversation.
The deadline never measures how long an answer may take. A withdrawal or hook delivery removes the input.

The two native streams describe one terminal event. A lone `AGY_ERROR` is sufficient even on EOF.
Only a fully paired failure permits reuse of that process. An unmatched record holds the old process
apart from new input until any remaining work ends. A model saved in the Desktop picker can still be
waiting for a handoff. In that interval `seatd set-model` reports the pending change.

Settings that need a new process take effect when agy reports idle; with nothing running they are made at
once and no card is shown. While work runs, Desktop and script clients receive the same AskUserQuestion
control (`acp-change-card.policy.ts`), with three choices named by what they do:
- `Wait` applies the change once the work named has ended. The card then stays open with the other two
  choices, so neither needs a message sent again or a turn stopped.
- `Switch now` ends the work the card names (the running turn, and each command or subagent by its
  description) and keeps the conversation. With other work running by then, the card is written for that work.
- `Keep current settings` drops the pending batch. Once a message is held it reads `Send with <model>`, by
  the name the picker shows for the model still running, and sends what is held to that model at once.
An unanswered card preserves work. Until the change is made or dropped it keeps its place in the queue, so a
message sent after it is held and is answered under the setting the person picked, never by the agy that
still runs the old one. A message sent before the change, and a permission mode change, are not held. The
card is written anew when a message joins the wait, and says how many are held. A Stop while no turn runs
reaches a held message as it reaches any message agy was not given: it is answered as stopped and never sent.
The card names a model by the name the picker shows. Its choices also work typed, in any case, as the card's
free answer or as a message (`switch now`, `keep current settings`, `send with <model>`, `wait`): such a
message is the person's answer, so it is answered as a stopped one is and never sent to agy. It is shown as
the person's own message at once, live and in the transcript, also while a turn runs (only a foreground
call's result is drawn first), so it never stands in Desktop's queue as one still to send, and a session
opened again shows the words once. Only a message the person typed names a choice: a
peer's or a program's message with the same words waits like any other. A held message is recorded as
queued, as one sent during a turn is. When Desktop closes its input while a change still waits for work,
the session closes at once: the work runs on, no turn is started that nobody is there to see, and the held
message stays in Desktop's queue as the person's to send. A change the person dropped answers its request
with "You cancelled the change.". A change whose agy ends while it waits, in the middle of a turn or
between two, is made: the agy started next starts with it and is given what was held behind it, so nothing
the person picked is lost with an agy. Desktop puts its own words around a refused
pick ("Couldn't switch to <model>: … Still using <model>."). A card that
comes back with none of its choices was put aside, as Desktop does with the person's words when they write
a message while it is open: it is shown once more, three times in a row at most, so a client that puts every
card aside is not asked without end. After that one line says what is held, what it waits for and which
words go on; the next message, or picking the setting once more, shows the card as before.

A turn is one model's. The change is made the moment the turn's `agy` goes idle, which is before the session
has told Desktop the turn's end. So the drawer keeps the model a turn began with until that end is told, and
Desktop is told of the change (the settings, and the answer to `set_model`) only after it (`afterTurn` in
`acp-turn.service.ts`): the translator names a reply by the session's model, which must not move before the
turn's last reply is written. The turn's last reply and its result name the model that wrote them, live and
in the transcript, and the model picked names what comes after. A message that waited behind the change goes
to the agy started with it at once, often while Desktop's turn is still open, and that turn then has no end
between the two replies. So the hand-over is made as the message is given (`handOver`): the first agy's
reply is closed under its own model with no end of the turn told, Desktop is told of the change, and only
then is the message given, so its reply names the model picked and the pick is answered before agy has the
message. A model a running agent takes mid-turn is told at once and names the rest of that turn too.

Every card the translator asks itself, this one and Stop's among them, is told to the session's
`PreToolUse` hooks as an `AskUserQuestion` call, as a question of agy's is, so a board that listens there
for questions, as the phone's does, shows it and can answer it (`seatd answer <seat> --tool-use <id>`).
The card is no call in the transcript, so nothing there says it closed: an `async` hook of its opening
that still holds on is told to stop two seconds after (SIGTERM to the hook and all it started, as Claude
Code tells a hook; the wait lets a hook that answered the card itself hear that its answer was taken),
and `PostToolUse` follows with the answer, or `PostToolUseFailure` for a card closed unanswered. A card
answered at the desk is so not left open elsewhere.
The get_settings response lists pending changes separately from the effective model and effort.
Native connector reconnects reopen the conversation at this same boundary. The shared catalog
provides tool descriptions. A direct server stays unverified until a call in this chat succeeds
under the same registration. Relayed connections use their own tools/list responses. The old process must exit before its replacement starts. A change
of provider carries the conversation across that boundary.

## Recovering an interrupted agy turn

When its backend drops a call, `agy` tries again by itself for some minutes. It then gives the
turn up: it writes an error result on its pipe and says in an `AGY_ERROR:` line on stderr whether the
same may work later. When the turn had written no step yet, `agy` exits and the next message starts
another `agy` on the same conversation; once the turn has written a step, `agy` stays open on
`stream-json` for the next message (agy 1.6.4).

The translator asks for the turn to go on when `agy` says that it may work later, or when its words are
one of the missing-entity 404, backend 500 and 503, deadline and stream-reset forms in
`acp-agy-recovery.json`, or say that every attempt at a reply came out broken and was discarded.
Validation, authentication, permission, quota and cancellation failures never trigger it, whatever `agy`
says of them, nor does a reply the safety filters blocked.

The translator waits 2, 4, 8, 16, 32 and 64 seconds before successive attempts. Each attempt gives a short
continuation on the same conversation, reusing the running `agy` when it stayed open or starting a new
one when it exited, and is made only with every tool call and permission request settled: one still open
once the wait is over ends the turn. The wait comes first because what the
transcript said as `agy` exited, as that a command went to the background, can reach the turn after the
failure did. The original input, tool results and Desktop turn stay in place. Text `agy` streamed before
the failure stays a message of its own, and the turn's reply is what it says after going on. A message
sent during a wait, or not yet read when `agy` gave up, joins the turn with the next attempt. Desktop sees
one result and the session stays busy until success, Stop or final failure. A turn that cannot go on ends
with `agy`'s error, not as a success, and the peer messages it was given stay unanswered. Stop, shutdown
and the loss of `agy` cancel a pending wait. An `agy` that gives up beside background work takes that work
with it, which is a loss: the turn ends with the error and is not tried again.

An `agy` that is killed is lost, not giving up, though it writes an error as it goes. The turn's message
goes to the `agy` opened in its place when the lost one was never given it, or, for a person's message,
when it had shown no output yet. Any other turn it was lost in ends with an error.

## What a Gemini session is given

A session on `agy` is given what a Claude session in Claude Desktop is given, with nothing cut to fit:
Desktop's system prompt, each MCP server's instructions, every tool with its whole description and
schema, and the model ids Desktop accepts. Two channels carry it.

- **The brief** is what the agent is told: Desktop's `systemPrompt` and `appendSystemPrompt` whole,
  each server's `instructions` whole, each tool Desktop marks always-loaded with its whole description
  and schema, every other tool by name with where its whole definition is read, the model ids from
  Desktop's `--managed-settings` (or the reason there are none), the person's Claude memory and the
  skill index. It goes in as system messages that `agy`'s `PreInvocation` hook adds, never as the
  person's words, in passages each known by a mark (`agy-pipe-context.policy.ts`). A conversation is
  given only the passages it does not hold, so a resume repeats none, a change gives what changed, and
  `agy`'s own compaction has them all given again. What a conversation held before a model switch, what
  hooks add and a refreshed skill index go in the same way.
- **The MCP folder** is how `agy` calls tools. `agy` reads a server from the `.agents/mcp_config.json`
  of a folder it is given with `--add-dir`: every tool stays callable through `call_mcp_tool`, its
  whole definition in `agy`'s own schema file. The pipe keeps such a folder, private to the person, for
  the life of the translator, and rewrites it when the session's servers change; `agy` connects what is
  new as its next turn starts. A server is registered under its name as Desktop writes it in a tool's
  name (`Claude Browser` is `Claude_Browser`): `agy` refuses every call to a server whose name has a
  space. A server `agy`'s own config already names stays `agy`'s own and is left out of the folder, and
  the brief says so. A folder that cannot be made stops the session from starting, and one that cannot
  be written fails the open or the server change, each with its reason. The folder holds the loopback
  bridge's bearer, so it goes with its translator, on a signal and on a crash too. A translator that was
  killed outright removes nothing: each folder's `owner.json` names the process that made it, and the
  next translator to start removes a folder of the same user whose process is proven dead. One whose
  owner is alive, unknown or unreadable is left alone, and no link is followed. On Linux a restart of the
  machine proves the owner dead. On macOS it does not, since nothing in the record says which Mac made the
  folder: one left by a killed translator just before a restart stays until the system clears its temporary
  folder. The bridge its bearer was for died with the translator, but the folder can also hold the variables or
  headers of the person's own servers, and those stay valid.
- **An older conversation may still hold servers it was created with.** Builds before this one spoke
  the Agent Client Protocol to `agy` and could hand it servers that way. `agy` keeps those for the
  conversation's whole life, across processes, and each is the loopback bridge of the launcher that
  created the conversation, whose port and bearer died with it. The session map records whether a
  conversation was created with servers (`hasPinnedServers`). Every resume first reads the
  conversation's row in `agy`'s own store (`agy-pinned-servers.sqlite.ts`): `agy` keeps the servers
  there, in `trajectory_metadata_blob`, and declares their tools up front, where its budget drops most
  of them.
  The row is read without a lock and without write access, so a conversation already clean resumes
  even while another `agy` writes to the store, and its database and WAL are not written: no
  checkpoint, and no WAL created where there was none. A store with a WAL is read through it, which
  marks the read in the WAL's shared-memory index (`-shm`), creating that index if it is missing, as
  `agy`'s own readers do. One that holds a dead bridge's servers has them taken out under the write lock
  (`agy-pinned-servers.policy.ts`), and the same conversation resumes with its own context and the
  folder's servers, lazily, at the live address. After a resume of a conversation the store showed
  clean, the map records that it holds none, so a launch that cannot open `agy`'s store resumes it on
  that record; any other conversation such a launch is handed over.

  Before the row changes, its original is written whole under a name of its own, owner-only, synced,
  and only then linked to `<sessions>/agy-originals/<agy conversation>.trajectory_metadata_blob`
  (by default `~/.claude/sessions/agy-originals/`), so that place holds either nothing or a whole
  original. A save stopped part way leaves only its own dotted name, which the next save of that
  conversation removes. The first original is never replaced. When it cannot be written, or something is already there
  that is not an original of the conversation (an empty or cut off file, a link, another's), the row is
  not touched and the conversation is handed over. These copies hold the dead launcher's bearer, like
  the store itself, and nothing removes them; they are the folder's whole content, and their owner may
  delete any once the way back is not wanted. To put one back by hand, with no `agy` running on that
  conversation:

  ```
  sqlite3 ~/.gemini/antigravity-cli/conversations/<id>.db \
    "UPDATE trajectory_metadata_blob SET data = readfile('$HOME/.claude/sessions/agy-originals/<id>.trajectory_metadata_blob')"
  ```

  A restored conversation is cleaned again at its next open through seatd, so a restore is for reading the original
  or for using the conversation outside seatd. A store the policy does not recognise is left
  untouched, and that conversation is not resumed: a new `agy` conversation is opened and handed the
  Claude transcript as text, and the map names it from then on (`acp-pinned-servers.policy.ts`).

The loopback bridge answers for each Desktop server with what Desktop said of it, unchanged. The
file passed to `--agy-mcp-share` only keeps a server from the agent (`off`) or routes an external
Streamable HTTP server with static authentication headers through the bridge (`bridgeHttp`):

```json
{ "servers": { "my-http-server": { "bridgeHttp": true }, "noisy-server": { "off": true } } }
```

For a routed server the pipe keeps the server name, exposes only the local bearer to agy, and sends
the configured upstream headers only to that upstream. Leave the opt-in off for servers needing
interactive OAuth, raw stdio or legacy SSE. A key the share does not know is named in the log and ignored.

The bridge was started as `seatd-pipe --acp` before it was `--agy`. The old flag is no alias: a launcher that still
asks for it is told that the command was not found, that the bridge for `agy` is `--agy`, and that it speaks no ACP.

A launcher of `seatd-pipe --agy` can supply its own server registrations with `--mcp-config /absolute/plan.json`.
The file contains a standard `{"mcpServers": {...}}` map, must be owner-only and cannot be a symbolic
link. The pipe reads it once per launch, preserving the existing inline form; credentials do not
belong on argv. An entry that is no server, or whose `args`, `env` or `headers` hold anything but text, is
left out and named on stderr with why, never with what it holds; a value that is neither a JSON object nor
an absolute path is said to be left out too. Desktop and native registrations retain precedence. A rotated
credential takes effect on relaunch.

## Desktop permissions

`seatd-pipe --agy` applies Desktop mode changes in order. A message, including a peer message,
waits for its preceding change. `agy` is told nothing of a mode: seatd decides each call by the mode
it is asked in, except that a plan-mode message says so.
`agy` reads its model, its effort, the folder it works in and its other folders only as it starts, and
keeps an MCP server it connected until it ends (`AgySettings`). So a change of any made while `agy` is idle
is taken at once and the next message starts a new `agy` on the same conversation. One conversation has one
`agy` process, so a change made while that `agy` has a turn, a command or a subagent running is made once
that work ends (`acp-change-boundary.service.ts`), and the messages sent after it wait until then.
Approval replies and interrupts are still read while a change is pending.

Stop (Desktop's `interrupt`) during a turn stops that turn, and the messages waiting behind it run
after it. Each Stop gets its own action ID even when Desktop reuses a request ID. A turn lasts from
the moment `agy` is given its message until Desktop has its result, and covers a turn `agy` began
itself and a prompt it still holds. When the `agy` holding a turn's prompt is lost before it
answers, a Stop that came for the turn still ends it, with one result saying it was stopped, and the
prompt is not given to the `agy` opened in its place, which stays open, idle, for the next message.
Once that `agy` has the prompt, a Stop cancels it there, as in any turn. A message sent into the
turn that `agy` read ends with the turn. One it did not read, because the turn was stopped, failed,
or ended before `agy` was given the message, is the next turn; an `agy` that let the same message go
unread twice is not given it a third time, and the message gets a result of its own. A message the
person typed must not vanish, stopped or failed. Desktop shows it once as the person's own message,
live and in the transcript, and its result says only that it was stopped. A message that is not the
person's is not shown: after a Stop its result says it was stopped, and after a failure an error
says it was not sent a third time. Under it one warning line says: "agy did not show
that it read the message above, so it was not given a third time. It is yours to send again." That
line is for the person alone. It is a notice on the live stream (`acp-give-back.service.ts`), in no
prompt and in no transcript row, so `agy` is never given it and no hand-over, export or compaction
holds it. A reopened session shows the message without the line. The message's own words are a user
row like any other. A later hand-over to another model tells them as what was said before, never as
a new prompt. Another Stop, or a read `agy` shows later, shows nothing a second time. Stop while no
turn runs reaches every message the
person sent that `agy` has not been given, wherever it waits: behind an open of `agy`, a
`UserPromptSubmit` hook, a change of mode, or the steps before its prompt. Each gets one result in
its place in the queue, saying it was stopped as a stopped turn's does (stop reason `cancelled`),
and `agy` is never given it, even when the open fails after the Stop. A message sent after the Stop
runs. A model, effort or mode change is not a message: one waiting for the open is made of the `agy`
that opens.

A model may be named to a running session by Desktop's name, by `agy`'s own id, or by no name, which is
the model the session was launched with, else `agy`'s own default. Before a model or an effort is refused
as one `agy` does not offer, `agy` is asked again what it serves (`acp-session-change.service.ts`).
`get_settings` answers from what the session holds, whether or not an `agy` runs, with the reason in
`errors` when the last one could not be started.

The person can give a running session one more folder (`add_directory`) or move it to another
(`set_cwd`, `acp-session-folders.service.ts`). Both are validated at once. The folder, permissions and
transcript change together when the owner reaches idle, and a message sent after the request waits for that. An effort picked while a
model change is pending uses the incoming model's roster. Before the next queued message starts
another process, the session publishes its settings and drops the outgoing model's grants.
A move is answered as Claude
Code answers it: moved, `rejected` with why, or `needs_trust` for a folder the person has not trusted in
Claude Code, which Desktop asks them about before it asks for the move again. The transcript, the skills
and Claude's memory of the project move with the session, and a transcript that cannot be moved leaves it
where it is. The settings hooks stay those of the folder it was launched in. When `agy` does not find the
conversation from the new folder, the session goes on in a new one that is handed the transcript.

`mcp_toggle` turns one MCP server off or on (`acp-mcp-refresh.service.ts`). From then on every call of a
server that is off is refused, in an `agy` that still has it too, and the next message goes to an `agy`
started without it. It stays off when Desktop sends its servers again. A server that `agy`'s own settings
turn off is turned on there.

A model switch starts the next program in the folder the session was moved to. It is given each folder
added, unless that folder is somewhere else by then, and each server as the person last switched it, told
after the servers themselves (`pipe-control-replay.policy.ts`).

A document or an image attached to a message is kept in a folder `agy` may read, and `agy` is told its
path; one given as a link is told as the link (`acp-prompt-blocks.policy.ts`). Codex is told the same of a
document and of a linked image, and is given an attached image as an image (`codex-turn-input.policy.ts`).

The translator's queue of waiting work (`queuedActions`) has one writer, `acp-scheduler.service.ts`.
Everything else reads it as a read-only list and asks the scheduler to admit an action (at the back or
at a place), revise a waiting one, reorder the queue, or remove one. The ast-grep rule
`queue-written-by-its-owner` refuses a direct write to `queuedActions` anywhere else: a mutating method, an
assignment, `delete`, `Object.assign` and the like, or a mutating array method borrowed by `call`. It follows no
alias, and the queue stays a plain array, since it is read on every turn.

The Desktop turn's phase (`isTurnRunning`, `isFinalizingTurn`) is read-only on the session and moves
only through `moveTurn` (`acp-turn-phase.service.ts`), by the table in `acp-turn.machine.ts`: a turn
begins, finalizes when `agy` replies or answers, and is idle once Desktop is told it ended or when it
ends any other way. A lost `agy` leaves a running turn to begin again on the one opened in its place.
The two flags always spell one phase. The ast-grep rule `turn-phase-moved-by-its-owner` refuses a
write to either anywhere else.

Every request Claude Desktop can send has one decision in one table
(`acp-request-decisions.policy.ts`), and the types refuse to build while a name in
`acp-desktop-request-names.policy.ts` has none. A served request is answered at once, once the
session is initialized, once `agy` is open, in its place in the queue, or by the drain before a
replace; a request agy has no counterpart for is refused at once with `unsupported_request` and its
reason; a request with nothing to do on agy is answered done. A line naming no request Desktop sends
is a broken line: it is refused at once, like malformed input, with no `error_code`, and never
queued. A control request never waits for a turn to end unless the person expects later messages to
wait for it: a model, effort, MCP server or mode change still queued keeps its place ahead of later
messages, and any other control left in the queue lets a later message join the running turn.
Repeating the same change under the same request ID while it is being served, including while
the queue runner opens the agent, owes a reply but creates no new barrier for Send now.
Send now (`update_queued_message`, priority `now`), and a message sent at priority "now", is decided by
`acp-send-now.policy.ts` from whether a turn is in progress and where the message stands. Whether a
turn is in progress is one definition, `isTurnInProgress` (`acp-turn-progress.service.ts`), that a
Stop reads too: Desktop's turn, one `agy` began itself, a prompt it still holds, or a message given
to `agy` until Desktop has its result, also while `agy` is opened again to be given a lost turn's
prompt. The ast-grep rule `turn-in-progress-from-one-place` refuses a second one. For Send now on
a message still waiting, a message the runner has taken for `agy`, no Stop or withdrawal having
reached it, counts as a turn in progress too: its turn is about to run. The message
stands free, behind a mode change, behind a mode change and then its UserPromptSubmit hooks (that
change still queued, or already sent to `agy`), with its hooks deciding, behind a message, itself taken, blocked by its hooks, or not waiting
(given, stopped, withdrawn, not the person's, or unknown). It is answered `applied` only when it
becomes the next message `agy` is given, ahead of the messages waiting before it but never past a
mode change it waits for; during a turn, the turn is stopped for it at once, or, while hooks still
decide (its own, or those that run once a mode change already sent is in), once they admit it and
only if that same work still runs. When the person presses does not change what Send now does: a
message the runner has taken yields to the one sent now if it can, and otherwise the stop Send now
owes its turn, the one the turn running a moment later would get, is made as that turn starts. Send now on the taken message itself is `applied` and moves nothing, unless
a message sent now may go first: one that owes its work a stop (moved by Send now, or sent at priority "now" during a
turn, while it was taken), or, unless the taken message was itself sent now, any waiting message sent now that its
hooks did not refuse. Then it is `too_late`: the order cannot be promised at the press, since the taken message yields
only to one admitted by the time it reaches its yield, and hooks still deciding or a mode change may hold that one
past it, when the taken message runs first. During a turn `agy` began itself the runner takes no message whose hooks
still decide, and none waiting behind one sent now goes past it until they have. When work blocks a prerequisite mode change, Send now stops that work, preserves the
settings and prompt hooks, and puts the selected message first among messages with those settings.
Earlier messages keep the settings under which they were sent. A delivered, withdrawn or stopped message cannot be dispatched again. A steer `agy` refused goes back in the
queue in the order sent; one refused in an earlier turn joins the running turn as any message
does, so it never holds a message typed after it out of a turn that message can join. No message
starts a turn while a card is open, as none is steered: `agy` reads nothing until the card is closed.
A card holds messages and nothing else: a change sent after a
message waiting for it, a mode change included, is made at once, and the message runs under it once
the card closes. A message sent "later" waits for the card's answer; one typed in place of an
answer closes the cards as it comes, even while it waits for a mode change, and Send now on one
waiting does the same, so its `applied` is true; and once Desktop's input is closed, a card left
open between turns, which no one can answer now, is refused. However a card closes (answered,
typed over, withdrawn by `agy` or as its caller hung up, lost with `agy`, refused), it leaves the open
set through `closeCard`, called only by the settlement (`acp-card-settle.service.ts`), which wakes what waits for it; the ast-grep rule
`cards-leave-from-one-place` refuses any other way. No clock closes a card, and none ends a call to one of
Desktop's own tools (`acp-mcp-forward.service.ts`): both wait for the person as long as they need. Such a call
ends with Desktop's answer, when its caller hangs up, when the person stops the turn, or with the session, and
one ended without an answer is taken back from Desktop.

The same request with priority `next` or `later` changes when a waiting message goes: in the running turn, or
after it. It keeps the message's place and its hooks' admission, stops nothing, and is `too_late` once the
message no longer waits.

Desktop's card needs two options, so a question `agy` asks with one or none is shown with choices that say the
person takes none; the card always takes the person's own words as well.

A Stop seatd cannot make itself is never refused for that. A command a Stop did not end, or whose processes
cannot be proven to be its, is put to the person on a question card (`acp-command-stop-ask.service.ts`): ask it to
end again, end it now, or leave it running, or, where nothing may be signalled, have `agy` end it. The Stop is
answered once they chose, or after 18 s if they have not; the question stays, and what they choose later is done
then. `agy` is told to end what only it can, a schedule of its own, a workflow run or a subagent it names no
conversation for (`acp-stop-by-agy.service.ts`). What each kind of task gets is in `wiki/Desktop-Pipe-Seats.md`.

Desktop shows every error to a Stop as a lost connection. So each Stop that was looked into is answered with success,
whatever it came to (`acp-session-stop.policy.ts`), and a row whose task still runs is listed again at once. Only a
Stop that names no row, one of a row that could not be looked up, and one of a command another session holds are
errors. Whether a Stop ended its task is in the log's `outcome` alone.

A subagent is told by its hooks to end at its next step, and one in the middle of a long answer or command takes none
for minutes. So a Stop does not wait for it (`acp-subagent-end.service.ts`, `agy-hand-over.service.ts`). `agy`'s model is told to kill that one with `manage_subagents`, which leaves the others alone.
Such a kill runs no hook of the subagent's, so the driver reads the end from the call's result. Where the model has not
done it in 14 s, the person is asked whether the work
beside the subagent ends with it. Desktop drops a Stop it has no answer to in 20 s and says that the connection failed,
so a Stop still being carried out is answered within 18 s.

What Desktop asks a session to show is read from what the session holds (`acp-session-views.service.ts`): what a
background task printed, from the log `agy` keeps of it, also after its row ended; the conversation as text; and
the skills and memory files in use. What it asks of the model outside the conversation, a side question or a
title, is answered by another `agy` started for that one answer (`acp-aside.service.ts`), with none of the
session's folders or servers, no tool allowed, and the transcript told to it as words. The session's own `agy`,
its turn and its transcript are not touched. It runs in a marked folder that goes with it, which the `--sync-agy`
mirror leaves out. A title is kept only when Desktop asks for that, as a generated one, so a person's title stands
before it. Desktop's own recaps (`by: "app"`) are refused, since nobody asked for the start and model call each
costs. A Codex session answers both the same way (`codex-aside.service.ts`), with a Codex of its own on a read-only
thread that Codex does not keep. That Codex reads the person's own Codex settings, their connectors included, and
whatever it asks is refused.

Desktop offers a request that sits behind a feature only to a program whose initialize answer or
`system/init` lists that feature in `capabilities`, and it keeps every feature a session's process
ever listed. The translator lists exactly the features it serves (`update_queued_message_v1`). The
names come from the installed Desktop: `scripts/desktop-requests.ts` reads its bundles and prints
every request body it builds and the features it reads, and
`fixtures/desktop-cli-protocol/desktop-requests.json` records them for the version installed. The
table's test fails when a recorded name has no decision, when a table name is in no recorded list,
or when a declared feature is not one Desktop reads; record a new Desktop version with the script
before changing the table.

The Codex translator decides the same names in a table of its own
(`codex-request-decisions.policy.ts`), so a name Desktop gains does not build until both
translators decide it. A request is served at once (Stop, Send now, withdrawal, tasks and their
output, mode, usage, version, checkpoints), at once once `initialize` is answered (context, connectors,
folders, model, effort, settings), in its place in the queue (`initialize`, rename) or by the drain;
anything else is refused
at once or answered done. Codex runs one message at a time, so a message sent during a turn waits
for that turn; a request waits only when it is queued, and then holds the messages sent after it
until it is answered. Send now, and a message sent at priority "now", is served by
`codex-send-now.service.ts`. Any message still waiting is answered `applied` and
becomes the next one Codex is given; requests sent before it move up with it, so they are still served
first and in their order. A running turn is stopped for it, and a message still being
prepared is stopped as soon as Codex names its own turn. Only a message that is no longer waiting is
answered `too_late`, and nothing is stopped. Stop is
decided by the phase the session is in (`codex-stop.policy.ts`): a running turn is stopped, and ends as Claude
Code ends a stopped turn (`acp-stop-reason.policy.ts`): an `error_during_execution` result with
`errors` starting `[ede_diagnostic]`, `terminal_reason` `aborted_tools` or `aborted_streaming`, and stop
reason `cancelled`. A message being prepared (Codex starting, the moment before its
turn) is answered cancelled at once and is never given to Codex as a turn; while Codex is restarted
between turns, so is the next message waiting. Either way Stop pressed again before Codex is open ends
no other message. Codex receives history and new input in one visible,
interruptible turn.
After the history, the next turn carries any stopped message, marked `[Request interrupted by
user]` as Claude Code marks one, so Codex's conversation holds what Desktop shows. With nothing
running Stop changes nothing. Until the stop a Send now owes is sent, which is once Codex names the
turn, withdrawing the message it was pressed for takes it back. A message being prepared can be withdrawn too
until Desktop is told it started, while Codex is started for it as while the one before is ended: it is never
given to Codex, and the next one waiting is.

What a Codex subagent says, and a compaction of its own thread, stay out of the session's answer and
transcript; the steps it takes are shown.

Stopping one task ends that command's terminal and leaves the turn running, in the turn it runs in as
after it (`codex-background.service.ts`); a second stop of it waits for the first and gets the same answer. The
stop goes to the thread that runs the command, which is a subagent's for a subagent's command. The row ends as
stopped only once the command's processes were seen gone, whatever Codex reports meanwhile. A
step Codex runs that has no terminal of its own stops only with its turn, so the person is asked whether to stop
that turn, the session's own or the subagent's that runs the step (`codex-stop-step.service.ts`). A command's
output is kept as Codex prints it, its last 8 KiB, and Desktop can read it while the command runs and
once it is over, also after Codex was restarted (`codex-command-output.service.ts`). The ast-grep rule
`codex-requests-by-table` refuses the word `subtype` in code anywhere in `apps/pipe/src/codex/`
except in `codexRequestNameOf` and the check of Desktop's answers to the session's own questions.

A Codex session takes changes to its folders and connectors while it runs. Codex takes a folder
with a turn, so a moved working folder (`set_cwd`), one more folder (`add_directory`, or
`--add-dir` at launch) and the folders of a permissions write go out with the next `turn/start`,
once, as a permission mode's sandbox does (`codex-session-folders.service.ts`). A move takes the
transcript with it, as on `agy`. Codex itself is started in the folder the session works in then, since
the one it began in may be gone. Codex takes its MCP servers only as launch flags, so
`mcp_set_servers`, `mcp_reconnect` and `mcp_toggle` change what the session holds and Codex is
restarted on the same thread (`codex-restart.service.ts`). Codex is given each server under the name `agy`
would be, since it takes no name with a space or a dot; of two that come out alike one is numbered, and
Desktop is told of each by its own name (`codex-mcp-servers.policy.ts`). What it is owed is the difference
between the servers held and those the running Codex was opened with
(`codex-mcp-servers.policy.ts`), so the same list sent again restarts nothing. It is never
restarted during a turn: the change is answered at once, `mcp_status` shows the server
`pending`, and Codex restarts when the turn ends. Codex lets one process have a thread, so the
new Codex is opened only once the old one has gone, and a command left running, or a subagent
still working, would end with it. Then the change waits for them to end, and the person is asked,
as an `AskUserQuestion` that names them, whether to end them and restart now. "Restart now" ends
only what the question named: if Codex runs something else by then, a subagent's next task included, the
person is asked again. A subagent Codex spawned counts as working before its first turn starts, until Codex says it was ended.
"Wait" holds for that change, and a later one asks again. To end the work
(`codex-restart-end.service.ts`), the working subagents are interrupted first, as each could start
another command, then the commands are ended. What runs is looked at again after each wait, the last
time in the same step that closes Codex: with anything running that the question did not name, that
goes on, Codex is kept and the person is asked again. Subagents that go on starting work would have
them asked for ever, so the third choice, "End everything", is for whatever Codex runs, also what it
starts meanwhile, which takes another round, up to a fixed number. A command not
seen to end, also because Codex went before it answered, is told to the person, in its task's row or
as a warning. A command or a subagent already being stopped is stopped once, for the person's Stop and the
restart alike. Whatever the Codex being ended or its subagents still ask is answered to it as unanswered
and its card withdrawn, and their calls on Desktop's servers are cancelled, each once. A change
that can be made at once is answered when the new Codex is open, or with why it could not be; one
that a message or the end of Desktop's input overtakes is answered then, as held. The open question
is withdrawn when Desktop closes its input.

Desktop goes back to an earlier message, or forks a session, by starting another one from it (`--resume` with
`--fork-session`, and `--resume-session-at` for the last message kept). On `agy` and Codex alike that session begins
with a copy of the transcript under its own id (`acp-fork.service.ts`), and its agent is told the copy as text; the
session it came from is not touched. A Codex fork of the whole conversation copies Codex's own thread instead
(`thread/fork`). A message the transcript does not hold ends the start with an error naming it. A running Codex session
also takes `rewind_conversation` (`codex-rewind.service.ts`), after the turn that runs: a mark in the transcript says
where the conversation goes on from, no reader is given what it took back (`acp-transcript-rewind.policy.ts`), and a
new thread is told the rest. What no longer fits, or a command still running, is answered `rewound: false` with why,
and Desktop starts the session again instead. Files stay as they are.

For MCP Apps, a Gemini session advertises page reads and UI metadata in both initializations; a Codex session
does not, and reads a page only when one drawn before the session was switched to Codex is opened again: Codex
reads it from the server (`codex-mcp-page.service.ts`). On a Gemini session, only a tool listed on the session's
active SDK or opted-in HTTP route can offer a `ui://` page. Desktop reads it through that same connection, ahead
of a message still waiting, since the turn that opened the page is running. The bridge observes the original
tool response before `agy` reduces it to text, in the person's turn and in one `agy` begins on its own, and
carries the server's own content, structured content, `_meta` and resource links beside the message and in the
transcript, for the page alone. The message itself stays the text `agy` gave the model. `_meta` keys that begin
with `claude/` are left out: they are orders to Claude Code that `agy` does not follow, and Desktop draws a turn
as ended on `claude/endTurn`. `agy`'s call ids and MCP request ids are independent. Identical concurrent inputs
need a distinguishing result; an ambiguous call stays text-only. No tool is run again to draw a page.

Desktop owns its SDK servers. An explicit session location requires Desktop's approval even in
bypass mode. Approval is for the exact arguments shown, once. An edited or mismatched reply
does not run the original call. A cancellation or failed approval is not a user denial.
Desktop's answer to an approval card is read once, by `cardOutcomeOf` in
`acp-card-decision.policy.ts`, into a typed outcome: approved, denied, unavailable (Desktop could
not ask), invalid, mismatched (another call or changed input), prohibited or cancelled (and by
what). Both translators settle from that outcome. For `agy`, `acp-card-settle.service.ts` is
the one settlement: Desktop's answer (`answerCard`) or the translator's own closure (`withdrawCard`)
takes the card out through `closeCard` before anything is written, so a late or repeated answer
settles nothing. A card the translator asks on its own, for a call of a Desktop tool that reached the
bridge with no leave waiting, goes through one helper, `acp-own-card.service.ts`. Codex settles in
`settleAsk` (`codex-asks.service.ts`): only an
approval of the exact call shown is accepted, answered to the Codex that asked. Codex cannot run
edited input, so an edited approval is declined.

Whatever Codex asks the person goes to Desktop, and `codex-asks.policy.ts` says how each kind is shown and how
its answer reads to Codex (`codex-questions.policy.ts` for its own questions). Leave for a command, a file change,
more access or a connector's tool call follows the permission mode, also once Desktop has closed its input, when only
what still needs the person goes unanswered. A connector's call is shown with what it was given, since a subagent's
after the turn is drawn nowhere else. A question from Codex or from a connector, and a connector's sign-in link, is put to the
person in every mode, since no mode can answer it. Codex's choices are a question card; a question to be
answered in words, one for a secret, or more questions than a card holds are a form, and what is typed there is
drawn nowhere. The form names the fields that hold a secret, and the journal and ledger of a driven seat keep
`[secret]` in place of what such a form is answered, with no digest of it (`action-record.service.ts`). A note beside a choice reaches Codex apart from the choice. When Codex goes on without the answer, or the turn that asked ends, the question is taken
back and a late answer does nothing. What a subagent asks names it (`agent_id`) and stays open when the session's
turn ends or is stopped, since the subagent goes on; Codex says when it no longer waits. What a connector asks
between turns belongs to no turn, and stays open the same way. So does what one asks while Codex is still opening the
session's thread, which may wait for the answer; if that Codex ends without opening, the question is taken back. The session's own
questions, whether to stop a turn and whether to restart Codex, are asked the same way
(`codex-own-questions.policy.ts`); both can be open at once, and each answer is for the question it names.

Desktop's own servers may be asking the person too, so Codex's calls on them have no time limit: Codex is
started with one of a year for those servers alone, and the session sets none. When Codex gives a call up (it says so,
hangs up or dies), Desktop is told that the call is cancelled. Stopping a turn cancels only the calls Codex then
drops, and a subagent's goes on. Each of Codex's connections is an MCP session of its own on the bridge, so the call
Codex names is told from one numbered alike on another connection.

For `apply_flag_settings`, a `permissions` write is Desktop's whole permission scope and replaces
the one before (`acp-permission-scope.policy.ts`). It may hold `allow`, `deny`, `ask` and
`additionalDirectories`; with any other key none of it is applied, since that key may forbid what the
rules beside it allow. A rule or a folder the bridge cannot read costs the write nothing else and never
widens it: an `allow` or a folder is left out, so the person is asked, and a `deny` or an `ask` becomes an
`ask` of every call of its tool, or of every call when its tool cannot be read either. The person is told
in the session of each rule not applied as written, once. An accepted write clears the
leave waiting for calls of Desktop's own tools and binds each granted folder to its real place at that moment.
The rules then decide each call `agy` asks leave for (`acp-permission-rules.policy.ts`), deny
first, then ask, then allow, as Claude Code does. A deny answers `agy` no without a card, an ask
always draws one, even in bypass, and an allow, or a read inside a granted folder (an edit there in
`acceptEdits`), answers yes without one. An allow must be proven: the tool `agy` itself names the
call as, every place the call names, spelled and with links followed, a command with no shell
syntax, and for an MCP tool the server `agy` named for the call. A model switch replays a granted
folder to the next program only while its real place is the one it was granted for
(`pipe-permission-replay.policy.ts`). A deny is generous: either form of a place, a command's parts with quoting, spacing,
shell keywords, redirections and wrappers set aside, and the text a shell is given with `-c`
(`acp-permission-command.policy.ts`), and any other command the shell would rewrite is
asked wherever a deny or an ask names commands. A deny Desktop writes while a card is open refuses
the call even if Desktop approves the card. A call the person declines is shown with the result Claude Code
gives one, which is how Desktop knows it was declined, and its row ends without a word of a failed task: it
never ran (`endRefusedCall`, `acp-turn-leave.service.ts`).

A tool Desktop serves itself goes through Desktop's own check first (`acp-desktop-check.service.ts`).
Desktop registers `PreToolUse` hooks in its `initialize`, and Claude Code runs them before each call.
There Desktop refuses the call, asks for a card, changes its arguments, or notes that it may go ahead,
under the call's tool-use id; its server later refuses a call it has no note for, such as a session
started in another folder. In bypass mode the hook is the only place that note is made: a permission
request is answered with a bare allow. So `agy`'s call is held while the hooks run, and the MCP call that
follows is forwarded with the same tool-use id and Desktop's arguments (`acp-desktop-grants.service.ts`).
A deny is told to `agy` in Desktop's words, an ask draws the card whatever an allow rule says, and
otherwise the rules and the mode decide. A call that reaches the bridge with no leave waiting is checked
there (`acp-desktop-approval.service.ts`). One whose leave a Stop took back is refused, in a turn or between two.
A check ends with the call it is for: when the turn is stopped, the caller hangs up, or
`agy` or the session goes, the call is refused and Desktop is told to drop the check, so a late answer runs
nothing. The end of a turn ends no check of a subagent's call, which works on past it. A hook that does not
answer in the time Desktop gave it counts as failed, which refuses the call only where Desktop registered it
so (`onFailure`). Only Desktop may change a call's arguments, and only for a tool
it serves. The agent check holds a real `agy` to this: its stand-in for Desktop registers the hook, serves a
`start_session` that starts nothing, and refuses a call its hook did not see
(`check-desktop-tools.policy.ts`, judged in `check-starts-session.policy.ts`).

The launch tool `mcp__ccd_session__start_session` has rules of its own: its exact-name deny and ask rules are launch rules, deny winning
and ask also covering suggestions with no location. Desktop's `disableBypassPermissionsMode` and
SSH `workingDirectoriesAsGiven` keys are refused by name. A model switch keeps permission writes
separate from effort changes. An effort write is `{ effortLevel }`, alone or with `ultracode`
beside it, as Desktop pushes an effort with the session's Ultracode setting; `ultracode` alone is
taken too. `agy` has no Ultracode, so the key is taken as Claude Code takes it for a model that
cannot run it, asked and not in effect, and `get_settings` reports `ultracode: false` and
`ultracodeAvailable: false`, which Desktop reads to stop offering it. A write that mixes keys is
applied as far as the session can take it (`acp-settings-write.service.ts`), and its one reply names the
rest: the top-level keys, the permission kinds with a rule not applied as written, and why an effort beside
permissions was not taken. It is an error when nothing was taken, and when its permissions were not,
because Desktop takes a success as its deny rules holding; the error says that the rest was applied. It gives
names only, sorted, cut and capped; stripping can make two keys print alike, so the list is not a
count of distinct keys. No rule text, folder or setting value is in the reply, because Desktop logs
it. Codex enforces no permission rule, so of a permission write it takes the folders, whatever rules
come with them (`applyCodexPermissions`). `allow` rules alone are answered as success: without them
Codex only asks more. A write with a `deny` or `ask` rule is answered with an error that names those
kinds as not in force and says the folders were applied, because Desktop takes a success as its deny
rules holding, and on an error leaves a mode that asks nothing. That answer also carries
`folders_applied`, by which the launcher knows the write was taken: it keeps the write whole, rules
included, for the program that comes next. The launcher goes by the program's answer to each write, not
by its own reading of the rules.

The bridge does not turn a suggestion into a saved rule or a standing grant for a single approval.

## Gemini handoff contents

A switch to agy uses the recorded cursor, including only the intervening turns on a native resume.
The handoff carries ordered tool inputs, IDs and their results, including error flags. Attachments
use the same private file store as the current user message. When the inline budget is exceeded,
the incoming model receives a short view plus a path to the full ordered handoff. The retained
conversation still belongs to the shared transcript. Only confirmed messages enter the handoff.
The provider-specific reply tests consume the same sanitized acp-agy-reply-contract.json as Splice.

### Turn inbox promotion receipts

A repeat `now` for an entered ID succeeds without another write. The action replies
`{"now":"id","receipt":"done"}` on intake, not on writing a priority line.
With inbox revision 5, callers can include `"acceptsQueued":true` in the
request. If intake still has not been observed after five seconds, they get
`{"now":"id","receipt":"queued"}`. Original clients receive the action
acknowledgment `{"now":"id","receipt":"done","delivery":"queued"}`: priority
is recorded, not delivery. Only the separate message receipt `entered` confirms
intake for those clients. Keep following the original ID or use
`status`; do not submit another copy. A question or draft retains its place in
the terminal. A native program that queues the priority line gets an interrupt
after the daemon rechecks the original target and transcript. A scoped bridge
decides its own turn boundary; late withdrawal or intake still counts.

An admitted priority prompt need not wait for another hook from a stopped
agent. With no background command or subagent to preserve, the pipe releases
the stopped process and opens the same conversation for the new turn.
Otherwise the existing owner keeps its work and takes the prompt at the next
available hook. Stop alone does not force a process change.
