# seatd architecture

Seatd is a three-layer program platform — a program for any program — separating **process supervision**, **reactive decision coordination**, and **domain semantics** so each layer stays small, verifiable, and openly extensible:

1. **Layer 0 — Process, terminal, stream & sandbox supervision (`apps/daemon`, `apps/holder`, `apps/pipe`, `apps/web`, `@seatd/host`, `@seatd/screen-engine`, `@seatd/pipe-adapter`):** Supervises PTY seats across daemon restarts, records lossless Pipe Stream v2 journals, enforces Linux `systemd` scopes/slices, and runs untrusted work inside `bwrap` / Seatbelt OS sandboxes (`isolate` + single-turn `SEATD_BROKER_FD` grants).
2. **Layer 1 — Universal reactive program kernel (`@seatd/program`, `apps/programs`, `@seatd/client`):** Lowers declarative TypeScript programs into pure `ProgramPlan` JSON data and drives commands, persistent services, conversational agents, human policy choices, batches, and child Seatd programs through a domain-agnostic SQLite journal (`workflows.sqlite`). A run can wait without a process, and a shared service process can serve many runs; keeping process identity separate from run identity is what makes deterministic recovery and zero-dispatch replay possible.
3. **Layer 2 — Open domain libraries (`@seatd/gym`, `@seatd/signals`, and domain extensions):** Compiles multi-role environments, sealed `examiner` evaluations, `native` / `interactive` / `evaluate` lessons, and repeatable `trials` directly into Layer-1 plans and batches, and projects read-only `tap` deltas into a separate `SqliteSignalStore` (`signals.sqlite`) for causal model credit, exports, and idempotent optimizer consumption. Because Layer 1 hardcodes zero domain nouns and Layer 2 has no private daemon runtime, new modalities (such as continuous latent/audio distillation alongside discrete `NativeSpan` token rollouts) and multi-stage pipelines compose and extend cleanly without outer glue scripts.

See [Developing on and extending Seatd](development.md) for extension recipes, module maps, and contributor playbooks.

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

Use [the SDK](program-sdk.md) for plan versions, [design recipes](../wiki/Patterns.md) for child programs and [deployment](deployment.md#program-runtime) for program storage and recovery. The next diagram focuses on process supervision.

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
  replay so a new daemon can take over. It starts a seat's program through `seatd-pipe --exec`, which becomes the
  program in the same process, so the holder's child is the program itself. It does not emulate a terminal or implement client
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
  For Desktop, the launcher binds the [adapter and translator](pipe-drivers.md) to each new child,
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

### Desktop pipe bridge

For Claude Desktop sessions, `seatd-pipe` merges parent and background-task snapshots on line boundaries, preserves conversation and accepted model/effort/permission state across driver replacements, and runs AGY on a terminal it holds, as a cable between the two: AGY keeps the conversation, the queue and the settings. See [Desktop pipe bridge](desktop-pipe-bridge.md) and [Pipe drivers](pipe-drivers.md#desktop-operation-binding).

## Workspace layout

See the [Glossary](glossary.md) for a one-sentence definition of each Seatd noun.

| Path | Role |
| --- | --- |
| `apps/cli/` | Builds `seat` (launch), `seatd` (control), `seatd-attach` and `seatd-send`. |
| `apps/daemon/` | Builds `seatd-daemon`: the Unix socket endpoint, verb dispatch and seat supervision features. |
| `apps/holder/` | Builds `seatd-holder`: independent PTY ownership, child lifetimes and bounded byte replay. |
| `apps/pipe/` | Builds `seatd-pipe`: the pipe-seat launcher, stream journal, action socket (`actions`), protocol `drivers`, `translators` and `metering`. |
| `apps/programs/` | Builds the reactive program coordinator (`seatd-workflows`): run journal, batch runner, capability clusters, keyed scopes and tap projections. |
| `apps/web/` | Builds `seatd-web`: browser gateway and static xterm frontend. |
| `packages/client/` | Bun/TypeScript client for wire protocol 1 (`seatd-client`), reactive programs (`program-client`) and working-folder summaries (`working-folder`). |
| `packages/gym/` | Multi-role environments, exercises, lessons (`native`, `interactive`, `evaluate`) and trial settlement lowering to `@seatd/program`. |
| `packages/holder-protocol/` | Frames and messages for the private daemon-to-holder socket. |
| `packages/host/` | Host contracts and Linux/macOS adapters for process facts, containment membership, socket leases, service readiness, watchdogs and `files/private-file.ts`. |
| `packages/pipe-adapter/` | Authoring types, runner and single-file bundler for custom TypeScript pipe drivers. |
| `packages/pipe-plan/` | Pure model-switch routing plan shared by the daemon and `seatd-pipe`. |
| `packages/program/` | Declarative reactive control language (`program`, `on`, `reduce`, `cap`, `cluster`, `scope`, `monitor`), AST-lowering compiler and `ProgramPlan` verifier. |
| `packages/protocol/` | Client wire framing, verbs, pipe stream records, error codes, capabilities and root resolution. |
| `packages/screen-engine/` | TypeScript bindings and the Rust `rio-vt` library for parsing and rendering terminal screens. |
| `packages/signals/` | External SQLite tap subscriber, checkpoint-authenticated causal model credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), export gates and consumption ledger. |
| `packaging/` | systemd units and launchd plists copied by `bun run build` on the relevant platform. |
| `scripts/` | Build, `check:changed`, architectural checks, parity runner and the pre-commit hook. |
| `ast-grep/` | Structural lint rules. |
| `fixtures/` | Recorded screens and test data, including frozen tmux parity fixtures. |

## Ports and adapters

The feature daemon is a modular monolith with hexagonal boundaries. Start in
`apps/daemon/src/`:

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

In the daemon, machines take a state and an event and return the next state plus explicit effects; message
delivery has none and returns the state alone. They do not read the clock, open files or signal processes;
services execute effects through ports and turn their results into events. Transition tables make the ordinary and failure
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
Only the launching seat's facts are tentative: another seat that changes meanwhile is heard whether the
launch succeeds or not.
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
names, configuration revision, pinned backend, scope, output log and eventual episode. Held launches bind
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

## Program runtime

The daemon opens the program host under its root. Clients use the same authenticated control socket as terminal seats. The host checks the current principal on each request. A policy role can select only an offered option; an observer sees only granted fields. A terminal attach token grants neither permission.

The [compiler](program-sdk.md) converts trusted declarations into a plan and checks it against an objective.
For a trusted local program the compiler can derive the objective. For an independent admission the caller supplies it.
The daemon verifies the plan before reserving resources. A program's rules never execute arbitrary TypeScript in the daemon.

A run pins a subject, plan and identity. Each input advances the journal from its last committed cut.
A reducer computes a patch before a controller chooses its intent. An application result names the original
operation: delivery alone is not a result. A repeated delivery cannot authorize another effect.

| Boundary | Durable decision | After interruption |
| --- | --- | --- |
| Admission | Plan, subject, identity and limits | Find the original run before submitting new work |
| Dispatch | Exact request, owner, operation and binding | Reconcile with that owner; never retry a write based on silence |
| Evidence | Application identity, outcome and declared fields | Replay decisions from recorded inputs, without calling executables |
| Choice | Menu, eligible role, checkpoint and revision | A late selection cannot replace a committed answer |
| Replacement | Keyed generation and superseded work | Fence late results from the previous generation |
| Closure | Disposition and outstanding cleanup | Drain dependent seats before providers; release only this client's service ticket |

A private endpoint owns its launch. A service client borrows scoped capacity and must supply evidence of the
revision actually served. Neither a capacity reservation nor a successful launch proves application success.
An attended program can wait for a person; a service can wait for another input. Idle waiting and an in-flight
operation's deadline are distinct.

The daemon's inspection view follows causes: the waiting rule, required fact or version, owner, repeatability
and missing evidence. A subscriber's projection is separate from full inspection. Acknowledge only an applied
page; a retained history gap is not an empty page. See [observers](../wiki/Observers.md) and
[recovery](../wiki/Operations.md).

Every program a workflow starts for itself goes through the pipe, with a daemon or without one: a stream command, a
policy's `jsonl` runner, a confined step, a proposal's compile and a training review. `seatd-pipe --no-seat` starts it and
records it under the program root's `workflows.pipes`, or in the launcher's own folder for a training review, which has no
root. `pipedLaunch` in `@seatd/host` is the one place its command is built. What seatd starts of itself is not a program
of a workflow and has no pipe: the WebAssembly worker and the probe that a sandbox works. A coordinator built as a
separate program needs `seatd-pipe` beside it. Confinement is unchanged: the launcher runs outside the sandbox and starts `bwrap` or `sandbox-exec` inside the
pipe. Two capabilities are physical and hold nothing. The launcher holds the broker's descriptor 3 from its own start
until the sandbox runs, then closes it. It looks whether its starter is still its parent until the program has ended.

Keep the daemon root private. `workflows.sqlite`, `workflows.pipes` and managed journals may contain project code,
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
records them in its [pipe stream](pipe-stream.md). A host that cannot tell answers
`coverage: "none"`: the launcher samples instead, and a program's `process-events` stream reports a gap.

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
bun apps/daemon/src/main.ts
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

The authenticated host uses `observe` to revise an admitted evidence port. A change must name the same
subject, producer and generation. Ordered sources advance by one across all their ports. A higher input
version supersedes the prior proof; a changed negative reading withdraws it, and a changed positive
reading at the same version corrects it. Unordered sources need a higher version. Exact redelivery is
idempotent. Reusing a position with different bytes, skipping a position, going backwards or substituting
a child result is not a correction.

| Proof state | Capture | Result |
| --- | --- | --- |
| Running, grading or awaiting cleanup | Changed evidence | Invalidate in the terminal writer's transaction; never release a pending success |
| Terminal | Changed evidence | Open a separate evidence revision against the sealed journal position |
| Either | Retry of an accepted position | Keep the existing revision and do not repeat an effect |

After a change, `observe` and `cursors` include the latest `proofRevision`. Its ordinal orders corrections
within the run, its base identifies the original journal position, and it records the prior fact and the
replacement. An open revision is evidence for a new decision, not permission to re-execute the old
workload. The terminal cut and its replay stay immutable. No deadline, action budget, operation identity
or publication authority is renewed. A fresh execution requires a separate admission.

A batch is stored in full. Service capacity limits the number of active slots, not the batch size.
When a place opens, the service gives it to the next waiting batch in round-robin order.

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

The reaction journal stores each input with a checkpoint of the live working set.
For compact entries, a keyed scope retains its current epoch and most recent
replacement. Earlier keys and archived replies remain addressable through the
indexed input journal. The callback table retains every token and settlement;
checkpoints keep pending callbacks and the latest witness per port and status.
Replay derives key membership from the input prefix, never from a stored claim.
Inspection reports edges for the latest 128 revisions and marks a truncated
window with `edgesFromRevision`. The console pages older events; full history
and offline replay still read every entry.

Stop old writers and make a consistent SQLite backup before upgrading.
The first compact write advances `workflows.sqlite` to user version 2 in the
same transaction as the checkpoint, input and side tables. Existing entries
stay unchanged. Version 1 readers (including v0.4.0) refuse to open version 2.
To roll back after that write, restore the matching pre-upgrade backup with
writers stopped; later activity is not in that backup. Never lower the version
manually or mix writers across versions.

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

### Delivery scheduling

At daemon readiness the outbox subscribes before scanning for recovered work. A new message or
withdrawal schedules its recipient for the next event turn, outside even a surrounding work-ID
transaction. Hints coalesce and carry no text. Each look reads committed rows; a busy seat/route
lane owns its intent until it releases and repeats its pass if woken. Other lanes need not wait.
A draft, modal or absent launcher parks the head; screen revisions, seat changes and fresh pipe
requests wake it. A durable hold is safe to resume; an interrupted submission without proof is
not safe to repeat. No acknowledgement from a terminal can be inferred merely from a wake.

Turn inboxes start work on admission, serialize actions with entry and recheck waiting heads
on input changes. A wake during a pass buys another pass. Checking for another wake and releasing
the owner happen together. Seat changes, renames and profile reloads reconcile sockets. Newly opened
queues start their restored work. There is no recurring full outbox scan or fleet queue tick.
An idle inbox retains only an hourly prune. Unresolved recovery and failed socket operations
arrange a retry. Active messages own their input subscriptions and deadlines: pacing windows,
a first independent post-Enter observation, confirmation bounds and the launcher grace period.
Only open transcript evidence, transient holder failures and external peer discovery without
a notification use one-second observations. The interval preserves the former evidence latency
bound without charging empty seats. Cancellation retains its shorter observation window.
