# Workflows: seatd as the coordinator

Status: design. Nothing here is built yet.

A workflow is a project's description of how its agent sessions move work forward: which step runs after which,
who runs it, what has to be true before it starts, and where a person decides. The project keeps it in its own
repository, next to its code, the way it keeps a CI file. It is a TypeScript program, and seatd runs it. A seatd
component, the coordinator, keeps each run of a workflow as a graph, runs the workflow's code at every step, and
carries out what that code asks: start a session, hand it a task, remind it, gate it, or ask a new session to decide
what the code does not.

This replaces per-project engines that each watch files, poll seat status and push messages their own way. There
is one coordinator for every project on the machine, and it acts only through verbs that fence what they touch
inside the daemon.

## Where it runs

The coordinator is `seatd-workflows`, a separate program that ships with seatd and runs beside the daemon, as
`seatd-web` does: its own systemd unit and launchd plist, connected to `seatd.sock` with the host token. It is a
client of wire protocol 1, not part of `seatd-daemon`. Its own CLI commands (`seatd workflow ...`) reach it on
`workflows.sock` under the seatd root, with the same permissions as `seatd.sock`.

That keeps the daemon what `CLAUDE.md` says it is, a session server that other programs drive. Most of what an
outside engine fears is already fenced inside the daemon, in the verbs the coordinator calls:

- `fleet dispatch` checks the assignment, the running episode and the budget before it enqueues, and stores the
  brief and its receipt in the outbox under its own key.
- `sendMessage` with a work id pins the message to a live run, so it can reach no other.
- `done` records a seat's result by episode before anything stops, and acts only on the run its token belongs to.
- `start` launches a declared seat; `wait --capacity` waits for a slot without polling.
- `subscribe --all` and `fleet watch --follow` stream seat events, activity and task changes.

Running outside the daemon also means the coordinator can read a project's committed files the way the CLI already
does, without the daemon opening a repository. It keeps its own state in `workflows.sqlite` under the seatd root.

Responsibilities split this way:

- **The workflow's code** owns policy: order, conditions, what each step is handed, gates, verification, retries,
  escalation, and the decider.
- **The coordinator** runs that code and owns the run's state: activations, attempts, submissions, sessions,
  deadlines, cases and the decision log.
- **Fleet** owns execution: each activation's claim, dispatch receipt, budget and verification record. Fleet
  dependencies are not used; readiness is the coordinator's.
- **The daemon** carries out every effect with its own rules.

Episodes are read from `list`, whose rows carry each live generation's `seat_<episode>` ID, and from the fleet
snapshot and `result`; `status` does not report the episode ID.

The coordinator reads the host token from `<root>/host.token` again on every reconnect, since the daemon mints a
new one each time it starts, and `seatd upgrade` restarts `seatd-workflows` along with the daemon.

### What the daemon needs

Seeing what seats do needs nothing new: the coordinator is its sessions' pipe caller, and any client can subscribe
to every seat's events (see Sessions are pipe seats). The additions below are about rules inside the daemon that a client
cannot fence from outside. Each is behind a capability and has a conservative path until it lands.

1. **A manager's report.** Fleet takes `report` only from the attempt's own worker today. The coordinator needs to
   record the report for an attempt from the turn result it read, so the worker never calls `fleet report`. Until
   then, the brief's last line asks the session to run `fleet report` with its reply's reference, and a turn result
   with a valid `done` and no report gets that one reminder.

2. **Identifying a token.** A host-only verb that resolves a token to its kind, seat, launch name and episode in
   one step, without spending it (an attach token is single-use) and without being fooled by a rename. It is what
   lets a seat call `seatd workflow submit` for itself, for a result too large for a reply; until then, such
   a result is passed by reference in the reply.
3. **Reading a declaration.** A read-only verb that tells whether a seat is declared and with what launch fields, so
   a run can check its sessions before launching anything. Until then, an undeclared session is found when its
   launch is refused.
4. **A keyed launch.** `start` with a caller's key (as `episodeLabel`) that returns the episode launched under that
   key, whether this call made it or an earlier one did. Until then, a launch whose reply was lost cannot be told
   apart from someone else's start of the same seat, and the coordinator pauses the activation and asks.
5. **Work ids on dispatch, and a conditional message.** `fleet dispatch` takes a work id, bound to the episode in the
   same step that enqueues the brief, and `sendMessage --if-work W` checks W both when it enqueues and right before
   it types. The coordinator uses one work id per attempt, so a reminder for an earlier attempt or activation dies
   quietly. Until then, reminders are not sent; a session is
   reminded only by a new dispatch.
6. **A receipt lookup by key.** A read-only lookup of a message by the episode it was sent to and its idempotency
   key, answered whether or not that episode still lives. Until then, a send whose reply was lost keeps its
   session from being reused: the session is retired instead.
7. **A fenced retirement.** A stop for a given episode that works where `killEpisode` refuses, on hosts with session
   containment (macOS and Linux without systemd scopes), where a process may leave its scope. Until then, the
   coordinator retires a session by asking it to end itself with `done`, and a session that will not is reported.
8. **An episode's lineage.** `resolve` already maps a launch name to the seat's current name and run. What it
   lacks is an episode's settled state (exited, with its scope released) and, for a pipe seat that re-registered
   the same process after a daemon restart, its successor. Until then, a reconnected session is `decide`.

## A reconciler

The coordinator never depends on seeing every event. Streams reset (a `fleet watch` cursor from another daemon
lifetime resets, and its window holds 128 changes), outbox settlement emits no event, and either program can
restart. So an observation is a hint, and the coordinator reconciles: it reads what actually happened from the
daemon's durable answers, compares it with the run's graph, and decides.

| Hint | Comes from | What reconciliation reads |
| --- | --- | --- |
| A seat spawned, exited or changed activity | `subscribe --all` | The session's recorded episode against `list`; activity is read, never acted on by itself |
| A task changed | `fleet watch --follow` | The task and its attempt with `fleet show` |
| A fleet reset | `fleet watch` answering `isReset` | The full snapshot: every run with a task in it, every tracked task missing from it, and every queued activation, since the snapshot shows the free slots |
| An outstanding delivery | The coordinator's recheck schedule | `deliveryStatus` for the effect's message |
| A session's event (turn result, permission request, question, error) | The session's log, through its adapter and filter (below) | The log from the recorded offset |
| A seat waits on a permission or a question | `subscribe --all` activity `waiting` | The seat's `status` and `attention` |
| A seat recorded `done` | `subscribe --all` exit | `result` by episode |
| An explicit submission | `seatd workflow submit` (below) | The submission as stored in the run |
| A deadline | The coordinator's own clock | The run's persisted deadlines |
| A slot freed | Any task archived or session stopped | Every run with queued activations |
| Either program started or reconnected | Recovery | Every unfinished run |

Every effect that leaves something outstanding (a delivery, a launch, a stop) schedules a durable recheck, so a
run that hears nothing is still looked at. Task signals are not used: fleet is authoritative for task transitions,
and task signals are host-enabled, in-memory, and never to be written to SQLite.

### Sessions are pipe seats

A workflow's sessions run in the background and are driven by code, so they are pipe seats by default: structured
output, exact turn boundaries, and no screen to parse. The coordinator is their pipe caller, launching each one as
Desktop does (`seatd-pipe`, with `--acp` or the Codex translator where the program needs one), so every program's
stdout reaches it in one shape: Claude's stream JSON, with each turn closed by its result line and reply.

A pipe seat depends on its caller's stdio, and the coordinator restarts (upgrades, crashes). So the coordinator does
not hold the pipes itself. Each session's `seatd-pipe` runs in its own scope, its stdin a named pipe held open on
both ends, its stdout and stderr appended to the session's log under the run's folder. The coordinator reads the
log by offset and records the offset it has handled, so a restart resumes at the next line and nothing is read
twice or missed. Briefs and reminders reach the seat through the daemon (`fleet dispatch`, `sendMessage`), which
already relays them to a pipe seat's stdin.

A session is a terminal seat only where a person must be able to take it over: attach, see the program's screen
and type into it. A node marks that with `session("name", { terminal: true })`. A terminal session's turn ends when
`subscribe --all` reports its activity going from `working` to `idle`, and its reply is read from its transcript,
located by the program's profile, as `status` does for `lastAssistant`.

### Adapters and filters

- An **adapter** turns a program's output into the runtime's events: turn started, text, tool call, permission
  request, question, turn result, error, exit. The runtime ships the one for stream JSON, which covers every
  program `seatd-pipe` runs. A project with a program of its own adds an adapter module next to its workflow.
- A **filter** is declared per workflow, and can be narrowed per node: which events reach its handlers, by kind and
  by simple field matches, applied by the coordinator as it reads the log, so a stream of text deltas never wakes
  the workflow host. A filter may also name a function for finer choices, run in the host on what the declared
  kinds let through.
- Some events always reach a handler, the workflow's or the default: the turn result, a permission request, a
  question, an error and an exit. Without them a run could wait on nothing, so a filter cannot drop them, and the
  verifier refuses one that tries.
- The log keeps everything, filtered or not, so a replay or a person reading a session sees the whole stream.

The coordinator ties each turn to the attempt it belongs to from what it sent to which episode and under which work
id: a turn that ends after a newer brief for the same episode belongs to the newer attempt. Every turn result is
kept in `workflows.sqlite` with its log offset.

## Workflows are project files

A workflow is a TypeScript module at `.seatd/workflows/<name>.ts` in the project's repository, one per loop: a deep
loop and a fast loop, say, or a research loop and a release loop. It declares its graph, and its code runs between
states and between sessions: what a step is handed, how a result is checked, how a gate decides, what happens when
a session ends, what the decider answers. seatd gives it primitives and a standard library of defaults, and does not
limit what the code does with them. A loop that needs something seatd never thought of writes it.

```
seatd workflow check <repo> <name> [--commit REV]
seatd workflow load <repo> <name> [--commit REV]
```

**Where the code runs.** Each loaded definition runs in its own process, a workflow host. `seatd-workflows` spawns
itself with `BUN_BE_BUN=1`, so the compiled binary runs the module as Bun would, and no separate Bun is installed.
The host runs as the user, in a snapshot of the tree at the pinned commit (exported from the object store under
`<root>/workflows/defs/<hash>/`, not a worktree), with the project's dependencies installed from its lockfile. It
does not hold the host token: it talks to the coordinator over a pipe, and everything it does to sessions goes
through the coordinator's primitives. A host that crashes or hangs fails its handler call, and the run waits on that
step until a new host answers it. The daemon's contract that no runtime code is loaded is untouched: this is the
coordinator, not the daemon.

**What the code owns, and what the runtime keeps.** The code owns every choice. The runtime keeps only what makes
the code's picture of the world true, and these are not options:

- **Identity.** The runtime tells the code which seat, episode, role or host made a submission; the code decides
  whether to accept it, but it is never told the wrong sender.
- **Effects carried out once.** Every effect's intent is recorded before it runs, an uncertain one is looked up
  before it is retried, and keys make a resend safe, so a lost reply never does a thing twice (see Effects).
- **Session ownership.** No two runs drive one seat.
- **The daemon's own fences**, in the verbs every effect goes through.

**Pinned and journaled.** A run is pinned to its definition: the module's hash at a commit, with its lockfile.
Loading a new version affects new runs only; moving a running run is an explicit `seatd workflow migrate`, which the
verifier checks against the run's state. The code runs as handlers: an event goes in, commands come out. Anything a
handler does outside the run (read a file, run git, call a model, wait on a channel) goes through `ctx.step(name,
fn)`, whose result is recorded the first time and returned from the journal after a restart. A handler can do
anything, and a restarted run still lands where it was. Every handler call is logged with the definition hash, its
input and its commands.

**One runtime, matched to the coordinator.** The project depends on `@seatd/workflow` for its types and its
builder, and its `tsc` checks against them. At run time the host does not use the project's copy: the coordinator
starts the host with a preload that resolves `@seatd/workflow` to the runtime shipped inside that `seatd-workflows`
binary, so the code and the coordinator always speak the same protocol. The library declares the protocol range it
was written for; `check` and `load` refuse a module whose installed `@seatd/workflow` is outside the range of the
installed coordinator, and say which to upgrade. A run is pinned to its runtime version as well as its definition.
A coordinator upgrade keeps the runtimes its open runs need and finishes those runs on them; new runs get the new
one.

`check` and `load` read the module at the commit from the repository's object store, as `fleet changes` does. `load`
hands it to the coordinator, which verifies it again and stores it. `load`, `start`, `migrate` and resolving a case
by hand need the host or a role the coordinator is configured to trust.

Submissions, commands and decision packets have byte limits that fit what carries them: a frame is at most 262,144
bytes, a stamped message and a `done` result 65,536. Larger material is passed by reference: a path, a commit, a
channel. The decision log is read in pages.

### Writing a workflow

The module exports a workflow: its sessions, its nodes and the nodes each can go to next, and its handlers.

- A **node** is a piece of work: draft a protocol, run a review, wrap up an experiment. It names what runs it (a
  session, a review panel, a gate) and the nodes it may go to next. `back(node, { max, exhausted })` is a declared
  return to an earlier node, with its limit and where the run goes when the limit is reached.
- A **handler** runs when something happens to the run: a node finished, a session ended or went idle, a deadline
  passed, a gate got a submission. It reads the run (its facts, its history, the result just in) and returns what
  happens next: `goto` one or more of the node's declared next nodes, `fork` and `join`, `retry`, `remind`, `wait`,
  `end`, `abort` or `decide`. A node with no handler uses the default: one next node goes there, several go to
  `decide`.
- A **brief** builds what a node's session is handed. The default passes the facts its predecessors wrote; the code
  can pass anything, built however it likes.
- A **result** is the shape a node's reply must take, declared with the library's schema builder:
  `result: shape({ status: oneOf("done", "question", "blocked"), findings: list(string) })`. The brief tells the
  session to end its turn with a fenced JSON block of that shape, and the coordinator validates the reply against
  it. A handler gets the reply's text, the parsed result, or the validation errors.
- **Facts** are whatever the code writes to the run with `ctx.set`, typed by the module.
- A **gate** is a node someone outside the run decides. `human(role)` waits for a submission from that role;
  `gate(fn)` is code that decides from whatever submissions it receives, with their senders.
- The **decider** answers what the handlers leave open. The default is `escalate(pool)` (see Escalation).

```ts
import { workflow, session, review, human, back } from "@seatd/workflow";

export default workflow("research-deep", {
  nodes: {
    draft: { run: session("researcher"), next: ["review"] },
    review: { run: review(["astra", "carbon"]), next: ["approval", "revise"] },
    revise: { run: session("researcher"), next: [back("review", { max: 3, exhausted: "approval" })] },
    approval: { run: human("approver"), next: ["lock", back("draft", { max: 2, exhausted: "abort" })] },
    lock: { run: session("researcher"), next: ["measure"] },
    measure: { run: session("researcher"), deadline: "6h", next: ["end"] },
  },
  require: [{ path: "lock", through: "approval" }],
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

`ctx.goto` is typed to the node's declared next nodes, so `tsc` refuses a target the graph does not have, and the
runtime refuses it again. `done.result` is typed by the node's `result`. `session(name)` is a declared seat the run
owns; how it launches is its seat declaration, as today. `review([...])` starts one session per member, each a separate
activation.

**Many workflows at once.** The coordinator runs any number of workflows from any number of projects, and any
number of runs of each, side by side. Each definition has its own host, each run its own state, and a run owns its
sessions exclusively, so two runs never drive one seat. Runs share seat capacity and fleet's 64 task slots; ready
activations from all runs wait in one queue, served in order of readiness.

A deep loop and a fast loop are two modules. The fast one might be `draft → measure → read` with no review and no
gate. A workflow can import another as a subgraph, and share code like any TypeScript.

## The verifier

The verifier is the workflow's compiler. It runs in `check` and `load`, and in the coordinator when it stores a
definition; a workflow that fails it is never stored. It type-checks the module with `tsc --noEmit`, then loads it in
a workflow host to read the graph it declares. The graph is what it proves things about; what a handler decides
inside the graph is the code's, and the cases test it. It checks:

1. **References.** Every node, fact, outcome, writer and gate an edge or condition names exists with the right
   type, and every session name is a valid seat name. Whether the seat is declared is checked when a run starts,
   since declarations live in the daemon and can change.
2. **Structure.** Removing the declared back-edges leaves the graph acyclic, with each back-edge's exhaustion edge
   kept in. Every back-edge has a `max` and an exhaustion target outside its loop. Every node is reachable from the
   start and can reach an end. `verifiedBy` links form no cycle. Correction limits count as bounded loops whose
   exhaustion is `decide`.
3. **Handlers.** Every target a handler can name is one of its node's declared next nodes (by type, and again at
   run time). A node with several next nodes and no handler is reported, since it will always `decide`.
4. **Types.** A node's brief reads only facts and results its predecessors produce on every path that reaches it,
   as the module's types state, so a node is never dispatched without its inputs.
5. **Required paths.** Every `require` holds on every path, back-edges and exhaustion targets included: no path
   reaches `lock` without passing `approval` with its condition true. At run time the coordinator enforces it again
   before every effect, for every decider, and a pass counts only if it is newer than the latest activation of every
   node upstream of the gate: a rejected approval, or an approval followed by a new draft, does not open `lock`.
6. **Sessions.** Two branches that can be active at once never need the same session at the same time, or they say
   that one waits for the other.
7. **Progress diagnostics.** A back-edge whose loop has no handler that can leave it before the limit, and a node
   whose result nothing reads, are reported. They are diagnostics, not proofs: a loop can end on an outside fact,
   and a node can matter for what it does outside the run.
8. **Decision points.** Nodes whose default or handler can answer `decide` are listed, so where a run may stop and
   ask is known in advance.
9. **Stalls.** Every state in which a run can wait has something that will wake it: an event the runtime always
   delivers (a turn ending, an exit, a gate submission) or a deadline. A gate with no deadline, a node waiting on a
   person or an outside channel with no deadline, an `all` join a choice upstream can leave a member out of, and an
   escalation pool smaller than the cases that can be open at once are errors. A run that needs more seats at once
   than the machine's capacity, or more fleet slots than 64 with its verifier chains, is an error too.
10. **Seat failures.** The verifier runs every node through the ways a seat goes wrong: a reply with no result
    block, an invalid one, a `question`, a seat waiting on a permission prompt, a seat that exits, a turn that never
    ends before the deadline. With the workflow's own handlers and defaults, each must lead to a move, a retry
    within its limit, or `decide`, never to a run that waits on nothing.
11. **Prerequisites.** What must exist before a run starts is listed and, at `load`, checked against the machine:
    every session's seat declared, with a permission mode that lets the work the node asks for run without a
    prompt (or a handler for `waiting`); every gate's role configured in the coordinator; the escalation pool
    declared; every program a verifier node runs present at the commit; every outside input the code reads through
    `ctx.step` named by the node that reads it.

`check` prints this as a plan: for each node, what it needs, where it can stop for a person, how many times each
loop can turn, and the largest number of activations, seats and fleet slots a run can use at once.

Both examples in this document are cases the verifier's tests must accept, each exhaustion path has a case, and the
second example's `closed` and `open-question` results each run through the join.

## Runs, activations and sessions

A run is one instance of a pinned definition: `seatd workflow start <project> <name> [--inputs JSON]`, with inputs
typed by the module. Starting checks
that every session the run names is declared and free, and makes the start nodes ready.

Each time a node becomes ready it gets an **activation**: an opaque ID, the node, the back-edge counters that led
there, and its fork, when a fork started it. An activation that runs in a session becomes one fleet task when it is
ready, never before:

- The fleet task ID is compact and opaque (fleet IDs are at most 64 restricted characters); the run keeps the
  mapping.
- The task has no fleet dependencies. Readiness, joins, gates and back-edges are the coordinator's.
- A correction within one activation (a rejected report, a failed check) is a fleet retry of the same task. A
  later visit through a back-edge is a new activation and a new task.
- Fleet keeps 64 visible tasks and one active task per worker generation, and a reported task keeps its slot until
  it is archived. The coordinator admits an activation only when there are slots for it and for its verifier chain,
  counting tasks it did not create, archives a task only after the activation's final disposition, and queues ready
  activations until their session and their slots are free.

**Results arrive by themselves.** A session never has to call anything to finish. When its turn ends, the turn
result (see Sessions are pipe seats) reaches the node's handler with the reply:

- A reply whose result block is valid and says `done` finishes the attempt.
- A valid block that says `question` or `blocked` goes to the handler, which answers, reminds, or answers `decide`.
- A turn that ends with no block, or an invalid one, is not a result. The default handler sends one correction that
  names what is missing or wrong, within the correction limit, then answers `decide`. A session that stopped early
  (after a compaction, say) is asked to finish in the same way.
- A seat that waits on a permission prompt or a question, or exits mid-attempt, reaches the handler as an event too.

So a run never waits on a session to report correctly; it waits on the turn to end, and decides from what came
back. A session may still call `seatd workflow submit` for a result too large for a reply. Results belong to their
attempt: a retry starts with none, a turn result for a superseded attempt only enters the history.

**Authority.** Every write to a run says who made it, and the coordinator accepts it only from that writer. A caller
of `seatd workflow submit` presents its token, and the coordinator has the daemon identify it (see What the daemon
needs). `seatd workflow` takes `--role NAME` to present a role's token, so a person submits as the role a gate
names; a gate accepts that role, or the host.

- A node's result reaches its handler only from a turn of the seat and episode running that activation's current
  attempt, under its work id, or from an explicit submission by that seat and episode.
- A gate's submissions reach its code with their senders, identified by the runtime; the code decides which count.
  seatd authenticates principals, not people, so `human("approver")` accepts the role the person uses.
- A case's answer is accepted only from the seat and episode started for that case.

**Finishing an activation.**

1. The attempt is **reported** when a turn ends with a valid `done` result, or a submission arrives. Nothing is
   verified yet: the node's handler decides the
   attempt's disposition from its result. A handler that
   answers `decide` puts it in `awaiting-decision` (see Escalation), and the task stays `reported`.
2. If the node names a verifier (`verifiedBy: "test"`, for a result that needs a program run: tests, a check), the
   producer stays `reported` in fleet, which already releases its worker. The verifier node is activated with the
   reported, unverified result: it runs the check in its own session and its reply carries the verdict with the
   commit and a digest. Fleet's manager verbs are the coordinator's, so the session never calls `fleet verify` itself.
3. If the verdict passes, or the node names no verifier, the coordinator verifies the producer's task, with the
   verdict as its check evidence, and its outcome takes its edges. Fleet's structured check evidence names a commit
   the report must match, so it is used only when the producer reported a commit; otherwise the verdict stays in the
   run and fleet records a plain verifier reference. If the verdict fails, the coordinator fails the producer's task
   and retries it, within the correction limit, with the failure kept in the run.
4. Only then is the task archived.

**Sessions.** A run owns its sessions exclusively: no two runs drive the same declared seat, and a run holds that
claim in `workflows.sqlite` until it ends. The coordinator launches a session with `start`, waiting for a slot with
`wait --capacity` when the daemon refuses for capacity, and records the episode it got. Every later effect names
that episode: fleet assign claims that live generation, `sendMessage` addresses the episode and carries the
activation's work id, and a stop is `killEpisode` with the episode.

If a different episode is running under the name, the coordinator tells two cases apart. A pipe seat the daemon
reconnected after a restart keeps its work, and fleet says so (`recovery: "reconnected"`): the coordinator waits out
the reconnection after a daemon restart and then records the new episode. Any other episode under the name is not
the run's: the run does not adopt it by name, and `start` would be refused while it runs. That is `decide`, and the
answer may be to stop the incumbent and start again, or to adopt it explicitly.

A session reused by the next activation is handed over only when nothing addressed to the previous activation can still
arrive and its work has stopped. Delivery settles with `confirmed` or `failed`; `unverifiable` can still become
confirmed, so it counts as possibly delivered. With work ids on dispatch, a late brief or reminder for the previous
attempt dies on its own; without them, a session with a possibly delivered message for the previous attempt is retired,
not reused. A session whose task was cancelled (an `any` join's loser) is still working on it, so it is retired unless
its reply says `abandoned` for that attempt first. Every brief and reminder names its activation and attempt, so a
worker can tell which it is answering.

A run-owned session is stopped when no ready or waiting activation of its run will need it, unless the workflow
marks it `keep`. Idle sessions hold seat capacity, and a run must not wait for a slot that only its own idle
sessions occupy. A stop is finished when the episode has settled (exited, with its scope released), not when its
row leaves `list`, since exited rows are kept for a while. Until then the run keeps it in its cleanup list, and one
that will not end is reported to the run's `notify` target.

## Deciding

Reconciling a run asks the decider one question: given what changed and the run's state, what now? It answers with
one of:

- `actions`: a list of effects (below);
- `wait`: nothing to do until something else changes, the usual answer to an activity reading or a launch phase;
- `ignore`: the observation does not concern the run;
- `decide`: a choice the workflow leaves open. A handler answered `decide` for a result, a
  session ended mid-attempt, a launch or a session's identity is ambiguous, or a correction limit ran out. Only this
  starts an escalation.

**The workflow's handlers, now.** They are the decider, deterministic given the journal: whatever they read from
outside the run comes through `ctx.step`, recorded once.

**A model, later.** A model such as Jev is a decider the workflow names (`decide: jev()`), or calls from a handler
through `ctx.step`. Every handler call is logged with the definition hash and what it was given, so a model has real
cases to learn from and be checked against.

**Every answer is checked before it runs**, for the runtime's invariants only: its targets are declared, it applies
to the run state the handler saw (if the run changed, the handler runs again), and every `require` still holds. No
handler can forge a submission's sender or verify an attempt whose submission is missing.

### Effects

Each effect has a durable identity: run, activation, attempt, decision and its position in the decision. Its
arguments and the preconditions it was decided on are stored with its intent before it is carried out.

| Effect | Carried out with | Its result |
| --- | --- | --- |
| `launch` a session | `start`, keyed where the daemon offers it, after `wait --capacity` if refused for capacity | The episode, or a refusal |
| `assign`, `dispatch` an attempt | `fleet assign`, `fleet dispatch` | The task and its outbox receipt, or a refusal (budget, occupied worker) |
| `remind` a session | `sendMessage` with the activation's work id and an idempotency key | The delivery's state |
| `verify`, `fail`, `retry`, `cancel`, `archive` | The fleet verbs (an undelivered dispatch is cancel, retry, dispatch) | The ledger row |
| `stop` a session | `killEpisode` with the recorded episode | The seat's state, rechecked until the episode is gone |
| `notify` | `sendMessage` to a configured seat | The delivery's state |

Messages go through the outbox only. Not every seat takes turns through the turn inbox, and a turn-inbox message
clears the run's work id, which `done` checks; one path keeps both consistent.

Every effect ends `succeeded`, `refused` or `uncertain`, recorded with its identity. A refusal is an answer the
rules handle. An uncertain effect is first looked up, read-only: `fleet show` for a dispatch, `deliveryStatus` for a
message, `list` for a launch or stop. If the lookup finds it, its result is recorded. If not, it is sent again only
if every precondition it was decided on still holds against the run's current state; otherwise it is recorded as
`obsolete`. A reminder for an activation that has since finished, or to an episode that has ended, is never
sent. Delivery is evidence that a brief
arrived, not that the work ran; an attempt is finished only by its report and its submission.

## Joins

A join records which activations it waits for, by the fork that started them, not by node name, so a later fork
of the same nodes is a different join.

- **`all`** releases when every member's attempt is finished; the join's handler sees every member's result.
- **`any`** releases on the first member to finish. The others are cancelled in fleet; their sessions are stopped or
  kept by the session rules. A result that arrives after the release is recorded in the history and changes
  nothing.
- A member whose session ended without a submission is `decide`.

## Escalation

When a handler answers `decide`, the workflow's decider takes it. The default, `escalate(pool)`, opens a case as
below; a workflow can replace it with its own code.

1. **The case** gets a durable ID, the activations it concerns and their state at that moment, a deadline, and an
   outcome when it closes. Those activations pause; the rest of the run goes on.
2. **A session.** Escalations run in a pool of declared seats the workflow names (`escalate: ["decide-1",
   "decide-2"]`), so each is an ordinary declaration that `start` can launch and `recover` already knows, and none
   is renamed or created per case. The case claims a free one, as a run claims a session, launches it and sends it
   a packet with the case's work id: the case, the run's graph around it, what the rules left open, and the answers
   it may give.
3. **The answer is the session's reply**, in the case's result shape, from a turn under the case's work id. The
   coordinator retires the session once it has the answer, checks it as it checks any handler's answer, and checks
   it against the case: an answer to a case that has closed, or about activations that have
   moved on, is refused. The answer goes to the workflow's code, which can take the node's declared edges, verify or
   fail the paused attempts, set facts, cancel an incomplete attempt and retry it on a session it names, or abort the
   branch. An attempt interrupted before its report may have had effects outside seatd, so an answer that retries it
   says what it checked; the incomplete submission stays in the history only.
4. **Its own observations go to the case.** The escalation seat's spawn, activity and exit are reconciled against
   the case, never through the run's rules, so an escalation cannot start another.
5. **No answer.** Before a case times out, the coordinator reads the session's turn results once more, since one can
   have landed without a hint. If there is none, it retires the episode, waits until it has settled, and escalates once
   more. If that fails too, the case closes `unanswered`, its activations stay paused, and the coordinator notifies the
   workflow's `notify` target. They resume when the host or a trusted role resolves the case with `seatd workflow
   resolve`, which takes the same answers an escalation session can give.

The escalation pool counts against seat capacity like any session, so the session rules stop a run's idle sessions
before a case waits for a slot. Escalations that recur for the same node and outcome are where the workflow needs a
rule; the decision log shows them.

## Restart

`workflows.sqlite` holds what the coordinator needs to resume: definitions, runs, the handler journal, activations
and attempts,
submissions with their writers, session claims and episodes, cleanup lists, deadlines as absolute times, cases, and
every effect's intent, preconditions and result. When the coordinator starts, or reconnects after the daemon
restarts, it reconciles every unfinished run against the daemon's answers: `list` for episodes, `result` for
`done`, `deliveryStatus` for messages, the fleet snapshot and `fleet show` for tasks. An effect recorded as intended
with no result is treated as uncertain, as above. Hints lost meanwhile cost nothing, since every run is reconciled
anyway.

## Testing a workflow

`seatd workflow test <repo> <name>` runs without the daemon or the coordinator:

- **Cases.** `bun test` files next to the module, using the library's simulated runtime: a starting state, a
  sequence of events and the commands expected. They are the workflow's unit tests.
- **Replay.** Recorded handler calls from the decision log, with their journaled steps and effect results, run
  through the pinned definition and the edited one, listing every decision that changes.

`check` and `load` run the verifier and the cases first.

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

1. The panel's supervisor publishes its receipt. The researcher session, running `measure`'s attempt, ends its
   turn with a `done` result naming the channel. `measure`'s handler reads the receipt through a step, finds it ok
   and forks.
2. The fork makes two activations ready. `wrapup` runs in `researcher`: its last delivery for `measure` has
   settled, so it is assigned and dispatched there. `brainstorm` needs a new session: the coordinator starts it,
   records its episode, assigns and dispatches.
3. Both run at once. The join waits for both activations of this fork.
4. `brainstorm`'s turn ends with its ideas, and it is verified. `wrapup`'s turn ends with its closeout and one open
   question.
   Had there been none, its handler would join now. Its handler answers `decide`, so `wrapup` stays `reported` in
   `awaiting-decision` and the default decider opens a case: it claims `decide-1`, launches it, and sends the
   packet. The session answers through `done`: verify `wrapup`, and keep the question for the draft.
5. `wrapup` is verified and archived, the join releases, and `draft` is dispatched to `researcher` with the brief its
   code builds: the ideas and the question. `brainstorm`'s session is retired, since nothing in the run will need it.

## Campaign as a second user

A campaign's stages fit the same model: `hand` opens activations, each `item` is an activation with its session, and
`finish` is a node after a join on every item. A graph can require that verification comes before landing, but not that
it applies to the current tree with the base merged in, and fleet's check evidence names a commit, not a base. That
needs a separate verification receipt binding the candidate commit, the base, the checked tree and the check's identity,
made by the campaign's verifier node and submitted as its verdict; the landing node compares both current revisions
against it and refuses on either change. Moving campaign over is separate work, after the research loop runs on this.

## What changes for the research project

Its own loop engine, outbox, delivery checks and take-backs go away. What stays is the research: the workflow files
and their cases, the submissions it makes (receipts, gates, approvals), and its MCP tools, which become a thin
client of `seatd workflow` (show, test, load, start, submit). The framing approval in a committed `approval.json`
becomes a gate submission from the approving role.

## Open questions

- **Run lifetime.** When a finished run's activations, submissions and decision log are archived, and how long
  replay keeps them.
- **Which daemon additions come first.** Identifying a token is required for unattended runs. Work ids on dispatch,
  the receipt lookup, fenced retirement and lineage close correctness gaps that the conservative paths cover by
  retiring sessions and asking more often. Reading a declaration and the keyed launch save time and questions.
