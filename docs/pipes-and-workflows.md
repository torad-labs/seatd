# Pipes and workflows

**Design history, not an installation guide.** The graph design below is one model. Current subscription programs use events, reducers, controllers and checked application receipts. See [Dispatch](../wiki/Dispatch.md) for a runnable example and [Operations](../wiki/Operations.md) before selecting a writer.

This document describes the design. For the implemented contracts see
[interaction identity](pipe-interaction-identity.md), [managed pipes](managed-pipes.md),
[the workflow SDK](workflow-sdk.md), and [the coordinator](architecture.md#workflow-coordinator).
The [deployment guide](deployment.md#workflow-coordinator) covers service installation.

seatd runs programs. This design makes it the place where those programs are understood and coordinated, in three
layers that build on each other:

1. **Pipes that understand any program.** Every pipe publishes what its program does as one ordered, durable stream:
   its output, its processes and, where an adapter knows the program, typed facts about its turns, prompts, tasks and
   anything else it does. Any number of clients read that stream and, with the right capability, act on the program.
   Translators turn the stream into what a particular consumer expects (Claude Desktop, an ACP editor, the workflow
   coordinator, a dashboard).
2. **A coordinator.** `seatd-workflows`, a program shipped with seatd and run beside the daemon, keeps each run of a
   workflow as a graph, reacts to what its sessions do, and acts through the daemon's verbs.
3. **Workflows as project code.** A project builds its loops in TypeScript in its own repository, the way it keeps a
   CI file. The TypeScript builds a plan the verifier can prove things about before anything runs; code that has to
   decide something runs in declared decision nodes.

The last part is the order in which it gets built.

# Part 1: Pipes

## What a pipe publishes

A pipe seat runs any program with its caller's stdio: an agent, a test runner, a build, a dev server, a training job,
a REPL. Every pipe publishes the same stream, with nothing to turn on and one way to configure it:

- **Output**, always, raw and lossless (below), whether or not anything understands the program.
- **Processes**, always: the launcher reports every process in the seat's scope as it starts and exits, with its
  command, working directory, parent and resource use. The shell an agent spawned, the test run it started and the
  server it left running are all visible even when the program never mentions them. Polling the process tree misses
  helpers that start and end between looks (`packages/host/src/process-tree.ts` says so), so each platform records
  launches and exits through an event mechanism, and where a host cannot guarantee complete coverage the stream says
  so: an empty process snapshot never certifies that nothing ran.
- **Facts**, when the program has an adapter: typed events about what the program is doing, each with its evidence
  and its causes.
- **Actions** every client sent, and their outcomes.

Every pipe keeps this stream in a durable journal. What each consumer actually receives is narrowed by its adapter and
translators; nothing upstream is switched off. If retention ever costs too much memory or disk, that is fixed then.

### One envelope, lossless lines

Every frame is one JSON object with the same fields:

```ts
type Frame = {
  v: 2;
  source: string;    // the launcher's stable identity for this pipe
  child: number;     // the program generation; a replacement gets the next number
  seq: number;       // one sequence across the whole pipe
  at: number;        // Unix milliseconds
  kind: "output" | "process" | "fact" | "action" | "outcome" | "catalog" | "gap" | "closed";
  // the kind's own fields
};
```

Output frames are line-framed and lossless. A frame ends at `\n` and keeps it; `\r` passes through untouched, so a
redrawn progress bar stays as the program wrote it. A line longer than one frame is split into pieces marked
`partial`. A line the program leaves unfinished (`Password: `, `Continue? [y/N] `) is sent as `partial` after a short
quiet period, so a prompt is never invisible, and on exit. Beside an adapter that only reads, it is also sent when it
holds a `\r`, as the adapter takes a line there. Each frame carries text when its bytes are valid UTF-8 and base64 when
they are not. Every output frame names its descriptor (`stdout` or `stderr`), and losslessness holds per
child and per descriptor: concatenating one descriptor's frames in order gives exactly the bytes the program wrote to
it. The sequence is the order seatd observed, not a reconstruction of simultaneous writes.

Capturing output means the program writes to a pipe, not a terminal, and some programs behave differently when they
notice (a REPL that buffers its prompt, a tool that drops color). The stdio contract is its own: the launcher keeps a
program's descriptor semantics where it can, documents where interception changes them, and its tests cover terminal
detection, buffering, end of input, broken pipes, slow callers and descendants that keep a descriptor open.

A program with no adapter gets exactly this: its output, its processes, its exit. seatd adds no meaning it does not
know.

### Where the stream lives

Pipe Events v1 stays as it is, so its readers keep working; they refuse unknown kinds and sequence gaps
(`packages/protocol/src/pipe-events.ts`). The stream above is v2, on its own endpoint, and it is durable:

- Each frame is committed to the pipe's journal before it is published, with its sequence number; a torn tail after a
  crash is detected and cut at the last whole frame, and anything that could not be captured is a `gap` frame, never
  a silent hole.
- A reader asks for one of three things: a historical range, everything after a cursor, or a snapshot of open
  entities (turns, prompts, tasks, processes) at a committed sequence N followed by N+1 onward. A reader that falls
  behind is cut off and resumes from its cursor; it never holds up the program or another reader. There is no fixed
  reader limit.
- The journal outlives the launcher. It is found by its stable source through an authenticated binding to the episode
  and the launch receipt, so a checker that finished before anyone connected still has its result read.
- A durable consumer (the coordinator) acknowledges its cursor. Acknowledging consumption is not permission to destroy
  the journal; retention is its own decision.
- **Capture health** is tracked apart from the last frame written. A journal is sealed when the launcher closed it after
  every descriptor settled; until then it is incomplete, even if its tail looks well-formed. On a persistent append
  failure a managed launcher stops admitting input and marks the pipe unhealthy wherever it still can (the daemon, its
  socket), and no workflow accepts a result whose required evidence is missing. Any other program goes on, and the
  journal says what it lacks.
- The launcher's end is a `closed` frame. A child's exit is not the launcher's end, and a launcher lost without
  `closed` is recovered by a durable recheck, not assumed.
- **Identities.** One durable mapping ties the source, each spawned child, each committed driver generation (a model
  switch can spawn a replacement, fail, and roll back), the daemon's seat and episode, and the catalog revision in
  force. Facts and actions are pinned to the catalog revision they were made under, so a profile reload never
  reinterprets old records, and an incompatible reload or a replacement renegotiates capabilities.

## Adapters: drivers and observers

An adapter is what knows a program. It has two parts, which can share code and state:

- **A driver** owns the live protocol connection: initialization, input, requests the program makes, cancellation,
  replacement. It knows which input started which turn, because it sent the input.
- **Observers** read evidence: the driver's protocol traffic, the program's transcript, its processes, files it writes,
  its exit status. Each fact an observer produces says what evidence it rests on.

An adapter declares its **catalog**: every fact it can produce and every action it accepts, by name, each with a JSON
Schema. seatd predefines none. For agy that is turns, tool calls and their results, background tasks, subagent runs and
their output, workflow runs, plans, model and mode changes, compaction; for a training job, steps, losses and
checkpoints. A program that takes no input has a catalog with no actions, and an observer can be added without
writing a driver.

### Interaction identity

Every fact can name the entity it is about (a turn, a prompt, a task) and its causal parents:

```
action D accepted → input I entered turn T → tool calls C1, C2 → prompt P opened, answered, closed
  → turn T completed with reply R
```

A second input can join `T` or start `T2`; a turn the program started on its own has no input parent; a silent
handoff, a replayed history, an interruption and a failed prompt are each distinguishable from a successful answer.
The driver records this from what actually happened. Where the program does not let the driver establish a relation,
the fact says so, and no consumer infers it from which input was sent last.

Taking part in a turn is not owning its reply. A person can steer a running agy turn (`acp-turn-steer` supports human,
inbox and peer steers), and the agent may answer the steer instead of the brief. So when a turn ends its set of
contributing inputs is sealed, and whoever relies on the reply says which contributors it accepts: a workflow node
accepts its own attempt's inputs and steers it authorized, and a reply with foreign or unresolved contributors goes to
a decision, not into the run. The trace also covers mixed-input turns, a replacement that fails and rolls back, and
input a program carries into a later turn (Codex prepends a stopped message to the next one).

The existing bridges already track much of this: `pipe-open-turn-admission` gives even anonymous stdin input an
identity, `pipe-open-turn-ledger` separates identified results from ordering, `acp-wakeup-state` attributes self-started
turns to no one, `codex-turn-completion` matches early and late completions to their actual turn, and the daemon's
`pipe-queue-session` tells started, absorbed, dropped and uncertain input apart. A turn's reply is assembled by the
driver from the turn's own output: `agy` and Codex end a normal turn with an empty `result` string, so the result line
alone is not the reply.

### Evidence and authority

Seeing something is not the right to act on it. A transcript that looks like a subagent's can be shown on a dashboard,
but stopping that subagent needs evidence strong enough to identify it as a controllable entity (agy's subagent bindings
already distinguish three strengths of evidence, and only one permits cancellation). So every fact carries its evidence
(`protocol`, `transcript`, `process`, `inferred`), and every control action needs a capability bound to the pipe's
current generation, the entity, and the arguments it acts on. Capabilities come from the session's owner: a pipe has at
most one controlling claim (the coordinator for a session it launched, Desktop for its own), the owner grants narrower
capabilities to others, and every capability expires with the generation it names. Permissions are answered by the owner
or whoever it granted that right; an observer holds none. A question is answered through the question path, a permission
through the permission path, and a permission card is answered only for the exact call it shows.

### Interfaces

Catalogs stay open, and programs that share a concept share an **interface**: a versioned contract over facts,
actions and how they relate, not just field shapes. seatd owns the core interfaces and versions them with itself:

| Interface | What it promises |
| --- | --- |
| `process@1` | Processes start and exit with identity and parentage; output completeness; child exit versus launcher end. |
| `conversation@1` | Input is accepted, entered, absorbed, withdrawn or uncertain; it is tied to the turn it joined; each turn ends once, with its status and its assembled reply. |
| `prompt@1` | A prompt opens and closes; who may answer it; an answer is checked against the still-open request. One a subagent asked names it and may outlive the turn. Questions and permissions are distinct. |
| `task@1` | Something running beside the turns (a background task, a subagent run, a workflow run) with identity, owner, parent and lifecycle; stopping it is a separate optional capability. |
| `usage@1` | Quantity, unit, scope, cumulative or incremental, and how it was measured. |
| `drain@1` | Three separate barriers: transport drain (the action queue is empty), interaction settlement (no turn, prompt or deferred input is pending, including input a program will carry into its next turn) and safe handover (nothing from earlier work survives, such as an agy background command that outlives a clear). |
| `progress@1` | A measurement: a step, a loss, a test count. |

An adapter implements the interfaces its program actually supports, and conformance is tested on whole traces: an
interrupt acknowledgement without evidence that the turn stopped does not conform. Anyone can publish more interfaces
under their own name (`torad/experiment@1`), without a seatd release. ACP is not the foundation of any of this: it is
one adapter (for programs that speak ACP) and one translator (for editors that do).

### Kinds of adapter

- **Built in**, shipped with `seatd-pipe`: `claude-stream` (Claude Code), `agy` and `codex`, `acp` (any other ACP
  agent), and `jsonl` (one JSON object per line, named by a field the profile picks). `agy` and `codex` are not second
  implementations: they run the agent behind the bridge Desktop's sessions use, which already performs the real
  handshakes, background-job turn ends and inline history handoffs. `agy` reads the bridge's own record of what it did
  and saw ([interaction identity](pipe-interaction-identity.md)); `codex` still reads what its bridge draws for Desktop.
- **Declarative**, as profile data read at launch: framing, the catalog with each fact's rules (a regular
  expression or JSON field matches) and interfaces, and a template for each action (the profile's `pipeTurn` template
  is already one). A test runner's adapter can declare `tests` from `^(\d+) pass` and `^(\d+) fail` as `progress@1`.
- **An executable** named by the profile, speaking the contract over stdio: its catalog first, then the program's
  output and clients' actions in, facts, outcomes and program input out. Any language; `@seatd/pipe-adapter` gives
  TypeScript its types and a runner. seatd runs it as it runs any program, so the daemon still loads no code.

A profile names its adapter with `pipeAdapter`. A profile with none gets no adapter.

## Actions

Any client may read a pipe; acting on it is separate. A client that holds the right capability sends actions on the
pipe's socket or through the daemon (`sendMessage`, `fleet dispatch` and the inbox reach the same queue):

- Each action carries a caller-generated id, the source and child it expects, optionally a work id, and, when it
  targets an entity, that entity and the state it expects. Its payload is kept exactly; nothing is stamped or
  re-spaced.
- Both routes, the pipe's socket and the daemon, admit actions into one authoritative action ledger, as the inbox
  already does: an id belongs to its sender's namespace, the request's fingerprint is fixed at admission, admission is
  durable before the sender hears back, a sender that lost its connection looks the id up by either route, reusing an
  id for a different request is refused, and an uncertain action is reconciled, never sent again because its
  confirmation is missing.
- In managed mode the driver owns the program's readiness and first input, independently of anything arriving on the
  launcher's own stdin (today's relay waits for its caller's first line), and the daemon's control channel stays live
  while ordinary input is blocked.
- Ordinary actions go through one ordered queue, so the program never receives two inputs interleaved. Control actions
  (an interrupt, an answer to an open prompt, a drain) pass pending ordinary work where the program's protocol
  requires, so an action waiting on a permission can never deadlock behind it.
- Every action is answered to its sender (`accepted`, `entered`, `applied`, `refused` with a reason, or `uncertain`)
  and written to the stream as an `action` frame naming its sender, with its outcome, so every reader sees who did what.
- The socket is the owner's alone, as today, and sends through the daemon keep their token checks. Reading a stream
  never grants the right to act.

A subprocess a program starts through `seatd-pipe` gets a pipe of its own, linked to its parent's, so a tree of
processes becomes a tree of streams.

## Translators

A translator turns a pipe's stream into a consumer's protocol and the consumer's requests into actions. It declares the
interfaces, versions and actions it needs, and is refused with the missing names when a pipe lacks them; what it can do
without is listed as unavailable. Translators keep state (Desktop's needs turn ownership, every producer's task
snapshot and the clear's handshake), so they are stream processors, not field mappings.

Built in: `desktop` (Claude Desktop's stream JSON), `acp` (an ACP agent's side, so Zed, JetBrains or Neovim can drive
any seatd session through its adapter), `filter` (a subset, unchanged) and `passthrough` (the program's own bytes, for
Claude Code feeding Desktop, where nothing needs parsing twice). Declarative and executable translators work as adapters
do, and translators stack: an agy add-on can show agy workflow runs in Desktop's task panel on top of `desktop`. The one
serving the pipe's stdout runs inside `seatd-pipe`; a subscriber's runs with the subscriber.

## Testing pipes

Recordings give deterministic coverage: `seatd-pipe adapter test` and `translator test` replay a recorded session, and
a conformance kit checks every adapter's traces against its catalog and the interfaces it claims. Recordings are not
enough on their own, because what made today's bridges complicated happens live: startup handshakes, permissions that
deadlock, prompts lost on replacement. So every built-in adapter and translator also runs against the real program in
the live check (`seatd-pipe --check`), with crash, replacement and drain races, concurrent readers and senders, and
storage failure; and the protocol corpus and its differ compare a new path's traffic with the old one's.

# Part 2: The coordinator

## Where it runs

`seatd-workflows` ships with seatd and runs beside the daemon, as `seatd-web` does: its own systemd unit and launchd
plist, connected to `seatd.sock` with the host token, keeping its state in `workflows.sqlite`. The daemon stays a
session server. Its CLI reaches it on `workflows.sock`; every request names its principal (host, role, or a seat and
episode), checked against the daemon's own credentials, which the coordinator re-reads when the daemon rotates them.

Responsibilities:

- **The workflow's plan** owns what happens: order, conditions, gates, retries, escalation.
- **The coordinator** owns each run's graph and its effects.
- **Fleet** owns the execution ledger for worker tasks: claims, dispatch receipts, budgets, attestations. It does not
  decide readiness.
- **The daemon** carries out every effect with its own fences.

## The graph is the state

Each run is a persistent graph, not a log replayed through a reducer:

| Entity | What it holds |
| --- | --- |
| Activation | A node instance: its fork, its loop iteration, and the fact versions it consumed. |
| Attempt | Its dispatch, its session claim and its action identities. |
| Result | What a particular turn or other declared evidence produced. |
| Acceptance | A result accepted, with its verification and gate receipts. |
| Gate | The input versions it protects and its explicit verdict. |
| Case | A frozen open decision and the answers it permits. |
| Effect | The facts that authorized it, its preconditions, its identity and its outcome. |

Readiness is a query over the graph: a changed fact wakes only the activations that depend on it, so independent
branches advance at once without invalidating one another.

**Ingress.** The journal is what a pipe observed; the coordinator's database is what each run has consumed and still
owes. Each frame a run's translator lets through is ingested in one transaction that stores it as a fact, creates every
activation it makes pending, and advances that pipe's contiguous ingestion watermark. Decisions then run independently
against those durable facts, so one slow decision never holds back another branch, and a crash never skips a frame
whose decision had not finished.

**Decisions.** A decision is accepted in one transaction: it checks the versions of the facts it read, records what it
consumed, publishes accepted facts and edges, and creates activations and effect intents.

**Effects** have their own lifecycle: intended, fenced, actuated, then settled or reconciled; an intent can be revoked
until it is fenced. Authorization is checked again immediately before actuation, not only when the decision was
accepted, and where the destination can enforce a mutable precondition atomically it does: a landing is conditioned
on the approved base and candidate. Where a destination cannot enforce its fence, the activity says what weaker
guarantee it gives.
Accepting a decision happens exactly once; external actions are classified as repeatable reads, keyed operations with
receipts that can be looked up, or operations whose uncertain outcome must be reconciled, and an irreversible uncertain
operation is never repeated just because its preconditions still hold.

## Sessions

A workflow's sessions are managed pipe seats. A managed launch is its own contract, not `start` and not an unregistered
`seatd-pipe`: the launch key and request are persisted before anything spawns; the launcher runs supervised in its own
scope, owns the program's input, and drains its output into the journal; registration and adapter readiness are
reported separately; and there is no unseated fallback. A completed launch's receipt outlives its exit, and a launch in
progress is recovered before another can start, so a lost reply never starts a second session.

Workflow sessions come from launch templates, separate from ordinary declarations and from `recover`, so a recovery
never starts a run's session behind its back. Each template binds the working directory: an isolated workspace per
session, or a declared sharing policy. A result that claims a check passed is evidence only when a trusted checker
produced it against a bound commit and tree, as `fleet review` already does.

A session is a terminal seat only where a person must be able to take it over. There, activity is a reason to look,
never proof that a turn finished: a terminal turn counts only when the transcript record binds it to confirmed input,
and a session without that is observed, not driven.

A workflow can also **observe** a session it does not own, reading its stream without claiming it.

## What the daemon needs

Seeing what sessions do needs nothing new. These are rules only the daemon can enforce, each behind a capability:

1. **Managed launch**, as above.
2. **A typed action path.** Fleet dispatch and messages enqueue managed actions with exact payloads and work fences,
   reusing the existing `pipeInput` and pipe control queues, instead of assuming every program accepts a stamped agent
   message.
3. **Cancellation that reaches queued input.** Cancelling work invalidates its unactuated actions; reusing a session
   needs a receiver-side drain or abandonment receipt covering everything accepted and queued, or the generation is
   retired.
4. **A historical report.** Fleet already takes a manager's `report` against a live assignment. What is missing is
   reporting a result read after the worker exited, fenced to the exact recorded attempt.
5. **Episode identity in one step.** `identify` resolves a live token; the coordinator needs a token's seat and
   episode atomically.
6. **Lineage.** The proven continuity seatd already keeps (`pipeOrigin`) exposed independently of task state, with
   receipt identity, session, current episode, child generation and declaration identity kept apart, and claims and
   work re-bound atomically on proven adoption.
7. **Capacity reservation.** Fleet reserves execution capacity atomically for a bundle (a producer and its verifier),
   since checking capacity only at assignment lets another client take the slot the verifier needs. Fleet's limit is
   64 visible tasks, not 64 running ones, so the coordinator archives each workflow task once its evidence is in the
   run's graph, and holds its own ownership of the session through cleanup, independently of fleet's worker claim.
8. **Retirement that settles.** A stop for an episode that works under session containment and ends in a settled
   state, not merely an exit.

## Workflows react to facts

The coordinator reads each session's journal through the workflow's translator, which names the facts the workflow
hears; facts implementing `conversation@1` turn ends, `prompt@1` and failures, and process exits, always reach the
plan. A run never waits on a session to report correctly: it waits for the turn to end and decides from what came
back. A result is accepted only through its causal chain (the action the coordinator sent, the turn that input entered,
that turn's reply), never because it arrived last.

Fleet metering moves out of the Desktop path into its own consumer of validated turn, prompt and usage facts, keeping
its baselines, ownership rules and provenance, so a context-size reading is never billed as spend. Which attempt a
turn belongs to is recorded at turn entry, synchronously; only the accounting runs behind, deduplicated by measurement
identity, so a meter that falls behind never charges a turn to whoever holds the seat by the time it reads.

# Part 3: Workflows

## The plan

A workflow is `.seatd/workflows/<name>.ts` in the project. Its TypeScript constructs a plan: a typed graph of agents,
panels, gates, branches, bounded repeats, decision nodes and activities. TypeScript functions build and reuse
fragments, so a plan can be as sophisticated as the project needs, and the result is a finite object the verifier
analyzes.

```ts
const draft = agent("draft", { session: researcher, result: Draft, attempts: 2, deadline: "30m" });
const panel = parallel("review", [review(astra, draft.output), review(carbon, draft.output)], { deadline: "1h" });
const approval = human("approval", { role: "approver", protects: [draft.output, panel.output], deadline: "48h" });
const lock = agent("lock", { session: researcher, requires: [approval.receipt], reads: [draft.output], deadline: "15m" });
const measure = agent("measure", {
  session: researcher, requires: [approval.receipt], reads: [draft.output], result: Measured, deadline: "6h",
});
const receipt = activity("receipt", { reads: [measure.output.channel], run: readReceipt, deadline: "10m" });

flow(
  loop([draft, panel], {
    until: not(panel.output.hasBlockingFindings),
    max: 3,
    exhausted: decide({ deadline: "24h" }),
  }),
  approval,
  branch(approval.passed, { yes: lock, no: back(draft, { max: 2, exhausted: abort() }) }),
  measure,
  receipt,
  branch(receipt.output.ok, { yes: end(), no: decide({ deadline: "24h" }) }),
);
```

`loop`, `branch`, `back`, `requires` and `panel.output` build plan objects; they do not run code against a future
result. `loop` repeats its body until its condition holds or its limit is reached; `back` transfers control to an
earlier node, and the flow continues from there as it did the first time. Both examples in this document become
compilable fixtures in the build plan, and the verifier must accept them before this syntax is the public API.

**Code where it decides.** A **decision** is pure, replayable code over declared, immutable inputs: it declares its
inputs, outputs, the outcomes it may return and its deadline, and those outcomes are what the verifier reasons about.
Anything that reaches outside the run is an **activity**: a checker, a model such as Jev, a request to a person, a
receipt read, git. An activity gets a durable invocation id and an input fingerprint, its receipt or failure becomes a
fact, and its uncertain outcome is reconciled, never blindly re-run. A model deciding is therefore an activity whose
recorded answer feeds a decision, even where the authoring API writes the two as one; retrying it never silently swaps
one answer for another.

**Authoring and running.** The project compiles its workflow to a portable plan with `seatd workflow build`, which
ships its own compiler and SDK, so nothing else needs installing. `check` inspects a built plan without executing
project code. Compiling, testing and loading a commit run that code as the user who asked; it is trusted as that
user's own code. A loaded plan is pinned with the exact artifacts of its decision nodes and activities, and they run
in supervised hosts with deadlines: a host that crashes or hangs fails that call alone, under bounded retry, and a
coordinator-owned intervention is always available. A run migrates to a new plan only at a quiescent boundary, with
validated transformations of its facts, counters and gate receipts.

**Many at once.** Any number of workflows and runs side by side, each run owning its sessions; resources are admitted
as bundles, acquired in one order, and scheduled fairly across runs.

## Acceptance, gates and joins

An attempt's result moves through `reported → awaiting-verification or awaiting-decision → accepted`. A gate passes
only with a positive receipt bound to the exact fact versions it protects: a valid role submitting `approved: false` is
a recorded verdict, and nothing reaches `lock` without the receipt `lock.requires`.

Results inside a fork stay scoped to their branch until the join commits. An `any` join elects its winner among
accepted members and publishes the winner's outputs in the same transaction, then cancels the rest; nothing
downstream can react to a loser. An `all` join publishes when every member is accepted. A join also has explicit
outcomes for a member's failure, cancellation or replacement and for an operator's resolution: a decision may supply a
validated substitute result or send the run another way, but it never satisfies a missing output by leaving it out.

## The verifier

The verifier runs on the plan:

- **Loops.** Every cycle (repeats, corrections, verifier chains, escalation) is bounded, with an exhaustion target.
- **Outputs.** Every value a node reads is guaranteed on every path that reaches it, across choices, forks, joins and
  iterations.
- **Gates.** Every path to a protected node passes a positive receipt for the right input versions.
- **Concurrency.** Reachable sets of concurrent activations never need one session at once; join members cannot be
  left out by an upstream choice.
- **Stalls.** Every wait has an observable producer or a bounded recovery path, and every unattended wait has a
  deadline.
- **Demand and prerequisites.** The most sessions, fleet slots and escalations a run can need at once; every session's
  template, adapter and required interfaces and actions; every gate's role; every checker present at the commit.
- **Counterexamples.** A violation comes with a trace: draft, review, revise, review, approval rejected, lock reached.

The verifier says what it proved, what the cases tested and what it assumed about the outside world. It cannot prove
an external agent will make progress; it proves a lack of progress cannot strand a run silently.

## Escalation

`decide()` opens a case: a durable id, the frozen decision and the answers it permits, and a deadline. A session from a
declared pool answers it, and its reply is accepted through the same causal chain as any result, checked against the
case. Since no fixed pool can cover unlimited concurrent runs, a case can always be resolved by the host or a trusted
role with `seatd workflow resolve`.

## Testing a workflow

`seatd workflow test` runs the plan against recorded session journals with a simulator, without the daemon: cases give
a starting state, the facts that arrive, and the effects expected. Replay runs recorded decisions through the pinned
plan and an edited one and lists every decision that changes, without executing activities against the outside world.
Where the edited plan reaches an activity with no recorded receipt for its exact inputs, replay stops and reports an
unknown outcome there; it never reuses a receipt recorded for different inputs.

## Example: closing 005 while 006 is brainstormed

```ts
const measure = agent("measure", { session: researcher, result: Measured, deadline: "6h" });
const receipt = activity("receipt", { reads: [measure.output.channel], run: readReceipt, deadline: "10m" });
const wrapup = agent("wrapup", { session: researcher, result: Closeout, deadline: "1h" });
const brainstorm = agent("brainstorm", { session: brainstormer, result: Ideas, deadline: "2h" });
const questions = decision("questions", { reads: [wrapup.output.questions], outcomes: ["none", "open"], run: hasOpen });
const answer = human("answer", {
  role: "researcher-lead",
  reads: [wrapup.output.questions],
  result: Answers,
  deadline: "24h",
});
const draft = agent("draft", {
  session: researcher,
  reads: [brainstorm.output.ideas, answer.output.or(none)],
  deadline: "1h",
});

flow(
  measure,
  receipt,
  branch(receipt.output.ok, { yes: all(wrapup, brainstorm), no: abort("the measurement failed its receipt") }),
  questions,
  branch(questions.outcome.is("open"), { yes: answer, no: skip() }),
  draft,
  end(),
);
```

The researcher's turn ends with `measure`'s result naming the panel's channel; the driver ties that reply to the brief
the coordinator sent and checks its sealed contributors. The receipt activity reads the channel. `wrapup` and
`brainstorm` run at once in two sessions, and agy's subagents in the brainstorm session appear as `task@1` facts that
the workflow and, if it watches, Desktop both see. When both results are accepted the join publishes them; an open
question goes to a person before `draft` runs, and `draft` runs exactly once either way.

## Campaign and the research project

A campaign's stages fit the same plan, with landing gated by a receipt binding the candidate commit, the base, the
checked tree and the check's identity. The research project's loop engine goes away; its MCP tools become a client of
`seatd workflow`, and its framing approval becomes a gate receipt.

# Part 4: Build plan

The sequence below describes the design dependencies, not release boundaries. Where a step replaces
a path, its check must prove the old path is gone. See the [recorded example tests](../apps/workflows/e2e/recorded-examples.e2e.test.ts)
and [managed workflow test](../apps/workflows/e2e/managed-workflow.e2e.test.ts) for the executable checks.

1. **Interaction identity on the existing bridges**, without replacing them. Its first deliverable is the trace
   specification: identities, evidence, statuses and transitions, including mixed-input turns, steers, a replacement
   that fails and rolls back, and input carried into a later turn. Then the agy path is instrumented against it (agy
   exercises every case; Claude native and Codex stay as compatibility controls): a dispatched brief, a concurrent
   self-started turn, a prompt, a final reply assembled from the turn's output, and a replacement, each attributed
   correctly on the real bridge. *Built: [pipe-interaction-identity.md](pipe-interaction-identity.md).*
2. **The v2 stream and journal**: the envelope, lossless line framing per descriptor with the quiet-period flush, the
   stdio contract, process facts with each platform's coverage, catalogs and revisions, the identity mapping, the three
   reads, capture health and sealing, discoverability after exit, v1 untouched. *Check:* late subscription, restart, a
   torn tail, a full disk, slow readers and explicit loss. *See [capture and coverage](pipe-stream-v2.md), `packages/protocol/src/pipe-stream-v2.ts`,
   `packages/protocol/src/pipe-line-framer.ts`, and `apps/pipe/src/stream-v2/`.*
3. **Actions and managed launch**: the two-way socket, capabilities from the owner's claim, the action ledger across
   both routes, the ordered queue with control classes, managed first input, managed launch, the typed action path,
   the three drain barriers, lineage, retirement. *Check:* daemon death at every boundary, a program that says nothing
   until commanded, and one that asks permission while ordinary input is pending. The launcher shares one
   ledger across its action socket and existing daemon relay. [Managed launch, lineage and retirement](managed-pipes.md)
   are capability-gated daemon operations. *Receiver and launch contracts:
   `packages/protocol/src/pipe-actions.ts` and [apps/pipe/src/actions-v2/README.md](../apps/pipe/src/actions-v2/README.md).*
4. **A thin vertical slice**: a minimal coordinator with durable ingress, one real workflow on the agy driver, one
   checker activity, one gate, bounded retry, durable decisions and effects, and no reporting call from the worker.
   *Check:* coordinator death at every boundary, ending in the same accepted results.
5. **The plan format, verifier and simulator** in full, with `seatd workflow build` and `check`. *Check:* both examples
   as compilable fixtures run entirely against recorded journals, and every verifier rule refuses a case built to
   break it.
6. **Parallelism, joins with scoped outputs, capacity reservation and archiving, fair scheduling and escalation.**
   *Check:* runs competing for the same resources, and recovery during verification and cancellation.
7. **Adapters and translators generalized**: drivers and observers extracted from the `agy` and Codex bridges by
   responsibility, declarative and executable adapters, interfaces with trace conformance, the `desktop`, `acp`,
   `filter` and `passthrough` translators, fleet metering as its own consumer. The
   [launch contract](pipe-adapters-v2.md) describes where each adapter runs. A native stream keeps its
   envelopes; AGY's interaction records feed the Desktop translator. Verify the installed route as well
   as the explicit adapter command: the protocol corpus, live check and packaged Stop scenarios prove
   different things.
8. **The research loop** runs in observation mode beside its current engine, comparing decisions and receipts without
   duplicating effects; one run cuts over with a way back; then the old engine and interop pull request #36 go.
   Campaign follows. The [research package](../integrations/research/README.md) and
   [Campaign package](../integrations/campaign/README.md) provide reversible source migrations and isolated
   rehearsals. Deployment to a running project and retirement of its old owner are distinct from installing seatd.

## Open questions

- **Archives for replay.** Finished runs go [after 7 days](architecture.md#workflow-coordinator) and journals
  [by their share of the disk](pipe-stream-v2.md#files-and-disk). Whether either is archived first, for replay.
- **Interface governance.** How a community interface becomes a core one, and how a major version retires.
