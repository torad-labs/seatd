# seatd architecture

Seatd has two related responsibilities: supervise processes and coordinate decisions about their work. A run can wait without a process, and a process can serve many requests. Keeping these identities separate is what makes recovery possible.

## From an event to an effect

```mermaid
flowchart TD
    Source[Trusted TypeScript] --> Build[Build and verify]
    Goal[Caller objective] --> Build
    Build --> Plan[Portable plan]
    Plan --> Run[Admit run and subject]
    Run --> Journal[(Program journal)]
    Journal --> Rules[Reducer then controller]
    Rules -->|request| Claim[Commit and claim]
    Rules -->|stop| Settle[Settle duties and close]
    Claim --> Local[Caller adapter]
    Claim --> Managed[Managed endpoint]
    Local -->|receipt| Journal
    Managed -->|application evidence| Journal
```

A reducer updates scalar state from an event. The controller selects an intent against that updated state. The journal records the operation before external delivery. A lost reply requires reconciliation by the original identity; replay evaluates the record without dispatching again. In the managed case the host also tracks registration and retirement. The two delivery paths above are alternatives, not a broadcast.

Use [the SDK](workflow-sdk.md) for plan versions, [design recipes](../wiki/Patterns.md) for child programs and [deployment](deployment.md#workflow-coordinator) for the boundary between the graph and program writers. The next diagram focuses on process supervision.

seatd keeps a program running independently of the terminal or agent that launched it. A
**seat** is a running program and the identity clients use to inspect or control it.
A terminal seat has a PTY and a modeled screen; a pipe seat is driven over its caller's pipes
and has no screen.

## What runs where

```mermaid
flowchart LR
    CLI["Terminal / CLI"]
    Agent["Agent / API client"]
    Browser["Browser"] <-->|HTTP and WebSocket| Web["seatd-web"]
    CLI <-->|Unix socket: wire protocol 1| Daemon["seatd-daemon"]
    Agent <-->|Unix socket: wire protocol 1| Daemon
    Web <-->|Unix socket: wire protocol 1| Daemon
    Daemon <-->|holder.sock| Holder["seatd-holder"]
    Holder <-->|PTY input and output| TUI["Terminal program"]
    Daemon <-->|C ABI via bun:ffi| Screen["rio-vt screen engine"]
    Daemon --> SQLite[("SQLite")]
    Caller["Pipe caller"] -->|stdin| Pipe["seatd-pipe"]
    Pipe -->|stdin plus seat lines| Child["Pipe program"]
    Child -->|stdout and stderr inherited| Caller
    Pipe <-->|Unix socket: wire protocol 1| Daemon
```

- **`seatd-daemon`** authenticates local clients on `seatd.sock`, dispatches verbs, and owns
  seat metadata, screen state, messaging and subscriptions. Durable state such as declarations
  lives in SQLite. The daemon feeds terminal output to rio-vt to make screen reads, styled
  captures and change notifications available even when nobody is attached. It delegates
  process observations and transcript reads to `--seat-reader` child processes so slow reads
  don't block the daemon. A write to `seatd.db` only adds to its write-ahead log, without a disk sync. Once
  the log is about 4 MiB long, a `--database-checkpoint` child process copies it into the database, which
  does sync. SQLite would start the log again, with a sync, at the daemon's next write, so the child keeps
  a read open that prevents this until three copies in a row were quick. While the disk is slow the log
  grows instead. Past 64 MiB, a write of the daemon's copies it after all, as SQLite does by itself.
- **`seatd-holder`** owns the PTYs and terminal children. It forwards bytes and keeps bounded
  replay so a new daemon can take over. It does not emulate a terminal or implement client
  verbs. Restarting the daemon does not end held terminals; restarting the holder does.
  With `SEATD_TERMINAL_HOLDER=off`, the daemon owns the PTYs and restarting it ends those seats.
- **`seatd-web`** is a separate gateway. Browsers connect to it over HTTP and WebSocket; it
  talks to the daemon using the token for the browser session's assigned role, without exposing
  the daemon socket on the network. Local invitation and revoke commands use `web.sock`.
- **`seatd-pipe`** connects to `seatd.sock` as a wire-protocol-1 client. For a registered seat,
  it gets the launch plan with `pipeSpawn`, relays caller input and seatd's `pipeInput` lines
  to the child's stdin pipe, and reports its PID and exit with `pipeReport`. A loaded machine can hold the
  launcher up, so when the daemon finds the child gone first, it waits up to 30 seconds for that report, or
  2 seconds while the daemon is stopping. If the launcher's connection was lost, the launcher counts as gone
  too, and the seat ends without that wait, with no exit. An idle connection the daemon closed is not lost.
  A child that moves to another scope is not gone: see [A program that changes scope](#a-program-that-changes-scope).
  One child capture owns stdin, stdout, stderr and exit. It feeds the journal and any Pipe Events
  subscriber from the same physical reads and completed writes. If the journal is unavailable, an ordinary
  program still runs through the same stream. A managed program needs its journal.
  For Desktop, the launcher binds the [adapter and translator](pipe-adapters-v2.md) to each new child,
  including a replacement. If a descendant holds the old stdout open beyond the drain grace,
  the relay cancels that capture's reader and reports incomplete output before publishing the exit.
  It can re-register a live child after daemon restart.
  A caller may rename the seat while it runs (capability `pipe-seat-rename`). The wrapper still registers and
  reports under the launch name, which stays the seat's key: a re-registration of a process the daemon still holds,
  under its token and scope, is answered with the plan it runs (`PipeLaunches.again`, which checks that a new pid is
  the seat's process), so a wrapper whose `identify` hears the new name after a lost connection keeps the seat as it is.
  Such a re-registration launches nothing, so the admission a stopping daemon closes does not refuse it (a verb's
  `launchesSeat` judges each call). A quiesced daemon refuses the launcher's asks too, but takes its word on a line or a
  command it was handed before (`endsHandedWork`), so a message it handed back is offered by the next daemon and is not
  told as one that may have gone in. The stored rename is marked as a pipe seat's: the next daemon's takeover leaves
  it waiting while the episode's process still runs, and drops it otherwise; the episode a
  re-registration opens takes it up again when it continues the renamed process (`seat-pipe-names.service.ts`); any
  other episode under the launch name drops it.
  For a typed clear on a translator, the wrapper sends a private drain request at the clear's
  position on stdin. The translator acknowledges only after its action queue has finished. A peer's
  replay, a withdrawal, or a single turn result is not that acknowledgement. Permission answers
  still pass while the clear waits. A translator that cannot acknowledge, as an external one may not, is
  replaced once the launcher has read the end of every turn it gave it.
  The launcher owns the clear until the replacement can start, including while it reads the old
  session record. If input closes first, it reports the clear and later held messages as unexecuted.
  A terminal child exit closes input before its remaining stdout is drained: real replies still reach
  Desktop, the private receipt never does, and neither can start another program. Caller stdin EOF
  closes only input; the current program can still speak. Plain Claude handles its own clear.
  A launcher asks a capable daemon for the current profile's routes on each model selection
  (`pipeModelSwitches`), without spawning or adopting a seat. A standalone launcher rereads its
  map. Older daemons supply only launch-time routes. A route change does not move a running
  conversation until a model is selected. With the daemon away, a selection waits for it once, for up to 2 s, and
  then goes by the last plan, or by the route Splice's local map has turned on for a model that plan has none for.
  A model neither has a route for runs on plain Claude, as in the daemon's own plan; a route that only the daemon's
  profile turned on since is not known until it is back.
  What seatd still holds for a seat when a switch replaces its program goes to the program that takes over: the
  launcher's `replacing` report carries `keepsConversation` for a switch and leaves it out for a clear, which ends
  the conversation the message was sent to. A daemon that missed that report, as one that was away or has restarted
  since, learns it from the program's `replaced` report or its registration: `conversationSince` is the replacement
  the running conversation began in, and an older launcher, which sends none, is taken to have begun a new one. A
  clear whose program cannot start goes back to the conversation, and the `replaced` report says so, so until that
  report seatd keeps what was sent before the clear. A launcher that takes no line yet keeps nothing: seatd holds the
  message and offers it again once the launcher asks.
  A switch waits until the running program has finished the messages it was given. The program says so
  itself for each message, and a launcher still waiting for one while the program is idle asks it
  something harmless: the answer comes after everything written before it, so a message not heard of
  by then is over. When the wait does run out, Desktop is told that messages were still waiting to run.
  Replacing the program for another program's model or a clear ends the background commands and subagents it still
  runs, so the launcher first asks the person on Desktop's question card, on every route: "Wait" or "Switch now"
  ("Clear now" for a clear). It names what runs. With "Wait", or no answer, the change is made by itself once that
  work has ended, and it then stops no turn either. "Switch now" is for the work the question named: with other work
  running by then, the person is asked again. The question goes when the work ends, on Stop, on a newer pick and when
  the session closes; after a Stop the change still waits, and the next message or change held behind it brings the
  question back. While a switch waits so, messages go on to the running program; those after a clear wait for the new
  conversation. A newer pick takes the place of one that waits, whose request is answered as not made; the same model
  picked again after "Wait" asks again. A clear runs before a switch that waits. With nothing running, or for a model
  the same program serves, nothing is asked.
  The launcher knows only what the program lists to Desktop in `background_tasks_changed`: a program that lists
  nothing is taken to run nothing. On plain Claude a typed clear is Claude Code's own, and nothing is asked.
  A model that another session's `start_session` asked for, and that came too late for the launch, is set once the
  first turn is over. Nobody at the session picked it, so it asks nothing and ends nothing: for another program's
  model it waits for that work to end, and for a turn begun meanwhile. The effort asked with it is not set if
  Desktop refuses the model.
  A model switch stands once the program started for it accepts the switch. Until it answers, messages
  and other switches wait while Desktop's other requests and answers go on to it. With no turn running,
  Stop cancels the person's messages held behind a switch or a typed `/clear`. Each gets one stopped
  result, in order, and neither program receives the message. The switch or clear itself continues.
  Stop still reaches the current program. Messages sent afterward wait and run. During a running turn,
  Stop targets that turn and the held messages run after it. A refusal of a switch, the
  program ending before it answers, or a failed write to a program that stopped taking input
  before it answered, starts the program it replaced again, as when the replacement
  cannot start, so Desktop and the running program agree. If that program cannot start either, the
  launcher tells Desktop the session ended and exits 1. If a replacement accepts but the launcher
  cannot publish its ownership, queued messages fail and the launcher exits nonzero even when
  the child exits cleanly. No holder or screen parser is involved.
  Between the two programs the seat keeps its name and its slot, for up to 69 seconds after the
  launcher said it is switching, the longest that takes with the way back to the program before. A kill in that time ends the next program too, and so does one that
  lands while the daemon stops the scope of a program it found ended. No kill reaches the launcher,
  which runs outside the seat and starts that program anyway. While the daemon holds the killed seat,
  the program the launcher reports becomes the one the kill has to end
  (`seat-lifecycle-scope.machine.ts`). Once the seat is gone, a program reported or registered under
  its launch's token is refused and ended (`seat-pipe-killed.service.ts`), and a launcher whose
  registration is refused for that reason ends itself and what it runs. A daemon that starts in between
  knows of no kill, and registers the program as a running one.
  The permission mode a replacement is started in follows what became of each mode Desktop asked
  for, not the asking (`pipe-mode-record.policy.ts`). An accepted mode, or the mode the program
  last said it is in, is carried. A mode the program refused, or left unanswered when it was
  replaced, is not: the replacement starts in the mode before it, unless the request could only
  restrict the session (to plan, or off bypass), which is still asked of the replacement. The mode
  on a replacement's argv is a seed, not a reading of the mode it runs in.
  What Desktop asked and the program had not answered when it was replaced is asked of the replacement under the
  same id, when it only reads or sets a value (`pipe-asked-again.policy.ts`): the context usage,
  the settings, a mode, an effort, the MCP servers. It goes in after the settings already accepted, and the
  replacement gives its own yes or no. A `set_model`, a request about a turn, and a value a later accepted one
  overtook are answered as not done.
  The model and effort a replacement runs on follow the answers too: each is the one asked last among those a
  program accepted, in whatever order the answers came, or the launch's own. One refused, or not answered
  when the program was replaced, counts for nothing, and the sessions this one starts are told the same
  (`pipe-accepted-settings.service.ts`). An answer still on its way as the program is stopped counts: when the
  program owes one to a setting that is replayed, its replacement starts at once but is given its first line only
  after the rest of that program's output is read, and a seat that goes back because a replacement could not start
  reads it before the start, which names the model. Every setting of a flag write is followed by itself: a write
  that names only Ultracode leaves the effort as it was (`pipe-kept-lines.policy.ts`).

[Harness profiles](harness-profiles.md) provide program-specific behavior as data, not code.
See the [CLI reference](cli-reference.md) for the commands that operate on seats.

### Pipe Events v1

An application can opt a launch into [Pipe Events](pipe-events.md). The launcher observes the child end of
the pipes, not the Desktop interface: a daemon-injected message reaches the same input writer as caller
bytes, and child output is observed before any Desktop translation by the launcher. Replacements get
distinct child numbers. A private local socket fans out a bounded history and live events independently
of daemon registration. The daemon's wire protocol, content-free subscriptions and durable inbox are
unchanged. No event archive or new database is required.

### The Desktop return stream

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
rule and the same meter as a managed pipe's (`metering-v2`), and reported with the ledger's word on whether a turn
is open (`pipe-fleet-report.service.ts`). A
finished turn a program shows again, an echo the launch has seen before and then its earlier result, is history:
it leaves no turn open, so replacing that program adds nothing for Desktop. An echo not seen before, or any sign
of work after it, is a turn that runs, and an earlier result coming by again leaves it open.

A Stop of a child seat pressed while seatd is away is held, and sent once the launcher is connected again
(`pipe-child-seats-stop.service.ts`): it names one episode, so it can reach no other seat. It is answered as failed
only when the launcher ends or seatd refuses the seat for good.

The `agy` translator takes news from the driver of one connection, never by the most recent prompt.
What it says beside an answer goes in informational frames and is never a Desktop control request. Model and effort readback reports the session's
applied values, not host configuration files.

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

### Starting agy signed in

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

### One agy process per conversation

A message during work goes to the running process through its next invocation hook. A waiting Stop hook wakes
for steering even when the task list is empty or late. Stopping a turn cancels its commands and keeps the pipe.
Settings that need a new process take effect when agy reports idle. The old process must exit before its
replacement starts. A change of provider carries the conversation across that boundary.

### Recovering an interrupted agy turn

When its backend drops a call, `agy` tries again by itself for some minutes. It then gives the
turn up: it writes an error result on its pipe, says in an `AGY_ERROR:` line on stderr whether the same
may work later, and its process exits (agy 1.6.3). The conversation outlives the process, and the next
message starts another `agy` on it.

The translator asks for the turn to go on when `agy` says that it may work later, or when its words are
one of the missing-entity 404, backend 500 and 503, deadline and stream-reset forms in
`acp-agy-recovery.json`, or say that every attempt at a reply came out broken and was discarded.
Validation, authentication, permission, quota and cancellation failures never trigger it, whatever `agy`
says of them, nor does a reply the safety filters blocked.

The translator waits 2, 4, 8, 16, 32 and 64 seconds before successive attempts. Each attempt gives a short
continuation to a new `agy` on the same conversation, and is made only with every tool call and permission
request settled: one still open once the wait is over ends the turn. The wait comes first because what the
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

### What a Gemini session is given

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
interactive OAuth, raw stdio or legacy SSE. The keys that once rationed tools (`dispatcher`,
`toolBytes`, `eager`, `guide`) do nothing now, and a file that still has one is told so.

A launcher of `seatd-pipe --agy` can supply its own server registrations with `--mcp-config /absolute/plan.json`.
The file contains a standard `{"mcpServers": {...}}` map, must be owner-only and cannot be a symbolic
link. The pipe reads it once per launch, preserving the existing inline form; credentials do not
belong on argv. An entry that is no server, or whose `args`, `env` or `headers` hold anything but text, is
left out and named on stderr with why, never with what it holds; a value that is neither a JSON object nor
an absolute path is said to be left out too. Desktop and native registrations retain precedence. A rotated
credential takes effect on relaunch.

### Desktop permissions

`seatd-pipe --agy` applies Desktop mode changes in order. A message, including a peer message,
waits for its preceding change. `agy` is told nothing of a mode: seatd decides each call by the mode
it is asked in, except that a plan-mode message says so.
`agy` reads its model, its effort, the folder it works in and its other folders only as it starts, and
keeps an MCP server it connected until it ends (`AgySettings`). So a change of any is taken at once and
the next message starts a new `agy` on the same conversation. A message sent into a turn ends that turn's
`agy` at its next model call, and the new one answers it. An `agy` with work running in the background
is kept beside the new one until that work ends. What ends there leaves its message in the
conversation's folder, and the new `agy` is woken once it lies there (`agy-hand-over.service.ts`). As the
new `agy` starts it is told what still runs. A task whose message already lies there is over, whatever the
`agy` that ran it has said so far.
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
unread twice is not given it a third time, and the message gets a result of its own: stopped after a
Stop, and after a failure an error that says so. Stop while no turn runs reaches every message the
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
(`set_cwd`, `acp-session-folders.service.ts`). Both requests let messages through once validated. The folder,
permissions and transcript change together when the owner reaches idle. An effort picked while a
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
path; one given as a link is told as the link (`acp-prompt-blocks.policy.ts`).

The translator's queue of waiting work (`queuedActions`) has one writer, `acp-scheduler.service.ts`.
Everything else reads it as a read-only list and asks the scheduler to admit an action (at the back or
at a place), take one to run, put one back where it was, revise a waiting one, reorder the queue, or
withdraw one. A reorder that would drop, add or repeat a member is refused. The ast-grep rule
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
still decide, and none waiting behind one sent now goes past it until they have. A message that would still follow another message, that waits on a
mode change still queued behind the running work and then on its hooks, or that is not waiting is
answered `too_late`, keeps its place and stops nothing. A steer `agy` refused goes back in the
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
until it is answered. Send now, and a message sent at priority "now", is decided by
`codex-send-now.policy.ts` from the phase the session is in (not initialized, Codex starting, the
moment before the message starts, a turn running, the ended turn being
recorded, Codex restarting with a message waiting, idle with or without waiting work) and where the
message stands (being given, next,
behind messages only, behind a request, unknown). Any message still waiting is answered `applied` and
becomes the next one Codex is given; requests sent before it move up with it, so they are still served
first and in their order. A running turn is stopped for it, and a message still being
prepared is stopped as soon as Codex names its own turn. Only a message that is no longer waiting is
answered `too_late`, and nothing is stopped. Stop is
decided by the same phases (`codex-stop.policy.ts`): a running turn is stopped, and ends as Claude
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
restarted on the same thread (`codex-restart.service.ts`). What it is owed is the difference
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
(`pipe-permission-replay.policy.ts`). A deny is generous: either form of a place, a command's parts with quoting, spacing and
wrappers set aside (`acp-permission-command.policy.ts`), and a command the shell would rewrite is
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

## Workspace layout

| Path | Role |
| --- | --- |
| `apps/cli/` | Builds `seat` (launch), `seatd` (control), `seatd-attach` and `seatd-send`. |
| `apps/pipe/` | Builds `seatd-pipe`: the pipe-seat launcher and its `agy` and Codex translators. |
| `apps/feature-daemon/` | Builds `seatd-daemon`: the Unix socket endpoint, verb dispatch, and seat features. |
| `apps/terminal-holder/` | Builds `seatd-holder`: PTY ownership, child lifetimes, and output replay. |
| `apps/web/` | Builds `seatd-web`: browser gateway and static xterm frontend. |
| `packages/client/` | Bun/TypeScript client for wire protocol 1. |
| `packages/holder-protocol/` | Frames and messages for the private daemon-to-holder socket. |
| `packages/host/` | Host contracts and Linux/macOS adapters for host and process facts, containment membership, socket leases, and service readiness and watchdogs; also signal-number tables, and `files/private-file.ts`, the one whole-file private write and replace every app's host-files adapters use. |
| `packages/pipe-adapter/` | What a TypeScript pipe adapter is written with: its types, the runner of the executable protocol and its build into one file. The daemon never loads an adapter. |
| `packages/pipe-plan/` | Pure model-switch plan shared by the daemon and `seatd-pipe`. |
| `packages/protocol/` | Client wire framing, verbs, error codes, capabilities and seatd root resolution. |
| `packages/screen-engine/` | TypeScript bindings and the Rust rio-vt library for parsing and rendering terminal screens. |
| `packaging/` | systemd units and launchd plists copied by `bun run build` on the relevant platform. |
| `scripts/` | Build, project checks, the parity runner and the pre-commit hook. |
| `ast-grep/` | Structural lint rules. |
| `fixtures/` | Recorded screens and test data, including frozen tmux parity fixtures. |

## Ports and adapters

The feature daemon is a modular monolith with hexagonal boundaries. Start in
`apps/feature-daemon/src/`:

- `server/` handles framing, connections and dispatch.
- `features/<feature>/` holds domain rules, ports, services and `*.handler.ts` files
  (mostly `*-verbs.handler.ts`). Handlers turn requests into use cases and results into
  replies. Services use ports to access operations such as launching a process or storing
  a seat. Features do not import one another; the composition root connects them.
- `kernel/` holds small shared types and contracts that don't depend on features.
- `adapters/` contains concrete implementations grouped by technology: Unix sockets, terminal
  holder, SQLite, files, clocks, and platform services. Runtime I/O sits at the boundary.
- `composition/` chooses and wires the implementations. Factories receive their dependencies
  as parameters; there is no dependency injection container.

For example, when a spawn arrives, the seat handler calls the seat service. Its lifecycle
machine decides the transition; the service carries out the effects through ports. The
composition root supplies a launcher backed by the holder in production and can supply a
controlled PTY implementation in tests.

| Suffix | Use |
| --- | --- |
| `.types.ts` | Domain values and types. |
| `.policy.ts`, `.machine.ts` | Pure decisions and state transitions, respectively. |
| `.port.ts`, `.repository.ts` | Interfaces for an external operation or stored state. |
| `.service.ts`, `.handler.ts` | Application use cases and delivery entry points. |
| `.adapter.ts`, `.memory.ts`, `.sqlite.ts` | Technology, in-memory and SQLite implementations of ports. |
| `.contract.ts` | Reusable test suite for implementations of a port. |
| `.test.ts`, `.integration.test.ts`, `.e2e.test.ts` | Unit, real adapter and whole-system tests. |

A filename such as `main.ts` needs no role suffix. Leading `_` marks test helpers,
which production code must not import. The names `index`, `utils`, `helpers`, `common`,
`misc` and `shared` are banned.

## State machines

In the daemon, machines take a state and an event and return the next state plus explicit effects. They
do not read the clock, open files or signal processes; services execute effects through
ports and turn their results into events. Transition tables make the ordinary and failure
paths testable without spinning up an operating system service.

| Machine | What it decides |
| --- | --- |
| Seat lifecycle | Goes from `absent` through `spawning` to `live`, or directly to `live` when adopting a held terminal. Handles stops (`killing`) and exits awaiting scope cleanup (`exitedAwaitingScope`). A `settled` or `stuck` seat can become `removed`; `stuck` means a stop could not end the scope or the leader. |
| Daemon lifecycle | Takes the lease, binds the socket and recovers state before reporting readiness. Handles quiescing, draining, shutdown and crashes. |
| Connection | Handles token authentication, requests, observer streaming, limits and closing the socket. |
| Attach token | Tracks an attach token's validity and one-time redemption for its seat. |
| Closed-loop submit and turn entry | Decide when the terminal is ready to take input and how to observe, submit or refuse a typed turn. |
| Message delivery | Tracks the progress and outcome of a queued message. |

### Seat facts

The seat service is the one writer of a seat's record, and it says what it committed through one port,
`features/seats/seat-facts.port.ts`, wired in composition (`seat-bridges.ts`). Nothing else publishes seat
changes: no reader learns of a change from a registry or screen write.

| Fact | Says | Keys |
| --- | --- | --- |
| `entered` | The seat moved from one lifecycle phase to another (`spawning`, `live`, `killing`, `exitedAwaitingScope`, `settled`, `stuck`). | `seat`, `episode`, `pid`, `from`, `phase` |
| `leaderReplaced` | A live seat's program was replaced under the same episode. | `seat`, `episode`, `pid`, `previousPid` |
| `removed` | The seat's record is gone. | `seat`, `episode` |
| `screen` | The seat's screen was `opened`, `restored`, `reset`, `truncated`, `frozen` or `closed`. | `seat`, `change` |

A fact is published only after the transition it names has run all its effects and the registry holds the
result, and only once the outermost seat operation has returned, so no reader runs inside a transition. A
transition whose effect throws publishes the record its earlier effects left in the registry, since the
registry holds it. A launch's success path runs tentatively: its facts are numbered only if the launch
answers success, so a spawn whose bookkeeping fails, or that was cancelled, is never heard to go live or open
a screen, and its screen is closed unheard before its cleanup's facts (`killing`, `removed`) are published.
Only the launching seat's facts are tentative: another seat the operation changes (an extension that stops
one, say) is heard whether the launch succeeds or not.
Each fact carries a `revision` that orders the facts of one daemon process without gaps; key reads by
`seat` and `episode`, never by `revision` across a restart. `episode` is undefined only before a seat's
first episode opens. A record change that names none of these (a stop retried, a stamp noted) is
bookkeeping and publishes nothing.

Readers cannot change a decision. The feed hands each fact first to every subscriber of all seats (the fleet
observer), then to the watchers of that seat (`ServerSeatChanges`: waiting extension calls, attempt leases,
task signals), who read the seat again. No fact is merged into another, so a lease watcher hears every loss
of its generation. A reader or watcher that throws is logged; the seat service and the readers after it go
on. Each subscriber and watcher is disposed on its own. Facts are in-process and volatile; durable answers
come from the stores that hold them. Watchers still read the registry and the screen when told, so a
subscriber that changes a seat while the fact is fanned out can move what a later watcher reads, until waits
judge the fact they are given rather than reread the views. A wait sees a seat as `starting` until its launch
answers, and as `absent` once that launch has failed, even while its process is still being reaped.

### Readers

A client that shows or waits on seat state is a reader: it follows what the daemon publishes and never
changes a decision. Where the daemon publishes nothing it needs, a reader re-reads by key on a clock, and that
clock is bounded; it never issues another command. A reader checks the daemon's capability before sending a
stream argument the daemon might not know, since an older daemon ignores unknown arguments, and without it
keeps its keyed reads. A snapshot read beside a stream is never taken for its history: a fact the stream
delivers while a read is in flight wins over that read's answer, and a loss the stream reports is filled by
reading again.

| Reader | Follows | Re-reads by key | Why that clock stays |
| --- | --- | --- | --- |
| Workspace viewer, pane activity (`apps/cli/src/workspace/workspace-activity.service.ts`) | One `subscribe-events` stream for all seats, without `output` events: `activity` carries the daemon's assessed word (`subscribe-events-assessed`), which the pane shows as `status` and `seatd list` do, and `exit` says `dead` | A pane seat's `status` once when it appears, its program starts or the stream opens; every pane seat after a `diverged` notice, and on the next tick | The stream carries no snapshot, and a start says nothing of what the program does. While this stream is live, the 5 s clock reads only a pane whose last read failed or brought no activity. The daemon assesses a seat when it is read or on its 5 s sweep, so a change reaches the stream up to 7.5 s late. Each viewer holds one of the daemon's 256 places for subscribers that leave `output` out, counted apart from the 64 a plain `seatd subscribe` takes; a refused stream is not asked for again until the viewer reconnects. A daemon without `subscribe-events-assessed` reports an `unknown` assessment as `working`, so a seat its stream calls `working` is read once when it says so and then every 5 s while it does; the viewer takes its `output` too, and so one of the 64 places. Without `subscribe-events`, or while the stream is down, every pane's status is read each second |
| Workspace viewer, layout | Nothing: the daemon publishes no workspace change | `workspaceGet` every 5 s while the stream is live, every second without it; a closed connection is reopened on the same tick | Another client's layout edit has no event; the viewer's own edits apply from their reply at once |
| Browser page (`apps/web/src/browser/browser-session.service.ts`) | Nothing but the attach streams of the panes it shows | `list`, the workspaces, and the `status` of each pane shown, every 5 s and when it connects | A program that [changed scope](#a-program-that-changes-scope) has no event: the daemon stores nothing of it and learns it by asking the host when a seat is read. Nor has a renamed or removed seat, or an edited workspace. `subscribe-events` would tell the page only of a seat's start, activity and exit, and the page would still need this clock for the rest |

### Launcher control

The listener records the original Unix connector separately from the token principal. On Linux a socket pidfd
pins a life during the process-table read; a PID alone is explicitly weaker evidence. On macOS the connector's
audit token is compared with the current process's PID version. Passing a socket does not change its connector.

The stock launcher negotiates a private channel in the token exchange. Its initial random key stays out of the
child's environment and arguments. A new socket receives a new challenge. Registration, input, process reports
and metering authenticate the verb, complete arguments, generation and increasing serial with AES-GCM. The reply
is encrypted with a separate reply context. The daemon saves the binding before returning the plan. Reconnection
uses the original launch key even if the connection presents another credential. The seat token still identifies
the seat; it cannot substitute for the key. The registration, polling and final-report connections share no counters.

An older client retains legacy wire behavior for unprotected seats. It cannot adopt or control a protected seat.
The database now contains private launch material: protect it and its backups like the daemon's token files.
This mechanism does not isolate mutually hostile programs sharing an OS account.

### Protected handover and attribution

A new holder challenges the daemon before switching controllers. The controller proves the hello and then each
controller frame with HMAC-SHA-256 over a per-connection nonce, an ordered counter and the entire framed request.
A separate tag preserves the frame size limit. The input path signs one frame without a process-table walk.
A replayed, omitted or invalid tag drops the connection, not the terminals. A legacy holder answers the standard
hello directly. Its replay and normal I/O remain available and the connection is reported as legacy. An isolated
launch must use a protected holder or wait for an upgrade.

The daemon assigns every negotiated pipe launch its own ID, a realm (initial run, ID and authority revision),
its parent realm when nested, and a child ID. Replacement advances the child ID and generation only. The
private registration records the exact scope, boot, launcher and child lifetimes. Recovery does not derive a
launch from an episode or a renamed seat. Host-only calls recheck live process ancestry, including a pending
child of a known launcher. A partial walk cannot establish owner authority.

Inbox admission records a verified connecting lifetime when available and links a known child to that launch.
It stores no credential with the attribution. The sender label and text are independent; a keyed retry reads
back the first answers and never rewrites their peer.

## A program that changes scope

On Linux a seat's program starts in the seat's own systemd scope, and it may leave that scope while it runs:
`seatd-pipe -- systemd-run --user --scope PROGRAM` becomes `PROGRAM`, with the same pid, in a scope systemd made for
it. Systemd removes the seat's scope once nothing is left there. The program is still the seat's.

- **What ends a seat is the end of its program.** A seat's leader is one life of a pid, the pid and the start the
  kernel gave it, and only a proof that this life ended makes the leader gone (`seat-leader-life.service.ts`,
  `seat-pipe-leader.service.ts`). Where it runs is never that proof, and a later process with the same pid has another
  start, so it is never taken for the program. A pipe seat whose program moved therefore runs on, records the exit its
  launcher reports, and keeps its name and its slot against a spawn that asks for either. Where the host would not
  give the start as the seat began, the leader is known by its pid alone, and lasts until no process has that pid.
- **The seat says so.** A `list` row, `seatInfo` and `status` carry `changedScope: true` as their last field while the
  program runs outside the seat's scope, and no field at all otherwise. The CLI and the browser page add "changed scope"
  to the seat's state. The host is asked where the program runs, and nothing is stored: `seatInfo` and `status` ask at each call, and
  `list` answers from the daemon's last reading of the seat, as it does for the seat's activity. A list that finds that
  reading over a second old has a new one taken, for the lists after it, so the first `list` after a quiet time may be up
  to 7.5 seconds behind. The seat's session, its transcript and `seatProcessCheck` are then read from the program and the
  processes below it. `seatUsage` gives no figures for such a seat, since the other scope may hold other programs, and the
  seat's caps no longer hold the program.
- **A stop ends the program where it is.** The seat's scope is stopped first, for whatever stayed in it. The leader
  is then ended through its own handle (`seat-leader-stop.service.ts`): a terminal seat's by SIGKILL, a pipe seat's by
  `TreeStop`, which hangs up on the program and every process below it, waits the scope's stop timeout, and freezes and
  kills what is left. The scope the program moved to is never stopped, since it may hold processes that are not the
  seat's. The tree stop has these limits:
  - A process whose parent has exited is no longer below the program, so it is not found.
  - It signals no program of the daemon's other seats, nor anything below one, since each runs in a scope of its own. A
    `seatd-pipe` it ends passes the hang-up on to its program, as it does when a scope is stopped. It does not know the
    seats of another daemon, so one below the program is ended with it.
  - The scope and then the program may each take the whole stop timeout. A daemon that is stopping gives its seats 15
    seconds in all and then exits, so a program that ignored its hang-up may run on.
- **A pipe seat's program the daemon cannot end keeps the seat.** One that has become another user's, as a program
  `pkexec` starts, takes no signal from the daemon. The stop fails, is tried again as a scope's is, and leaves the seat
  `stuck`. The seat holds its name and its slot, and tries again every 30 seconds, until the program ends. `sudo` is no
  such program: it takes the daemon's signals, and passes the hang-up on to its command. A terminal seat's stop fails, is
  tried again and leaves the seat `stuck` the same way when its program is not proven ended in time.
- **After a daemon restart** the launcher registers its program again. An episode stores the start of its process beside
  the pid (`episodes.leader_start`), so the next daemon takes a program it finds outside the scope when it is that very
  process, and refuses any other. It also refuses one its launcher switched to while it had no connection to a daemon,
  since no episode has that pid. A program that left nothing in its seat's scope holds no slot until it is registered,
  so at a full fleet another spawn may take the slot first.

## Disposable resource generations

Wire 1 advertises `isolated-seats-v1`. Its three verbs are host-only before parsing. A separate launch verb
avoids sending options an older native spawn would silently ignore. A launch reserves a random resource
ID in `seat_resources` only after admission succeeds, before provisioning. A rejected name collision
neither writes a row nor intercepts a stop for the incumbent. The snapshot records original and current
names, configuration revision, pinned backend, scope and eventual episode. Held launches bind
`holderInstance` and `holderTerminalId` together: a new holder can reuse a terminal number without
inheriting an earlier holder's quarantine. Process callbacks use the current runtime; provider replies,
cleanup and reconciliation use the resource ID, so reuse of a name cannot redirect them.

Ephemeral creates a private tree with empty workspace, home, temporary and XDG directories. It runs as
the same user with host filesystem and network access, **not** sandboxed. The systemd wrapper alone gets
the manager bus variables; session containment uses a noncredential placement marker. OpenShell uses a
foreground create attachment on the PTY. Its control environment, profile and executable are distinct from
the logical guest argv. A Ready object with accepted configuration and matching ownership confirms readiness.
Neither isolated admission nor adoption mints or restores a token.

The holder carries a distinct isolated tag. Handover keeps running generations intact. Startup adopts matching
held episodes before reclaiming stranded reservations, partial creations or ended resources; it never
relaunches them. Mismatches are left held and quarantined. A normal exit waits for scope-stop confirmation;
a stuck scope is not proof. Local deletion verifies the canonical direct child, directory type and recorded
device/inode, then absence. Remote deletion checks pinned identity and ownership again, records deletion
intent and requires authenticated typed absence afterward. An error leaves a reason in the ledger, not a
success inferred from the wrapper's exit. Reconciliation skips live or in-flight generations and never
starts work or modifies an attempt lease.

## Attempt leases

The compiled, optional `attempt-leases-v1` verb extension is independent of fleet and task signals.
It watches the launch key across renames and compares live episode IDs, not PIDs or timestamps.
A host reservation opens a bounded in-memory evidence stream. The lazy owner-only
`attempt-leases.sqlite` sidecar stores current authority, not evidence; leases add no tables to `seatd.db`.
Each operation sweeps expiry under an immediate transaction before deciding, even on refusal.
The clock also schedules the earliest expiry. Only committed changes publish events.

| State | Event | Next state |
|---|---|---|
| new / available | reserve a fresh episode | leased at next fence |
| leased | same reservation or matching renewal | leased; only a fresh renewal updates expiry |
| leased | release, revoke, withdrawal, expiry, interruption, replacement or restart | quarantined |
| quarantined | matching release or revoke replay | unchanged |
| quarantined | trusted reset | available; retain environment and fence only |
| available | matching in-memory reset replay | unchanged |

Other transitions fail closed. A crash quarantines outstanding grants on first open without
reconstructing evidence. The store never evicts fences (1024 environments). Memory holds up to
8192 records, 2048 stream summaries and 65536 one-way admission marks per epoch; exhausted
admission capacity refuses new work. See [consumer obligations](agent-integration.md#attempt-leases).

## Fleet supervision

The compiled `fleet-v1` extension reads the [seat facts](#seat-facts), renames, existing activity readings and
content-free Desktop pipe counters. It does not run a separate sampler per viewer. A watch returns a
complete snapshot and bounded changes from this daemon lifetime; a cursor from another lifetime resets.
The [task ledger](cli-reference.md#fleet) is a separate, lazily opened SQLite file. Its task machine
decides claims and transitions, not process signals. A turn records its owner at entry, so a final usage
delta can follow a report without charging the worker's next assignment. The supervisor never starts or
interrupts a process or resubmits a brief. A seat can re-read its own active claim through the read-only
`fleetCurrent` verb (`fleet-current-v1`): only the seat's own token is accepted, the claim must belong to the
generation live now by the same ownership rule as the seat's `work` and `report`, and the reply is an allowlist of
eleven fields. The ledger saves a task-local revision in the attempt body in the same transaction as each
change. A prerequisite failing, being cancelled, retrying after failure or being verified also advances its
pending dependents' revisions. Only verification releases them. The read counts failed or cancelled latest
attempts, including archived ones, without exposing their identities. It adds no store and writes nothing.
The opt-in task-signals extension shares no state with it.

Dispatch checks ownership, state and budget synchronously with enqueue. The durable outbox row is the
receipt, keyed by the original episode and task attempt in a namespace separate from caller-supplied
keys. Looking up that row does not require a live worker or a second write to the task ledger.
Recovery is projected from original and live episode records; the task never changes owners on a
name match. A manual verification and structured check evidence can coexist. Only the latter counts
towards checked-result metrics. The CLI reads explicitly selected Git object stores for the repository
overview; the daemon does not open repositories or run verification programs.

## Workflow coordinator

`seatd-workflows` is a separate process, not a loader in the daemon. The client connects to
`workflows.sock` under the daemon root. Each request checks current credentials, not a role from
a prior connection. A host can load a plan or cancel a run; gates check the resolver role. A seat
can read its own run only while its seat and episode match a participant. Attach grants are not
workflow credentials.

The [verified plan](workflow-sdk.md), activated graph and accepted versions are separate from Fleet
execution claims. Each SQLite transaction changes the graph and publishes its new intents together.
Pipe ingress binds each contiguous sequence to its source, persists the frame and advances its
cursor with the transition. Replaying the same frame is a no-op; different bytes at that sequence
are a conflict. A lost worker is never replaced on the strength of a name alone.

An intent carries an invocation ID and fingerprint. Before dispatch the coordinator checks the
activation, attempt, deadline, inputs and gate versions. The daemon enforces the launch, seat,
episode, generation, child and work fences at delivery. Recovery looks up a managed request by
its durable key. Decisions and repeatable reads can run again with the same inputs. A keyed
activity uses the original invocation ID and fingerprint even when the attempt changes. An interrupted
activity without either guarantee opens a reconciliation case, never an automatic second execution.
A step whose work never began is retried whatever its kind: a session is given its input only after its Fleet
attempt is committed to the graph, so without that attempt it has none, and an activity's program that could not
be started did nothing. Result evidence remains available in the graph when the corresponding Fleet task is archived.

| Current state | Event and preconditions | Committed result |
| --- | --- | --- |
| Ready | Local choice, bounded transfer or terminal | Activate the chosen successor, exhaustion edge, or terminal state |
| Ready | External producer or decision | Freeze inputs and their versions; publish an intended effect |
| Intended | Current attempts and approvals | Fence before dispatch; a revoked attempt cannot be fenced |
| Fenced | Read-only observation: pinned registration and matching selected fact | Advance this node's cursor, accept the fact and activate successors without a Fleet claim |
| Fenced | Observation cancelled or timed out | Revoke the read or use its retry budget; never retire the observed session |
| Fenced | Registered worker with matching capabilities and assignment | Persist the input receipt; ingest from the original source |
| Actuated | Quiet journal, and the daemon says the session is over | Read the journal once more; without a reply there, fail the step as uncertain |
| Actuated | Prompt, answer or settlement | Keep the request open until its exact native call settles |
| Executing | Something keeps the coordinator from going on | Keep the reason with the effect as its `fault`, try again, and clear it once that works |
| Fenced | Deadline or failure before the step's work could have begun | Fail as certain, so the step uses its remaining attempts. A `decide` step asks anew and withdraws its last case |
| Fenced or actuated | Cancelled, or given up by its join | Uncertain if its work may have begun and is not repeatable, else settled or revoked |
| Executing | Verified result on the current attempt | Accept once, create successors and schedule cleanup |
| Executing | Recoverable failure with budget | New attempt; repeat a keyed operation only under the same invocation ID |
| Executing | Uncertain non-repeatable effect or exhausted budget | Frozen case, or the declared failure edge for a known failed member |
| Failed, resolver declared | Unrouted failure or uncertain worker | Freeze evidence, retire the predecessor, assign a bounded resolver |
| Resolving | Failed resolver or expired deadline | Rotate within budget, otherwise take the fork failure route or abort |
| Resolving | Validated substitute or permitted retry | Accept the substitute unless the step is retry-only, or fence a fresh bounded attempt |
| Waiting | Permitted answer and valid result | Commit the resolver, verdict and protected versions; expired cases require the host |
| Forked | All winners, or the first winner of an any join | Publish only the accepted members together; revoke losers |
| Forked | Failure, deadline, replacement or substitute | Route through failed, cancelled, replaced or resolved respectively |
| Running | Cancel or terminal | Revoke pending work, fence late replies, settle claims and retire the launch |

Each external reader has a run, node and source cursor. It verifies the private launch
registration before reading, retains a digest rather than the raw external frame for replay
conflicts, and commits selected events, cursor and graph together. Each managed attempt
continues to validate unfiltered evidence. The [workflow translator](workflow-sdk.md#observing-pipes)
projects facts separately, so a filter cannot turn an unrelated turn into a reply. A translator's own
program runs outside the coordinator; its state and derived facts are committed with the frame they follow
from, always as `inferred` evidence. A steer is authorized and recorded in the graph before it is sent, and only
the journal can say it joined the turn. After each commit the coordinator acknowledges the frames of the
sessions it launched, so their pipes may let go of them; it acknowledges no pipe it only observes.

The scheduler rotates over active runs, independently of successful writes. A checked producer and
its session verifier reserve both Fleet slots together. The verification slot moves to the exact
accepted report's successor in the same commit, independent of sibling completion order.
Inspection recovers committed launches and assignments even if their replies were lost. Cancellation
does not launch a worker to find out whether it started.

The coordinator sleeps until there may be something to do. A command and the end of anything it began wake it, and
otherwise the next deadline of an open step does. It never sleeps longer than a minute, because timers do not count
the time the host itself is asleep: a deadline that passed meanwhile is acted on within a minute of its waking. Only a
step that is under way, or a session still to be retired, is looked at every 100 ms, since its journal is a file and a
daemon that did not answer is asked again. What keeps a step from going on is kept with it, but when the database
itself takes no more, the coordinator ends the programs it runs and exits with that error.

A finished run is kept for 7 days, as the daemon keeps finished turn messages, counted from the end that the
`endings` table records. An hourly look then removes it, with its events, and its plan if no other run was on it. Runs that are due together go one at a time, so the
steps under way are not held up for long. It never removes

- a run that is running, or has a session left to retire;
- an uncertain one, with a step that may have done something and that no answer or later attempt has settled. That
  includes a member of a join that was given up after its work may have begun, also when the run went on to its end;
- one whose journal another run names;
- one with an isolated session, for which the daemon made a `seatd-<id>` folder. The run is the only record of where the
  folder is, and nothing records whether somebody took the work in it, so both stay. The coordinator does not look at
  the folder, which may be on a volume that is gone or that does not answer.

The row in `endings` outlives the run, so its ID is refused to another run. The daemon and other systems may still
know launch keys and invocation IDs made of it.

Keep the daemon root private. `workflows.sqlite` and managed journals may contain project code,
prompts, responses, resource data and answers. Archiving a task does not erase them.

## A seat's own Done

A seat ends its own run with `done` (capability `seat-done`), so a finished seat frees its capacity slot with no
owner cleanup. The `done` feature owns the decision; composition joins it to the seats, the outbox and the turn
inbox through the `DoneRuns` port.

- **Bound to a generation.** The caller's seat token names the seat and the run it was minted for; whoever holds it,
  the launcher that received it included, speaks for the seat. A token from an
  earlier run is refused at the handshake, since a new mint or a stop revokes it. `done` acts only when the token's
  run is still the seat's live run, so it never reaches a successor. Pipe and isolated seats are refused: a pipe
  seat's input passes through its caller, where the gate below cannot see it, and an isolated seat has no token.
- **Record, reply, stop.** The result is written to `seat_results`, keyed by episode, before anything stops. An
  existing record is kept, so a repeat answers the first receipt and never overwrites. Then the reply is written.
  Only then is the stop scheduled: on the caller's connection closing, or after a two-second grace on the clock
  port, whichever comes first. The stop is the existing `kill` path, issued only if the recorded episode is still
  the live run, checked and dispatched in one turn. Stopping revokes the token and closes the caller's
  connection, which is why it cannot come before the reply. The declaration stays.
- **Never on idleness.** Nothing but the seat's own `done` closes a run this way. `done` refuses while the run has
  outbox rows `queued`, `actuating` or `actuated` (typed but not yet confirmed), or turn-inbox turns not yet taken.
  A turn the seat has entered is its own work in hand and does not block, nor does an `actuated` row whose message
  carried the work id the Done names: `message_work` keeps each message's work id for that. An unpinned row typed
  before the run started went to an earlier run and does not count against this one.
- **Work ids.** `sendMessage` may carry a `workId`. It needs a live run; the message is pinned to that run, so it
  can reach no other, and the work is bound to the run in the same outbox transaction that queues it, in
  `seat_work`. The latest input accepted for a run, from any path, defines its current work: a message with a work
  id replaces it, and a message without one or a new turn-inbox message clears it (the turn queue reports each new
  message through the inbox seats port; a replayed id is not new). A turn a host enters at the terminal clears it
  too: a `submit`, or a `submitDraft` that names the draft to enter, clears the work as the request is taken, before
  any key is sent, and restores it if the outcome shows no key was sent and nothing else changed the run's work since
  (and no Done was recorded). A `submitDraft` without a draft is a look and
  clears nothing. Raw keystrokes, `answer` and attach input are terminal writes seatd does not read as turns; they
  move no work. The cleared work stays marked in `seat_work`, so
  a `done` that names it is refused `work-superseded` rather than `work-mismatch`. A retry of an accepted message by
  its idempotency key is answered before any gate, moves no work and is answered also while the seat is closing;
  a name-addressed caller key spans the seat's runs whether or not the first send or the retry carried a work id
  (managed and explicit `seat_N` keys stay scoped to their episode, in separate outbox namespaces). `message_keys`
  keeps every name-addressed key accepted for a run (tagged or untagged) and adds the seat's new name as an alias
  when a renamed run folds without erasing the original accepted address. While a run has a current work id, `done` must name it. The
  decision reads the current work, the pending gate and the record in one dispatch step, so a follow-up accepted
  first wins. Reusing a work id for several messages means the same work.
- **Closing gate.** Once a run has recorded its Done, `sendMessage`, a new turn-inbox message, `submit`, and
  `submitDraft` with a draft are refused `seat-closing` rather than queued or typed into a run that is stopping.
  A `submitDraft` look, raw keystrokes and attach input are not gated.
- **Observable.** Each Done is journaled as `seat_done` and each refusal as `seat_done_refused`; the latest refusal
  of a running seat is held in memory and shown by `result`. `result` reads one run without consuming anything:
  `running`, `done` (also while stopping), `exited` with the end seatd recorded, or `unknown` where no record
  answers. It never infers.

The exit event and `wait` are unchanged, so wire 1 stays as it was: a Done run's exit reads as the stop it is. Launch
replies add `episode` after the core's keys. A daemon that ends after the record and before the stop leaves the run
held by the terminal holder; the next daemon, as it takes the held runs over, stops each one that has a recorded
Done, through the same check that it is still the seat's live run. The recovery after a drain or a reboot cancels a
seat whose newest run recorded its Done, as it cancels a killed one: that run was stopping, and a restart from its
declaration would hold a slot it never frees. If the stop fails while the run is still live, the seat stays closing
until it says `done` again or its owner stops it. A run is read under the name the seat is called by, as the episode
store keeps it across a rename.

## Waiting for a seat slot

A spawn that comes before the daemon knows which scopes of the last one still run waits for that count, and asks
again five seconds after a listing that failed. Its caller going, a stop of the seat and the quiesce end the wait.
A spawn at the seat ceiling is refused `SEAT_CAPACITY_EXHAUSTED`. `waitCapacity` (capability `capacity-wait`, the CLI's
`seatd wait --capacity`) lets the refused program wait for a slot instead of retrying on a timer. The seats feature
owns it: `seat-capacity.service.ts` counts and releases, `seat-capacity-wait.service.ts` holds the callers.

- **The admission test itself.** A caller first asks the host what a refused spawn asks (`prepareCapacity`, the
  scan and the reconciliation `prepareAdmission` runs at the ceiling), then is judged by `isCapacityOpen` over the
  same count admission uses, on a daemon still taking spawns. An unknown survivor set is never open. There is no
  second predicate. The caller's deadline counts from its arrival, so a host slow to answer does not hold it longer:
  it is then told the count as last known, and the scan goes on for whoever asks next.
- **Checked and held in one turn.** The test and the registration of the held caller run with nothing awaited
  between them, so a slot that opens after the test is one the release then sees. Two callers can never both miss
  an opening between their registrations.
- **Released only by what frees a slot.** Every lifecycle transition ends in `afterStateChange`, which releases the
  held callers once the test passes. Those that free a slot leave a slot-holding state for one that holds none:
  `live`, `killing` or `exitedAwaitingScope` to `settled`, `spawning` or `stuck` to `removed`.
  `seats-capacity-wait.test.ts` derives that list from the machine's table, and `seats-capacity-release.test.ts`
  proves each one. A launch reaped without a transition, when its registry write failed, releases them as it goes. A
  survivor scan that answers releases them too, since it can make an unknown set known or find that a previous
  run's scope ended. When a change frees a slot but survivors or a stuck seat keep the test shut, the held callers
  ask the host at once, as a spawn refused then would, since the last scan may still list a scope that just ended;
  so they do when the survivor set is unknown. A survivor scope that ends, or a leader that ends unheard,
  announces itself to no one, so while any caller waits the service also asks every five seconds, and stops once no
  one waits. A caller's deadline answers by the same test, so `full` is never said of an open slot.
- **The host asked once, however many wait.** One question is out at a time. A change that asks while it is out
  has one more asked once it answers, and so does a question whose scan was already in flight when it began and has
  answered since, because that scan began before the question and may still list a scope that ended after: the
  answer it gets is never older than the change. A scan merely still out adds no question, so questions cannot
  repeat without the host being heard. A caller arriving within five seconds of the last answer reuses it rather
  than asking again, so a crowd of callers, or the CLI's next round, costs the host one question per period. An
  arriving caller whose question waited on such a scan asks once more before it is judged. A spawn's own admission
  still asks as it always did.
- **A hint, not a reservation.** One opening answers every caller held, and the next spawn decides. There is no
  queue and no fairness promise, and admission itself is unchanged.
- **Nothing kept for a caller that is gone.** A caller is held at most until its deadline (at most `MAX_WAIT_MS`, so
  the CLI asks in rounds). It is let go when its connection closes: its deadline timer and listener are removed, and
  the recheck stops with the last caller. A draining daemon releases no one; its callers see the connection end.
- **Ended at the quiesce.** `waitCapacity` is a core verb counted in flight, so a held caller would hold the quiesce
  to its deadline. The dispatcher's `refuseVerbs` calls the seats' `endCapacityWaits`, as it ends extensions'
  waiting calls: every caller, held or still asking the host, is answered the quiesce's own refusal
  (`BACKEND_DENIED`, `server is quiesced — not accepting new frames`) at once, and none is answered `available` after
  it. The CLI prints that as `QUIESCED`, exit 4.

## Waiting for memory

`waitMemory` (capability `memory-wait`) holds a caller until the host's available memory is below one level, or at or
above one. `seatd subscribe --memory-below` is made of it: it asks for the low level, then for the higher recovery
level, and so on, which makes each crossing one line and memory that hovers between the two levels none. It is a held
verb and not a new event on the seat stream because every frame there names a seat, and an existing client refuses one
that does not. The `host-memory` feature owns it, in `host-memory.service.ts`. It only reports: nothing in the daemon
reads the figure to stop, refuse or rank a program.

- **The kernel's figure or none.** `HostFacts.availableMemoryBytes` is `MemAvailable` from `/proc/meminfo`, which counts
  the cache the kernel would drop, as `MemFree` does not. A kernel without that line gives nothing, and neither does
  macOS, which reports page counts and memory pressure but no such estimate. A caller there is refused rather than told
  a figure worked out from others.
- **Read once a period, only while someone waits.** A caller is judged when it arrives, so one that starts while memory
  is low is answered at once. After that one timer reads the figure once a second and judges every held caller by the
  same reading. The timer is set with the first held caller and cleared with the last, so a daemon no one asks reads
  nothing. A read that fails, as one does when no file descriptor is to spare, is not thrown into the timer, where it
  would end the daemon: held callers wait for the next, and one whose deadline comes on a failed read is told why.
- **Nothing kept for a caller that is gone**, and **ended at the quiesce**, as for a seat slot: the deadline, the closed
  connection and `refuseVerbs`, through `endWaits`, each let the caller go.

## When a terminal falls behind

Live output has a separate bounded queue per terminal, drained in round-robin turns. The holder keeps an
independent replay. If a controller misses live bytes, its count of delivered bytes is no longer a valid replay
offset. The holder ignores that controller's checkpoints for the affected terminal, including from old daemons.
A new controller can checkpoint after a complete handover, but a truncated replay cannot certify itself complete.
With an older holder that cannot report gaps, the daemon relies on bounded raw replay instead of sending
potentially wrong checkpoints. Upgrade the holder when its PTYs can be stopped, not during live sessions.

When both ends advertise `output-gap-v1` on the private holder socket, the holder also sends `outputGap`
(kind 26, `{ id }`) before the remaining output or exit. The daemon marks that terminal's captures incomplete.
No placeholder bytes are inserted into PTY output. A healthy terminal's already bounded backlog goes before
its exit in the same round-robin queue, without a second, smaller tail limit. Flooding still affects only
that terminal's live queue.

A screen checkpoint must also preserve how the next bytes will be parsed. The native engine reports
unfinished UTF-8 or control input and cursor, wrap, scrolling and alternate-screen state. If the daemon
cannot represent that state it skips the drawing and relies on the holder's bounded replay instead.
The checkpoint retains bounded plain-text history, not an archive of terminal output. Raw attach paints
the current display directly, even if parser state prevents a checkpoint. Deploy the daemon with its matching
native library. The holder still treats the drawing as opaque bytes.

The reverse direction has a 4 MiB pending frame budget per holder connection. Input that does not fit is
refused, and a skipped checkpoint leaves the previous replay intact. Small control frames have 64 KiB of
additional headroom. Exhausting that reserve ends the connection; the daemon reconnects without replaying
keystrokes whose delivery is uncertain.

## Wait notifications

`seat-activity-wait` enables `subscribe {seat, activity: true}`. Only that seat's opted-in
subscribers hear a payload-free `activity` event when the assessed state changes, including
unknown ↔ working. The wait arms before its initial status read. Existing observers, replay,
exit and silence semantics stay unchanged.

`delivery-state-wait` enables `deliveryStatus {messageId, afterState, timeoutMs}` after an
ordinary keyed read. The outbox publishes the message ID and new state after the outermost
commit. A conditional read compares and subscribes in the same turn; it returns immediately
if the row moved, otherwise on the next committed change or deadline. Disconnect disarms
the watch. Managed receipts outside the outbox return `canWait: false`. Without the
capability the CLI keeps the original 500 ms delivery and 2.5 s live-state clocks.

`message-withdrawal-v1` enables `withdrawMessage {messageId}`: the message's sender or the host takes back an outbox row
nothing was sent of, queued or held before its paste, and it settles `failed`. Every lane reads a row again as its turn
begins, so a row withdrawn while the one ahead of it is being typed is never typed. A row at its seat is waited for: a
pipe seat's launcher may hand it back, and it is then taken back before it is offered again.

## Process events

`process-events-v1` enables `processEvents {root, watch?, after?, timeoutMs}`: every process started below `root`, and
how each ended, as the kernel tells the daemon (`packages/host/src/process-events.port.ts`: the process connector on
Linux, kqueue on macOS). The first request opens a watch and returns its name; each later one names it and the last
event seen, and waits for more. One listener serves every watch, and it is open only while there is one. A launcher
records them in its [pipe stream](pipe-stream-v2.md). A host that cannot tell refuses the verb's work with a reason,
and the launcher samples instead.

## Wire protocol 1 at a glance

The client socket carries UTF-8 JSON, prefixed with a 4-byte big-endian body length. Frame
bodies are limited to 256 KiB. The first frame presents a token. The daemon's hello reports
protocol version `1`, available capabilities and supported write encodings. Check capabilities
before using optional verbs or options.

A request names a verb and its arguments. Replies arrive in request order; observer events
can appear between them. When the connection's verb queue is full, later requests receive
an ordered refusal and can be retried after outstanding replies; sustained overload is still
bounded. Socket permissions control access to the endpoint, and a minted
attach token is limited to its own seat. The holder has a separate protocol, not a public
client endpoint. See [Wire protocol 1](agent-integration.md#3-wire-protocol-1) for the
handshake, framing, examples and typed client.

A push subscription may narrow or widen what it receives, each behind its own capability, so a
daemon that does not offer one answers a request naming it with a refusal rather than a stream
that quietly differs. `subscribe-events-filter` narrows: the event kinds wanted and the principal
whose seats are wanted. `subscribe-events-assessed` adds: `activity` events carry
`assessedActivity`, the state the daemon assessed, `unknown` included, and one more comes when
that changes while `activity` keeps its word. `activity` itself keeps protocol 1's words, which
report an assessment of `unknown` as `working`, so neither an older peer nor a subscriber that
asked for nothing sees any difference; the daemon builds no event for an assessed change when no
subscriber asked for it. A seat not assessed since it started is `unknown`, and a new generation
forgets what the seat was assessed.

A Desktop child-seat Stop uses the roster episode ID, never a reusable seat name. For a scoped
seat, `killEpisode` requires a host-managed scope; it refuses PID-scanned session scopes. For a
scopeless held terminal, the holder must acknowledge the request for that terminal on the same
connection. With an older holder, a lost reply, or none within three seconds, the daemon sends SIGKILL to
the process itself, by its recorded pid and start, and the Stop is delivered if the system takes it.
Where the host cannot name that process, delivery is unconfirmed: the daemon does not queue a signal for
reconnect, though a holder that was only stalled may still act on the request it was sent. A later Stop
is a new request. Both Bun launchers request SIGKILL
through the selected subprocess handle and wait up to two seconds for a SIGKILL exit. That
observation identifies the process and signal, not which sender caused the exit. Losing the
roster row alone does not establish how the process ended.

`killEpisode` answers `{killed}`. A `true` means the Stop was delivered and nothing more: for a
scope it is the scope's acknowledgement, or the confirmed stop of a program that
[moved out of it](#a-program-that-changes-scope), and it says nothing of how the leader ended. When the
daemon also saw that episode's own process end before it answered (within a second of the
delivery), it adds `observedExit: {exitCode?, signal?}`, with the signal as the roster's
`list` row gives it. That is what was seen, not why: another signal or the process itself may
have ended it first, so a reader reports the exit and does not credit it to its Stop. It exists
because a seat reaped at once leaves no roster row to carry the exit. A peer built before the
field ignores it, and a daemon built before it never sends it. A reader treats a missing or
unreadable `observedExit` as no evidence, never as a failed Stop.

A kill never waits without limit on a holder that is connected and says nothing. Where the scope's stop
leaves the leader running, or the seat has no scope, and the holder confirms no kill, the daemon sends
SIGKILL to the leader by its recorded life, its pid and its start. An exit the holder does not report
within two seconds is settled by that life alone: ended, the seat ends with no exit code or signal
claimed; not proven ended, the stop has failed, even one the scope answered, so it is tried again, and
leaves the seat `stuck` once its attempts run out.

A launch waits ten seconds for such a holder and then fails, which releases the seat's name and slot and
answers a Stop that was waiting for the launch. If the holder answers later, the daemon ends the terminal
it started, and then stops the scope prepared for the launch once more, for anything that program started.

## Bun and the native screen engine

The TypeScript runtime is Bun. seatd uses Bun's terminal API for PTYs, `Bun.listen` and
`Bun.connect` for sockets, and `bun:sqlite` for persistence. There is no Node binary or
React runtime. Apps and packages use no external npm dependencies at runtime except in the
browser frontend, which bundles xterm and its fit addon as static assets. Run JavaScript development tools
through `bun --bun x --no-install <tool>` or `bun run <script>`.

`packages/screen-engine/native/` builds a Rust `cdylib` around rio-vt. Bun calls its flat
C ABI through `bun:ffi`: an opaque screen handle, integers and caller-owned byte buffers,
not Rust structs by value or callbacks. The daemon uses it to maintain the screen model;
the CLI's native workspace viewer also uses it to render panes. The holder does not load it.

`bun run build-native` runs a release Cargo build and produces
`packages/screen-engine/native/target/release/libseatd_screen.so` on Linux or
`libseatd_screen.dylib` on macOS. Source runs look there. `bun run build` also builds the
library when needed and stages it next to the compiled executables. Keep the library next
to the installed executable that loads it; for the daemon, `SEATD_SCREEN_ENGINE_LIBRARY`
can explicitly name another path.

## Developing and testing

From the repository root, install the pinned dependencies, build the native library and
run the daemon from source:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build-native
bun apps/feature-daemon/src/main.ts
```

Set `SEATD_ROOT` to a separate absolute directory if you already have a running instance.
An unmanaged source daemon normally starts a detached holder if none answers; that holder
outlives the daemon. See [Getting started](getting-started.md) for platform prerequisites
and the compiled install.

Tests assert observable behavior, not which internal functions were called. `.memory.ts`
files are real implementations of their ports, also usable for non-durable state in
production. Don't mock seatd code: use fakes only at edges such as the PTY, systemd, clock
and socket. Unit tests do not use real I/O; use integration or end-to-end tests for that.
Contract suites exercise the same port against its implementations. The parity corpus runs
frozen terminal cases through the real screen engine.

| Tool | Responsibility |
| --- | --- |
| Biome | Formatting and linting. |
| knip | Unused files, exports and dependencies. |
| dependency-cruiser | Import rules and layer boundaries. |
| ast-grep | Structural rules, including file suffixes and naming conventions. |
| TypeScript | Type checking. |

Install the pre-commit hook with `ln -sf ../../scripts/pre-commit.sh .git/hooks/pre-commit`.
It runs Biome and ast-grep on staged files. Check a finished change once with
`bun run check:changed`, which covers only the files that changed. CI runs `bun run check`'s
steps: the tools, native build, test suite and parity corpus. Running the full Linux suite requires a systemd user manager.

### Program item admission

The program writer saves the verified manifest and all item identities in one transaction.
The queue assigns capacity before the existing endpoint controller starts a child. Recovery
reuses that identity and the endpoint journal. Per-source evidence cursors are separate from
projection checkpoints. A blocked source cannot hide an eligible predecessor on another source.

| State | Event | Next state |
| --- | --- | --- |
| Queued | Both local and provider capacity available | Active |
| Queued | Withdraw | Cancelled without a launch |
| Active | Withdraw | Withdrawing, still charged |
| Active or withdrawing | Verified retirement | Settled or cancelled |
| Active | Conflicting proof | Withdrawing, with the dispute recorded before cleanup |
| Withdrawing | Retirement fails | Remain charged until recovery |
| Active or withdrawing | Uncertain result after retirement | Quarantined, still charged |
| Quarantined | Host abandons the exact retired run | Release capacity without a verdict |
| Settled or cancelled | Delayed completion | Unchanged |

### Extension ports

Each attachment belongs to a waiting program and a named port. The writer records proposal debits
even on refusal. An accepted digest reserves the entire descendant envelope. Only the coordinator
can deliver a settled child reference to the corresponding evidence port. The parent runs its own
checker before accepting a result. Ledger replay consumes the recorded reference without launching.

| State | Accepted operation | Result |
| --- | --- | --- |
| Waiting | Attach a verified plan | Immutable registration; no process |
| Attached | Host trigger | One child intent and continuation |
| Attached | Prepare | Freeze the old owner before any launch |
| Prepared | Successor ready | Retain the incumbent without start permission |
| Ready | Host barrier | Advance epoch; neither owner may start |
| Fenced | Successor activates | Only the successor may trigger |
| Running | Verified child settlement | Commit the return with the parent observation |
| Open | Cancel or expire | Fence descendants and retire owned endpoints |

### Policy decisions and optional readers

The reducer publishes the bounded menu after committing its state patch. A control selection
must match the live run, rule, role, checkpoint and revision. Acceptance and its resulting
request commit together. Cancellation, expiry or budget exhaustion closes the choice.
A shadow answer has its own record and never changes the operational cut.

Observers pull from the reaction journal and a separate host annotation stream. Annotation
ordinals and reaction revisions define a total order per run. Advancing a reader records its
delivery frontier only; acknowledgement is separate. Neither path invokes a reducer.

### Confined application admission

The managed receiver starts a separate VM with private pipes and no ambient guest imports.
After the runner verifies the pinned bytes and links the narrow memory ABI, it acknowledges
the provider version. The broker binds delivery to the admitted operation and launch.
An immediate transaction records the claim; a second checks that the same grant, attempt,
binding and sent request are still current and commits the artifact with its receipt.
Revocation prevents new claims and completion of outstanding writes. A committed receipt
can be read by its original operation even when the launcher's last reply was lost.

### Evidence projections and source assembly

A subscriber reads bounded pages from committed applications and host attestations. Its
source frontier, membership and change log commit together. A channel maps only its named
field and action. A decision joins on run, operation, input version and subject. The
ledger stores awards separately from labels and exclusions. Contradictions withdraw
the dependent membership once. A reader's lag or revocation never triggers a new action.

An authoring module exists only in the builder's exact import map. The compiler lowers
fragment instances to the existing bank, with scoped identities. Plan checking, simulation
and replay use the same verifier and do not load optional libraries.
