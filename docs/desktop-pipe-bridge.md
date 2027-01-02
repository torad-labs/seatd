# Desktop pipe bridge

`seatd-pipe` translates between Claude Desktop's session protocol and managed agent drivers (`agy`, `claude-stream`, `codex` and `acp`) across model switches and conversation clears. For the process boundary and supervision overview, see [Architecture](architecture.md#what-runs-where) and [Pipe drivers](pipe-drivers.md).

A Gemini session in Desktop is AGY on a terminal the pipe holds (`apps/pipe/src/drivers/agy`). What Desktop sends is
typed there, and what AGY draws, records and asks through its hooks is told to Desktop. There is no other way to run
AGY: `seatd-pipe --agy`, `--adapter agy` and a program's `pipe-agent:agy` all start that terminal. AGY holds the
conversation, its queue and its settings; the pipe carries data and keeps none of them. How each request is carried is in
[Pipe drivers](pipe-drivers.md#desktop-operation-binding). The `acp` driver is for other programs, and two rules keep it
apart: the dependency-cruiser rule `desktop-agy-never-speaks-acp` (no import of the ACP adapter) and the ast-grep rule
`agy-bridge-speaks-no-acp` (no ACP session method by name).

The rest of this page is what the launcher does for every program, and what the Codex bridge does
(`seatd-pipe --codex`).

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

A seat inbox message given to the program in a turn that was stopped before its transcript showed the message is not
given again, because the program may have read it. Its sender is told `uncertain` (`write-unconfirmed`).
`seatd inbox send --wait` then exits 6, prints the message back and names the one command that sends it
again under a new id. `seatd inbox status SEAT ID` says the same later, without the text
([inbox](cli-reference.md#inbox)). On a Codex model the sender is told `entered`: Codex is given a
message's words in the request that asks for its turn, and the message's row is written then.

A first inbox message stays accepted until its launcher asks for input. A write is not proof of entry: the program's
transcript showing the message is.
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
must say the same. One policy holds that for Codex and for a program read through the `desktop` translator (`acp-user-author.policy.ts`): the frame is the message's
line as a replay, the row's marks are read from the same line, and a line seatd writes itself is made there with the
marks both read. Its test has one case for each kind of author, with what the frame and the row say of who wrote it.

- The person's own message, typed in Desktop, has no `origin`.
- The person's message sent through the seat inbox has no `origin` on its frame either. Its row is written as Claude
  Code writes a typed message that came through the SDK: the origin kind `human` and `promptSource` `sdk`. Desktop
  counts a row as the person's own turn when it has no `origin`, or the kind `human` with that `promptSource`. An
  origin of any other kind, or of no kind, is a message nobody typed.
- What seatd notes on an inbox message's row is in that origin: `seatdInbox`, and `inboxIntake: "pending"` on a row
  an older bridge wrote before its agent had shown it took the message in. The daemon reads `origin.inboxIntake` there
  (`pipeInbox.records.provisional`), and the hand-over reads the note from the origin whatever kind it names.
- A message no person wrote (`isSynthetic` on its line: a program's notice, Desktop's own continuation) is recorded under `isMeta`, with the origin kind `unclassified` where its line names none. Desktop draws
  neither the frame nor the row.
- Another session's message (origin kind `peer`) is recorded under `isMeta` too, and drawn as received both times.
- A wake-up of the session's own schedule is marked as Claude Code marks one, `isMeta` and `wakeupSource` with no
  `origin`, which Desktop draws as a trigger line. The schedule it is of is kept on the queued action, not on the line.

Desktop is shown a message it sent as it wrote it.

## Which call a task's row is under

Desktop draws one row for a Bash call. It draws a row of its own only for a task whose call it never drew. So the row
of a command left running is told under the call Desktop drew, from its start to its one end, and Desktop keeps the
one row it has. Desktop is never told the task's own name.

- One policy decides the tool use a row is told under (`desktop-task-row-call.policy.ts`). The session knows the task
  by its own name. It says which call the row was left of on the row's start (`of_tool_use_id`). The policy keeps that
  call with the row until the row ends.
- The `desktop` translator applies it to the facts of the adapter it reads. The Codex bridge applies it to each frame
  as the frame leaves for Desktop (`codex-open.service.ts`).
- Desktop asks of a command by the call it drew (`background_tasks`). The same policy turns that call into the task's
  name for the session. A call open again under the same id is asked of as itself.

A foreground call that failed or was cancelled has its row end before its error result. Desktop holds a failed or
stopped end on a call with no result yet, and drops it when the result is an error. An end that comes after the
result is drawn as "Background command failed" beside the call. The Codex bridge decides this order where it ends a call
(`endCall` in `acp-turn-call-end.service.ts`).

## Desktop requests

A model switch starts the next program in the folder the session was moved to. It is given each folder
added, unless that folder is somewhere else by then, and each server as the person last switched it, told
after the servers themselves (`pipe-control-replay.policy.ts`).

A document attached to a message, or an image given as a link, is told to Codex as a path or the link
(`acp-prompt-blocks.policy.ts`), and an attached image is given as an image (`codex-turn-input.policy.ts`).

Desktop offers a request that sits behind a feature only to a program whose initialize answer or
`system/init` lists that feature in `capabilities`, and it keeps every feature a session's process
ever listed. The names come from the installed Desktop: `scripts/desktop-requests.ts` reads its bundles and prints
every request body it builds and the features it reads, and
`fixtures/desktop-cli-protocol/desktop-requests.json` records them for the version installed. The `desktop`
translator has one decision for each name in one table (`acp-request-decisions.policy.ts`), and the types refuse to
build while a name in `acp-desktop-request-names.policy.ts` has none. The table's test fails when a recorded name has
no decision, when a table name is in no recorded list, or when a declared feature is not one Desktop reads; record a
new Desktop version with the script before changing the table.

The Codex bridge decides the same names in a table of its own
(`codex-request-decisions.policy.ts`), so a name Desktop gains does not build until both
decide it. A request is served at once (Stop, Send now, withdrawal, tasks and their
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
transcript with it. Codex itself is started in the folder the session works in then, since
the one it began in may be gone. Codex takes its MCP servers only as launch flags, so
`mcp_set_servers`, `mcp_reconnect` and `mcp_toggle` change what the session holds and Codex is
restarted on the same thread (`codex-restart.service.ts`). Codex takes no server name with a space or a dot, so each is
given with those replaced; of two that come out alike one is numbered, and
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
`--fork-session`, and `--resume-session-at` for the last message kept). A Codex session started so begins
with a copy of the transcript under its own id (`acp-fork.service.ts`), and its agent is told the copy as text; the
session it came from is not touched. A Codex fork of the whole conversation copies Codex's own thread instead
(`thread/fork`). A message the transcript does not hold ends the start with an error naming it. A running Codex session
also takes `rewind_conversation` (`codex-rewind.service.ts`), after the turn that runs: a mark in the transcript says
where the conversation goes on from, no reader is given what it took back (`acp-transcript-rewind.policy.ts`), and a
new thread is told the rest. What no longer fits, or a command still running, is answered `rewound: false` with why,
and Desktop starts the session again instead. Files stay as they are.

A Codex session advertises no MCP App pages, and reads one only when a page drawn before the session was switched to
Codex is opened again: Codex reads it from the server (`codex-mcp-page.service.ts`).

Desktop's answer to an approval card is read once, by `cardOutcomeOf` in
`acp-card-decision.policy.ts`, into a typed outcome: approved, denied, unavailable (Desktop could
not ask), invalid, mismatched (another call or changed input), prohibited or cancelled (and by
what). A cancellation or failed approval is not a user denial. Codex settles in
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
rules beside it allow. A rule or a folder that cannot be read costs the write nothing else and never
widens it: an `allow` or a folder is left out, so the person is asked, and a `deny` or an `ask` becomes an
`ask` of every call of its tool, or of every call when its tool cannot be read either. A model switch replays a granted
folder to the next program only while its real place is the one it was granted for
(`pipe-permission-replay.policy.ts`).

An effort write is `{ effortLevel }`, alone or with `ultracode` beside it, as Desktop pushes an effort with the
session's Ultracode setting. A model switch keeps permission writes separate from effort changes.
Codex enforces no permission rule, so of a permission write it takes the folders, whatever rules
come with them (`applyCodexPermissions`). `allow` rules alone are answered as success: without them
Codex only asks more. A write with a `deny` or `ask` rule is answered with an error that names those
kinds as not in force and says the folders were applied, because Desktop takes a success as its deny
rules holding, and on an error leaves a mode that asks nothing. That answer also carries
`folders_applied`, by which the launcher knows the write was taken: it keeps the write whole, rules
included, for the program that comes next. The launcher goes by the program's answer to each write, not
by its own reading of the rules.

## Handing a conversation to another program

A switch to another program starts it with what it has not seen: the handoff carries the ordered tool inputs, IDs and
their results, including error flags. When the inline budget is exceeded, the incoming model receives a short view plus
a path to the full ordered handoff. The retained conversation still belongs to the shared transcript. Only confirmed
messages enter the handoff.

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
