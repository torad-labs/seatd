# Pipes and workflows

Status: design and build plan. Nothing here is built yet.

seatd runs programs. This design makes it the place where those programs are understood and coordinated, in three
layers that build on each other:

1. **Pipes that understand any program.** An *adapter* turns a program's output into typed events and typed actions
   into its input. A *translator* turns those events into what a particular consumer expects (Claude Desktop, the
   workflow coordinator, a dashboard) and maps that consumer's actions back. The two layers mix and match: one
   running program, one adapter, as many translators as there are consumers.
2. **A coordinator.** `seatd-workflows`, a program shipped with seatd and run beside the daemon, drives sessions on
   behalf of workflows. It reacts to what its sessions' adapters report and acts through the daemon's own verbs.
3. **Workflows as project code.** A project keeps its loops as TypeScript in its own repository, the way it keeps a
   CI file. The coordinator runs them, and a verifier checks them before they run, as a compiler would.

The last part of this document is the order in which it gets built.

# Part 1: Pipes

## Any program

A pipe seat runs any program with its caller's stdio: an agent, a test runner, a build, a dev server, a training
job, a REPL. What the program prints and what it accepts are its own. Today each consumer of [Pipe
Events](pipe-events.md) translates raw bytes at its own edge, and the Codex and agy translators in `apps/pipe`
translate by hand, from each program straight into what Claude Desktop expects. That fuses two jobs into one, which
is why those translators are large, and why whatever agy does that Desktop has no slot for is gone before anyone
else could see it.

## Two layers and a middle

A compiler has the same problem: N languages and M machines need N×M compilers, unless each language compiles to
one intermediate form and each machine is built from it. Then it is N+M. Pipes get the same shape:

- An **adapter** is the program's side. One per program: it knows agy's ACP, Codex's protocol, Claude Code's stream
  JSON, a training job's log lines.
- A **translator** is the consumer's side. One per consumer: it knows what Claude Desktop's stream JSON needs, what
  a workflow wants to hear about, what a dashboard shows.
- The **middle** is the adapter's catalog of events and actions, and the shared shapes those events can take.

```
program ⇄ adapter ⇄ events and actions ⇄ translator ⇄ Claude Desktop
                                       ⇄ translator ⇄ workflow coordinator
                                       ⇄ translator ⇄ dashboard, Telegram, ...
```

A filter is a translator that passes a subset through unchanged, so there is no third kind.

## The catalog

**An adapter declares its own events.** seatd requires none. Each adapter publishes a catalog: every event it can
emit, by name, with a JSON Schema for its fields. Whatever a program does that someone may want to see, its adapter
can name: for agy, its turns, tool calls and results, background tasks starting, changing and ending, subagent runs
and their output, workflow runs, plans, model and mode changes, compaction; for a training job, steps, losses and
checkpoints; for a dev server, requests and reloads. Every event carries the child, a sequence number and a time;
the rest is the adapter's.

**Actions are declared the same way.** The catalog lists every action the adapter accepts, with its schema: a turn,
an interrupt, an answer to a prompt, a command to a background task, raw bytes, end of input. An action outside the
catalog is refused before it reaches the program.

**Every action is answered.** Each action carries an id, and the adapter answers it with an acknowledgement:
`accepted`, `applied` or `refused`, with a reason. Acknowledgements travel back through every translator with the
ids each layer used, and an adapter acknowledges ordered actions in order. Some consumers depend on this: Desktop's
clear waits until everything ahead of it has finished, and a workflow must know whether a brief arrived.

The launcher adds `started` and `exited` for every child, as Pipe Events does now, so even a program nothing
understands is seen to start and end.

A client reads the catalog before anything else: `seatd-pipe adapter describe ADAPTER` prints it, and a running
pipe sends it as the first frame of its event stream.

## Shapes

A translator for Desktop cannot know agy's event names without being written for agy, which brings back N×M. So
catalogs stay open, and an event may declare that it **conforms to a shape**: a named, versioned JSON Schema that
any translator can rely on. Conformance is structural: the event's fields include the shape's, and the conformance
kit checks every emitted event against every shape it claims.

seatd ships the core shapes, versioned with seatd:

| Shape | What it means |
| --- | --- |
| `seatd/turn@1` | A unit of work started or ended; the end carries its status (`completed`, `failed`, `interrupted`) and its reply. |
| `seatd/text@1` | Output meant for a reader, in pieces, within a turn. |
| `seatd/tool-call@1` | A tool called within a turn: name, input, status, output. |
| `seatd/task@1` | Something running beside the turns: a background task, a subagent run, a workflow run. It has a kind, a parent, a title and a state, and it starts, changes and ends. |
| `seatd/prompt@1` | The program waits for an answer: a permission or a question, with the id the answer must quote. |
| `seatd/usage@1` | Tokens, cost or time spent. |
| `seatd/progress@1` | A measurement: a step, a loss, a test count. |
| `seatd/failure@1` | Something went wrong and the program goes on. |

Anyone can publish more shapes under their own name (`torad/experiment@1`), as a schema a translator can import;
a new shape needs no seatd release. An event can conform to several shapes, and to none.

Shapes are what let seatd's own features work on any program without knowing it: fleet metering reads
`seatd/turn` and `seatd/usage`; the coordinator waits on `seatd/turn` and never lets a run sit on a
`seatd/prompt`; the Desktop translator shows every `seatd/task`, so agy's subagents and workflow runs appear in
Desktop's task panel without a line written for agy. A program whose adapter has no `seatd/turn` simply has no
turns, and a feature that needs turns says so when it is pointed at it.

## Adapters

**Built in**, shipped with `seatd-pipe`:

- `claude-stream`: Claude Code's stream JSON, with every message kind in its catalog.
- `acp`: agy over ACP, read directly, with its background tasks, subagent runs and workflow runs.
- `codex`: Codex's protocol, read directly.
- `lines`: any program; each line is an event, and the launcher's `exited` ends it. This is the default when a
  profile names no adapter, so every program can be piped and observed.
- `jsonl`: one JSON object per line, each an event named by a field the profile chooses.

**Declarative**, as profile data, reloaded on `SIGHUP` like every profile field, so a new program needs
configuration, not a release: framing (lines, JSON lines, length-prefixed records); the catalog, each event with
its schema and shapes, and the rules that produce it (a regular expression or JSON field matches, fields taken from
the match); and a template for each action (the profile's `pipeTurn` template is already one). A test runner's
adapter can declare `tests` with `passed` and `failed` from `^(\d+) pass` and `^(\d+) fail`, conforming to
`seatd/progress`, and its exit as a `seatd/turn` end. A training job's can declare `step` from `step (\d+) loss
([\d.]+)` and `checkpoint` from the line that saves one.

**An executable.** A profile can name any program as the adapter. `seatd-pipe` runs it beside the program and speaks
the contract with it over stdio, one JSON object per line: its first line is its catalog; then the program's output
chunks and clients' actions go in, and events, acknowledgements and bytes for the program come out. It can be
written in any language; `@seatd/pipe-adapter` gives TypeScript the types and a runner. It is a program seatd runs,
as it runs any other, so the daemon still loads no code.

A profile names its adapter with `pipeAdapter`: a built-in name, a declarative object, or `{ "exec": [argv] }`.
`seatd-pipe --adapter` overrides it for one launch.

## Translators

A translator reads a pipe's catalog and events and writes a consumer's protocol; it takes the consumer's actions and
writes the adapter's. Translators keep state (Desktop's needs turn ownership, task snapshots and the clear's
handshake), so they are stream processors, not field mappings. A translator declares what it reads, by shape or by
event name; attached to a pipe whose catalog lacks what it requires, it is refused with the missing names, and what
it can use without is listed as unavailable.

**Built in:** `desktop` (Claude Desktop's stream JSON, from the core shapes), `filter` (a subset, unchanged) and
`passthrough` (raw bytes; used when the adapter's own format already is the consumer's, as with Claude Code and
Desktop, so nothing is parsed twice). **Declarative and executable** translators work as adapters do. **Stacked:** a
translator can sit on another; an `agy-desktop` add-on can map agy's plan events onto Desktop's informational frames
on top of `desktop`.

Where a translator runs follows its consumer. The one serving the pipe's own stdout (Desktop reads it) runs inside
`seatd-pipe`: `seatd-pipe --adapter acp --translate desktop`. A subscriber's runs with the subscriber, on the events
it reads: `seatd-pipe --subscribe DIR --translate filter:turn,task`, or `@seatd/pipe-translate` in a client's own
process. Any number of subscribers read one pipe, each through its own translators.

## Where events go

- **Pipe Events v2** adds a `catalog` frame, an `event` frame and an `ack` frame beside the raw `data` frames, so a
  reader chooses bytes, events or both. v1 readers ignore the new kinds.
- **A durable log.** `seatd-pipe --events-log FILE` appends every frame to a file. Pipe Events keeps a bounded
  history for live readers; a client that must not miss anything across its own restart reads the log by offset.
- **The daemon** gets turn boundaries and usage through `pipeReport` from events conforming to `seatd/turn` and
  `seatd/usage`, so fleet metering works for any program with turns.
- **Actions** reach the adapter from the daemon's existing paths to a pipe seat (`sendMessage`, `fleet dispatch`,
  the inbox) and from the launcher's caller through its translator.

## Testing pipes

Adapters and translators are maps over streams, so they are tested on recordings, never on live programs.
`seatd-pipe adapter test ADAPTER RECORDING` and `seatd-pipe translator test TRANSLATOR EVENTS` replay a recorded
session and compare the output with what is expected. Every built-in ships its recordings as its tests, and a
project's adapter ships its own. A conformance kit checks what every adapter and translator must do whatever the
program: every event is in the catalog and matches its schema and every shape it claims; sequence order holds;
`exited` comes last; no turn ends that did not start; every action is acknowledged, in order where ordered; an
action outside the catalog is refused.

# Part 2: The coordinator

## Where it runs

The coordinator is `seatd-workflows`, a separate program that ships with seatd and runs beside the daemon, as
`seatd-web` does: its own systemd unit and launchd plist, connected to `seatd.sock` with the host token. It is a
client of wire protocol 1, not part of `seatd-daemon`, which stays a session server that other programs drive. Its
CLI (`seatd workflow ...`) reaches it on `workflows.sock` under the seatd root, with the same permissions as
`seatd.sock`. It keeps its own state in `workflows.sqlite`. It reads the host token from `<root>/host.token` again on
every reconnect, since the daemon mints a new one each time it starts, and `seatd upgrade` restarts it with the
daemon.

Responsibilities split this way:

- **The workflow's code** owns policy: order, conditions, what each step is handed, gates, verification, retries,
  escalation and the decider.
- **The coordinator** runs that code and owns each run's state: activations, attempts, results, sessions,
  deadlines, cases and the decision log.
- **Fleet** owns execution: each activation's claim, dispatch receipt, budget and verification record. Fleet
  dependencies are not used; readiness is the coordinator's.
- **The daemon** carries out every effect with its own fences: `fleet dispatch` checks the assignment, the running
  episode and the budget before it enqueues; `sendMessage` with a work id reaches only that run; `start` launches a
  declared seat; `wait --capacity` waits for a slot without polling.

## Sessions are pipe seats

A workflow's sessions run in the background and are driven by code, so they are pipe seats, each with its adapter.
The coordinator launches each one's `seatd-pipe` in its own scope, with stdin a named pipe held open on both ends
and every frame written to a durable log under the run's folder. It does not hold the pipes itself, so a
coordinator restart or upgrade ends no session. It reads each log by offset through the workflow's translator and
records the offset it has handled, so after a restart it resumes at the next event, missing nothing and reading
nothing twice. Briefs and reminders reach the seat through the daemon, which already relays them to a pipe seat.

A session is a terminal seat only where a person must be able to take it over: attach, see the program's screen and
type into it. A node marks that with `session("name", { terminal: true })`. Such a session's turn ends when
`subscribe --all` reports its activity going from `working` to `idle`, and its reply is read from its transcript,
located by the program's profile, as `status` does for `lastAssistant`.

**The workflow's translator.** Each workflow declares which events from each session's catalog reach its handlers,
by name, by shape and by simple field matches, and a node can narrow it. The coordinator applies it as it reads the
log, so a stream of text pieces never wakes the workflow's code; a workflow can add a function for finer choices.
Events conforming to `seatd/turn` (its end), `seatd/prompt` and `seatd/failure`, and the launcher's `exited`,
always reach a handler, the workflow's or the default: without them a run could wait on nothing, so a translator
cannot drop them. The log keeps everything, so a replay or a person sees the whole stream.

The coordinator ties each turn to the attempt it belongs to from what it sent to which episode and under which work
id: a turn that ends after a newer brief for the same episode belongs to the newer attempt.

## A reconciler

The coordinator never depends on seeing every event. Streams reset (a `fleet watch` cursor from another daemon
lifetime resets, and its window holds 128 changes), outbox settlement emits no event, and either program can
restart. So an observation is a hint, and each run is reconciled from durable answers.

| Hint | Comes from | What reconciliation reads |
| --- | --- | --- |
| A session event (a turn's end, a prompt, a failure, a task) | The session's log, through the workflow's translator | The log from the recorded offset |
| A seat spawned or exited | `subscribe --all` | The session's recorded episode against `list` |
| A task changed | `fleet watch --follow` | The task and its attempt with `fleet show` |
| A fleet reset | `fleet watch` answering `isReset` | The snapshot: every run with a task in it, every tracked task missing from it, and every queued activation |
| An outstanding delivery | The coordinator's recheck schedule | `deliveryStatus` for the effect's message |
| A deadline | The coordinator's clock | The run's persisted deadlines |
| A slot freed | A task archived or a session stopped | Every run with queued activations |
| Either program restarted | Recovery | Every unfinished run |

Every effect that leaves something outstanding (a delivery, a launch, a stop) schedules a durable recheck, so a run
that hears nothing is still looked at.

## What the daemon needs

Seeing what sessions do needs nothing new: the coordinator reads its sessions' logs, and any client can subscribe to
every seat's events. These additions are rules inside the daemon that a client cannot fence from outside. Each is
behind a capability and has a conservative path until it lands.

1. **A manager's report.** Fleet takes `report` only from the attempt's own worker (`needsOwner` in
   `fleet/task.service.ts`). The coordinator needs to record it from the turn result it read, so a session never
   calls anything. Until then, the brief's last line asks the session to run `fleet report`, and a finished turn with
   no report gets one reminder.
2. **Work ids on dispatch, and a conditional message.** `fleet dispatch` takes a work id, bound to the episode in the
   same step that enqueues the brief, and `sendMessage --if-work W` checks W when it enqueues and again right before
   it delivers, so a reminder for an earlier attempt dies quietly. Until then, sessions are reminded only by a new
   dispatch.
3. **A keyed launch.** `start` with a caller's key that returns the episode launched under it, whether this call made
   it or an earlier one did. Until then, a launch whose reply was lost goes to `decide`.
4. **A receipt lookup by key.** A read-only lookup of a message by episode and idempotency key, answered whether or
   not that episode still lives. Until then, a session with a send whose reply was lost is retired, not reused.
5. **Identifying a token.** A host-only verb that resolves a token to its seat and episode without spending it, so a
   session can submit a result too large for a reply with `seatd workflow submit`. Until then, such a result is
   passed by reference in the reply.
6. **Reading a declaration.** Whether a seat is declared, and with what launch fields, so `load` can check a
   workflow's sessions before anything launches. Until then, a missing declaration is found when its launch is
   refused.
7. **A fenced retirement.** A stop for a given episode that works where `killEpisode` refuses, on hosts with session
   containment. Until then, a session is asked to end itself, and one that will not is reported.
8. **An episode's lineage.** `resolve` already maps a launch name to the current name and run; it lacks an episode's
   settled state (exited, its scope released) and a re-registered pipe seat's successor. Until then, a reconnected
   session is `decide`.

# Part 3: Workflows

## Workflows are project code

A workflow is a TypeScript module at `.seatd/workflows/<name>.ts` in the project's repository, one per loop: a deep
loop and a fast loop, a research loop and a release loop. It declares its graph, and its code runs between states
and between sessions: what a step is handed, how a result is checked, how a gate decides, what happens when a
session ends, what the decider answers. seatd gives it primitives and a standard library of defaults and does not
limit what the code does with them.

**Where the code runs.** Each loaded definition runs in its own process, a workflow host: `seatd-workflows` spawns
itself with `BUN_BE_BUN=1`, so the compiled binary runs the module as Bun would and no separate Bun is installed.
The host runs as the user, in a snapshot of the tree at the pinned commit (exported from the object store under
`<root>/workflows/defs/<hash>/`, not a worktree), with the project's dependencies installed from its lockfile. It
does not hold the host token: it talks to the coordinator over a pipe, and everything it does to sessions goes
through the coordinator. A host that crashes or hangs fails its handler call, and the run waits on that step until
a new host answers it.

**What the code owns, and what the runtime keeps.** The code owns every choice. The runtime keeps only what makes the
code's picture of the world true: which seat, episode, role or host a result came from (the code decides whether to
accept it, but is never told the wrong sender); every effect carried out once (its intent recorded before it runs,
an uncertain one looked up before it is retried); no two runs driving one seat; and the daemon's own fences.

**Pinned and journaled.** A run is pinned to its definition (the module's hash at a commit, with its lockfile) and to
its runtime version. Loading a new version affects new runs; moving a running run is an explicit `seatd workflow
migrate`, which the verifier checks against the run's state. The code runs as handlers: an event goes in, commands
come out. Anything a handler does outside the run (read a file, run git, call a model) goes through
`ctx.step(name, fn)`, whose result is recorded the first time and returned from the journal after a restart, so a
handler can do anything and a restarted run still lands where it was.

**One runtime, matched to the coordinator.** The project depends on `@seatd/workflow` for types and its builder. At
run time the host resolves `@seatd/workflow` to the runtime inside that `seatd-workflows` binary, so the code and the
coordinator always speak the same protocol. The library declares the protocol range it was written for, and
`check` and `load` refuse a module outside the installed coordinator's range, naming which to upgrade. An upgraded
coordinator keeps the runtimes its open runs were pinned to and finishes them on those.

**Many at once.** The coordinator runs any number of workflows from any number of projects, and any number of runs
of each. Each definition has its own host, each run its own state, and a run owns its sessions exclusively. Runs
share seat capacity and fleet's 64 task slots through one queue of ready activations.

```
seatd workflow check <repo> <name> [--commit REV]
seatd workflow load <repo> <name> [--commit REV]
seatd workflow start <repo> <name> [--inputs JSON]
seatd workflow test <repo> <name>
```

`check` and `load` read the module at the commit from the repository's object store, as `fleet changes` does. `load`,
`start`, `migrate` and resolving a case by hand need the host or a role the coordinator trusts.

## Writing a workflow

- A **node** is a piece of work. It names what runs it (a session, a review panel, a gate) and the nodes it may go to
  next. `back(node, { max, exhausted })` is a declared return to an earlier node, with its limit and where the run
  goes when the limit is reached.
- A **result** is the shape a node's reply must take, built with the library's schema builder. The brief tells the
  session to end its turn with a fenced JSON block of that shape, with a `status` of `done`, `question` or
  `blocked`, and the coordinator validates the reply.
- A **handler** runs when something happens to the run: a node's turn ended, a session asked for permission or
  exited, a background task it watches changed, a deadline passed, a gate got a submission. It returns what happens
  next: `goto` declared next nodes, `fork` and `join`, `retry`, `remind`, `answer`, `wait`, `end`, `abort` or
  `decide`. A node with no handler uses the default: one next node goes there, several go to `decide`.
- A **brief** builds what a node's session is handed; the default passes what its predecessors produced.
- A **gate** is a node someone outside the run decides: `human(role)` waits for that role's submission, and
  `gate(fn)` is code that decides from whatever submissions arrive, with their senders.
- A **translator** chooses the events the workflow hears (Part 2).
- The **decider** answers what handlers leave open; the default is `escalate(pool)`.

```ts
import { workflow, session, review, human, back, shape, oneOf, list, string, boolean } from "@seatd/workflow";

export default workflow("research-deep", {
  nodes: {
    draft: { run: session("researcher"), next: ["review"] },
    review: {
      run: review(["astra", "carbon"]),
      result: shape({ status: oneOf("done", "question", "blocked"), blocking: list(string) }),
      next: ["approval", "revise"],
    },
    revise: { run: session("researcher"), next: [back("review", { max: 3, exhausted: "approval" })] },
    approval: {
      run: human("approver"),
      result: shape({ approved: boolean, notes: string }),
      deadline: "48h",
      next: ["lock", back("draft", { max: 2, exhausted: "abort" })],
    },
    lock: { run: session("researcher"), next: ["measure"] },
    measure: { run: session("researcher"), deadline: "6h", next: ["end"] },
  },
  require: [{ path: "lock", through: "approval" }],
  hear: { tasks: { shape: "seatd/task@1" } },
  on: {
    review(ctx, done) {
      const blocking = done.members.flatMap((m) => m.result.blocking);
      return blocking.length === 0 ? ctx.goto("approval") : ctx.goto("revise", { findings: blocking });
    },
    approval(ctx, done) {
      return done.result.approved ? ctx.goto("lock") : ctx.goto("draft", { notes: done.result.notes });
    },
    async measure(ctx, done) {
      const receipt = await ctx.step("receipt", () => readReceipt(done.result.channel));
      return receipt.ok ? ctx.goto("end") : ctx.decide("the measurement failed its receipt");
    },
  },
});
```

`ctx.goto` is typed to the node's declared next nodes, so `tsc` refuses a target the graph lacks, and the runtime
refuses it again; `done.result` is typed by the node's `result`, and every event by its catalog schema.

## The verifier

The verifier is the workflow's compiler. It runs in `check`, in `load`, and in the coordinator when it stores a
definition; a workflow that fails it is never stored. It type-checks the module with `tsc --noEmit`, loads it in a
workflow host to read the graph it declares, and reads the catalog of every session's adapter. The graph is what it
proves things about; what a handler decides inside it is the code's, and the cases test that.

1. **References.** Every node, gate and session a workflow names exists; every event, shape and action its
   translator and handlers name is in that session's catalog.
2. **Loops.** Removing the declared back-edges leaves the graph acyclic. Every back-edge has a `max` and an
   exhaustion target outside its loop. Every node is reachable and can reach an end. Correction limits count as
   bounded loops whose exhaustion is `decide`.
3. **Handlers.** Every target a handler can name is a declared next node.
4. **Inputs.** A node's brief reads only what its predecessors produce on every path that reaches it.
5. **Required paths.** Every `require` holds on every path, back-edges included, and the coordinator enforces it again
   before every effect: a pass counts only if it is newer than the latest activation of every node upstream of the
   gate, so a rejected approval, or an approval followed by a new draft, opens nothing.
6. **Sessions.** Two branches that can be active at once never need the same session at once.
7. **Capabilities.** A node that waits for a turn needs a session whose catalog has `seatd/turn`; a node whose work
   can ask needs `seatd/prompt`; an action a handler sends must be in the catalog.
8. **Stalls.** Every state in which a run can wait has something that will wake it: an event the translator cannot
   drop, a gate submission, or a deadline. A gate or outside wait with no deadline, an `all` join a choice upstream
   can leave a member out of, an escalation pool smaller than the cases that can be open at once, and a run needing
   more seats or fleet slots at once than the machine has are errors.
9. **Seat failures.** Every node is run through the ways a session goes wrong: a reply with no result block, an
   invalid one, a `question`, a prompt for permission, an exit, a turn that never ends before the deadline. With the
   workflow's handlers and defaults, each must lead to a move, a retry within its limit, or `decide`.
10. **Prerequisites.** What a run needs is listed and, at `load`, checked against the machine: every session's seat
    declared, with an adapter and a permission mode that let its work run; every gate's role configured; the
    escalation pool declared; every program a verifying node runs present at the commit.
11. **Diagnostics.** A loop with no handler that can leave it before its limit, a node whose result nothing reads,
    and every node that can answer `decide` are reported, so where a run may stop and ask is known in advance.

`check` prints this as a plan: for each node, what it needs, where it can stop for a person, how many times each
loop can turn, and the most activations, seats and fleet slots a run can use at once.

## Runs, activations and results

A run is one instance of a pinned definition. Each time a node becomes ready it gets an **activation**: an opaque id,
the node, the back-edge counters that led there, and its fork. An activation that runs in a session becomes one fleet
task when it is ready, with no fleet dependencies. A correction within an activation is a fleet retry of the same
task; a later visit through a back-edge is a new activation. The coordinator admits an activation only when there
are fleet slots for it and for its verifying chain, counting tasks it did not create, and queues the rest.

**Results arrive by themselves.** A session calls nothing to finish. When its turn ends, the turn's end reaches the
node's handler with the reply:

- a valid result block saying `done` finishes the attempt;
- `question` or `blocked` goes to the handler, which answers, reminds or decides;
- no block, or an invalid one, is not a result: the default sends one correction naming what is wrong, within the
  correction limit, then decides; a session that stopped early is asked to finish the same way;
- a prompt, a failure or an exit mid-attempt reaches the handler as its own event.

A run never waits on a session to report correctly; it waits on the turn to end and decides from what came back.
Results belong to their attempt: a retry starts with none, and a turn for a superseded attempt only enters the
history.

**Authority.** A node's result reaches its handler only from a turn of the seat and episode running that activation's
current attempt, under its work id. A gate's submissions reach its code with their senders, and the code decides
which count; seatd authenticates principals, not people, so `human("approver")` accepts the role the person uses. A
case's answer is accepted only from the session started for that case.

**Finishing an activation.** The attempt is reported when its turn ends with `done`, and nothing is verified yet: the
handler decides its disposition. A node that names a verifying node (`verifiedBy`) keeps the producer `reported`
while the verifier runs its check in its own session and replies with the verdict, the commit and a digest. When the
verdict passes, or there is none, the coordinator verifies the producer's task and its handler's choice takes
effect; fleet's structured check evidence is used only when the producer reported a commit. A failing verdict fails
the task and retries it within the correction limit. Only then is the task archived.

**Sessions.** A run owns its sessions exclusively and records each one's episode; every later effect names that
episode. A pipe seat the daemon reconnected after a restart keeps its work (fleet says `recovery: "reconnected"`);
any other episode under the name is not the run's, and that is `decide`. A session is reused by the next activation
only when nothing addressed to the previous one can still arrive and its work has stopped; a session whose task was
cancelled is retired unless its reply says it abandoned the attempt. A session no ready or waiting activation will
need is stopped, unless marked `keep`, and a stop is finished when the episode has settled, not when its row leaves
`list`.

## Deciding and effects

Reconciling a run asks the workflow one question: given what changed and the run's state, what now? The answer is a
list of effects, `wait`, `ignore`, or `decide`, which is the only one that escalates. The workflow's handlers are the
decider now, deterministic given the journal. A model such as Jev is a decider a workflow can name later, or call
from a handler through `ctx.step`; every handler call is logged with the definition hash and what it was given, so a
model has real cases to learn from and be checked against. Every answer is checked for the runtime's invariants only:
its targets are declared, it applies to the state the handler saw (otherwise the handler runs again), and every
`require` still holds.

Each effect has a durable identity (run, activation, attempt, decision, position) and its intent and preconditions are
stored before it is carried out.

| Effect | Carried out with | Its result |
| --- | --- | --- |
| `launch` a session | `start`, keyed where the daemon offers it, after `wait --capacity` if refused for capacity | The episode, or a refusal |
| `dispatch` an attempt | `fleet assign`, `fleet dispatch` | The task and its outbox receipt, or a refusal |
| `remind`, `answer` | `sendMessage` with the attempt's work id and an idempotency key, or an adapter action through the pipe | The delivery's state, or the action's acknowledgement |
| `verify`, `fail`, `retry`, `cancel`, `archive` | The fleet verbs | The ledger row |
| `stop` a session | `killEpisode` with the recorded episode | The seat's state, rechecked until it settles |
| `notify` | `sendMessage` to a configured seat | The delivery's state |

Every effect ends `succeeded`, `refused` or `uncertain`. A refusal is an answer the handlers handle. An uncertain
effect is looked up read-only first (`fleet show`, `deliveryStatus`, `list`, the action's acknowledgement in the log);
if it is not found, it is sent again only if every precondition it was decided on still holds, and otherwise recorded
`obsolete`. Delivery is evidence that a brief arrived, not that the work ran.

## Joins and escalation

A join records which activations it waits for by the fork that started them. `all` releases when every member is
finished, and its handler sees every result; `any` releases on the first, cancels the rest, and records later results
in the history only. A member whose session ended without a result is `decide`.

When a handler answers `decide`, the workflow's decider takes it. The default, `escalate(pool)`, opens a **case**: a
durable id, the activations it concerns and their state, a deadline. Those activations pause and the rest of the run
goes on. The case claims a free seat from a pool the workflow declares (`escalate: ["decide-1", "decide-2"]`),
launches it and sends it a packet under the case's work id: the case, the graph around it, what was left open, and
the answers it may give. Its answer is its reply, in the case's result shape. The coordinator retires the session,
checks the answer against the case (an answer to a closed case, or about activations that moved on, is refused) and
hands it to the workflow's code. An escalation seat's own events are reconciled against its case, never through the
run's handlers, so an escalation cannot start another. A case with no answer by its deadline escalates once more,
then closes `unanswered`; its activations stay paused and the workflow's `notify` target hears of it until the host
or a trusted role resolves it with `seatd workflow resolve`.

## Restart and testing

`workflows.sqlite` holds definitions, runs, the handler journal, activations and attempts, results with their
senders, session claims and episodes, log offsets, deadlines as absolute times, cases, and every effect's intent,
preconditions and result. On start, and after the daemon restarts, the coordinator reconciles every unfinished run:
each session's log from its offset, `list` for episodes, `deliveryStatus` for messages, the fleet snapshot for tasks.
An effect intended with no result is uncertain, as above.

`seatd workflow test` runs without the daemon or the coordinator. **Cases** are `bun test` files next to the module
that use the library's simulated runtime and recorded session logs: a starting state, a sequence of events, the
commands expected. **Replay** runs recorded handler calls from the decision log, with their journaled steps, through
the pinned definition and the edited one, and lists every decision that changes. `check` and `load` run the verifier
and the cases first.

## Example: closing 005 while 006 is brainstormed

The research project's loop. Experiment 005 is measuring; its challenge panel runs in its own seat.

```ts
nodes: {
  measure: { run: session("researcher"), next: [fork("wrapup", "brainstorm")] },
  wrapup: { run: session("researcher"), next: [join("draft")] },
  brainstorm: { run: session("brainstorm"), next: [join("draft")] },
  draft: { run: session("researcher"), next: ["end"] },
},
on: {
  async measure(ctx, done) {
    const receipt = await ctx.step("receipt", () => readReceipt(done.result.channel));
    return receipt.ok ? ctx.fork("wrapup", "brainstorm") : ctx.decide("the measurement failed its receipt");
  },
  wrapup(ctx, done) {
    ctx.set("questions", done.result.questions);
    return done.result.questions.length === 0 ? ctx.join("draft") : ctx.decide("open questions", done.result.questions);
  },
},
brief: {
  draft: (ctx) => ({ ideas: ctx.result("brainstorm").ideas, questions: ctx.get("questions") }),
},
```

1. The researcher session's turn ends with a `done` result naming the panel's channel. `measure`'s handler reads the
   receipt through a step, finds it ok, and forks.
2. `wrapup` is dispatched to `researcher`, whose last delivery for `measure` has settled. `brainstorm` needs a new
   session: the coordinator launches it in its own scope with its log, records its episode, and dispatches.
3. Both run at once. agy's subagents in the brainstorm session appear as `seatd/task` events in its log; the workflow
   hears them, and Desktop, if it watches the same seat, shows them in its task panel.
4. `brainstorm`'s turn ends with its ideas. `wrapup`'s ends with its closeout and one open question, so its handler
   answers `decide`: `wrapup` stays reported, and the default decider opens a case in `decide-1`, whose reply keeps the
   question for the draft.
5. The join releases, and `draft` goes to `researcher` with the ideas and the question. `brainstorm`'s session is
   retired, since nothing in the run will need it.

## Campaign as a second user

A campaign's stages fit the same model: `hand` opens activations, each `item` is an activation with its session, and
`finish` follows a join on every item. Landing needs a verification receipt that binds the candidate commit, the
base, the checked tree and the check's identity, made by the campaign's verifying node; the landing node compares
both current revisions against it and refuses on either change. Moving campaign over follows the research loop.

## What changes for the research project

Its loop engine, outbox, delivery checks and take-backs go away. What stays is the research: its workflow modules
and their cases, its results and gates, and its MCP tools, which become a thin client of `seatd workflow`. The framing
approval in `approval.json` becomes a gate submission from the approving role.

# Part 4: Build plan

Each step is a pull request that leaves the tree working, lands on `bun run check`, and has a check that proves
what it claims. Where a step replaces a path, its check proves the old path is gone.

1. **The contract.** `packages/protocol` gains catalogs, events, actions, acknowledgements, the core shapes and Pipe
   Events v2 frames. What two apps share is a package, so the adapter and translator runtime is a new
   `packages/pipe-io`, used by `apps/pipe` and later by the coordinator. *Check:* contract tests for every frame and
   shape; dependency-cruiser rules for the new package.
2. **The adapter host.** `seatd-pipe` runs an adapter, writes the new frames and `--events-log`, and gains `adapter
   describe` and `adapter test`, with `lines`, `jsonl` and `claude-stream`. *Check:* recordings of Claude Code
   sessions through `claude-stream` pass the conformance kit; v1 readers are unchanged.
3. **Your own adapters.** Declarative adapters in profiles (`pipeAdapter`, reloaded on `SIGHUP`) and executable
   adapters, with `@seatd/pipe-adapter`. *Check:* a test-runner and a training-log adapter declared as data, and one
   as an executable, pass the kit on recordings.
4. **agy and Codex adapters.** `acp` and `codex` read the programs' own protocols, reusing the translators' parsing,
   with full catalogs: background tasks, subagent runs and workflow runs as `seatd/task`. *Check:* recordings of
   real agy and Codex sessions, with subagents and background tasks, pass the kit.
5. **Translators.** The translator layer, with `filter`, `passthrough` and `desktop`. The Desktop-specific logic
   (task snapshots, turn ownership, clear and drain, model switches) moves into `desktop`, and `--acp` and `--codex`
   become `--adapter acp --translate desktop` and `--adapter codex --translate desktop`. *Check:* the existing
   Desktop scene tests pass against the new chain, and the fused translator paths are deleted, which a
   dependency-cruiser rule then keeps deleted.
6. **Daemon additions**, in parallel with 2 to 5, one pull request each, each behind its capability: the manager's
   report first, then work ids on dispatch, the keyed launch, the receipt lookup, identifying a token, reading a
   declaration, fenced retirement, lineage. *Check:* each with its contract tests, and the coordinator's
   conservative path tested against a daemon without it.
7. **The coordinator.** `apps/workflows`: `seatd-workflows`, its service units, `workflows.sock`, the workflow host,
   the journal, the reconciler, sessions as pipe seats with logs, effects. *Check:* the example workflows run end to
   end against a real daemon with fake programs at the edges, through a coordinator restart and a daemon restart.
8. **The verifier.** `check`, `load` and the printed plan. *Check:* both examples accepted; a case for every check
   above that it must refuse.
9. **Joins, gates and escalation.** *Check:* the cases for `all` and `any` joins, a gate past its deadline, and an
   escalation answered, refused as stale, and unanswered.
10. **The research loop on it.** The interop project's loop becomes `.seatd/workflows/research-deep.ts` and
    `research-fast.ts`; its own engine is removed and interop pull request #36 is closed. *Check:* experiment 006
    runs on the coordinator with the old engine gone.
11. **Campaign**, after the research loop has run.

Steps 1 to 5 stand on their own: they give every consumer of a pipe structured, typed access to any program whether
or not a workflow ever runs.

## Open questions

- **Run lifetime.** When a finished run's history and logs are archived, and how long replay keeps them.
- **Shape governance.** How a community shape becomes a core one, and how a shape's major version is retired.
- **Translators as products.** Whether Telegram and the web console get translators of their own, replacing their
  current hand-written readers.
