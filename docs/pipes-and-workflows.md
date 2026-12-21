# Pipes and workflows

Status: design and build plan. Step 1 of the plan is being built; nothing else here is built yet.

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
  server it left running are all visible even when the program never mentions them.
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
quiet period, so a prompt is never invisible, and on exit. Each frame carries text when its bytes are valid UTF-8 and
base64 when they are not. The invariant: concatenating a stream's output frames in order gives exactly the bytes the
program wrote.

A program with no adapter gets exactly this: its output, its processes, its exit. seatd adds no meaning it does not
know.

### Where the stream lives

Pipe Events v1 stays as it is, so its readers keep working; they refuse unknown kinds and sequence gaps
(`packages/protocol/src/pipe-events.ts`). The stream above is v2, on its own endpoint, and it is durable:

- Each frame is committed to the pipe's journal before it is published, with its sequence number; a torn tail after a
  crash is detected and cut at the last whole frame, and anything that could not be captured is a `gap` frame, never
  a silent hole.
- A new reader gets the current catalog and a snapshot of open entities (turns, prompts, tasks, processes), then
  every frame after it, from the journal. A reader that falls behind is cut off and resumes from its cursor; it never
  holds up the program or another reader. There is no fixed reader limit.
- A durable consumer (the coordinator) acknowledges its cursor, so the journal knows what it may discard.
- The launcher's end is a `closed` frame. A child's exit is not the launcher's end, and a launcher lost without
  `closed` is recovered by a durable recheck, not assumed.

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

The existing bridges already track much of this: `pipe-open-turn-admission` gives even anonymous stdin input an
identity, `pipe-open-turn-ledger` separates identified results from ordering, `acp-wakeup-state` attributes self-started
turns to no one, `codex-turn-completion` matches early and late completions to their actual turn, and the daemon's
`pipe-queue-session` tells started, absorbed, dropped and uncertain input apart. A turn's reply is assembled by the
driver from the turn's own output: ACP and Codex end a normal turn with an empty `result` string, so the result line
alone is not the reply.

### Evidence and authority

Seeing something is not the right to act on it. A transcript that looks like a subagent's can be shown on a dashboard,
but stopping that subagent needs evidence strong enough to identify it as a controllable entity (agy's subagent
bindings already distinguish three strengths of evidence, and only one permits cancellation). So every fact carries its
evidence (`protocol`, `transcript`, `process`, `inferred`), and every control action needs a capability bound to the
pipe's current generation, the entity, and the arguments it acts on. A question is answered through the question path,
a permission through the permission path, and a permission card is answered only for the exact call it shows.

### Interfaces

Catalogs stay open, and programs that share a concept share an **interface**: a versioned contract over facts,
actions and how they relate, not just field shapes. seatd owns the core interfaces and versions them with itself:

| Interface | What it promises |
| --- | --- |
| `process@1` | Processes start and exit with identity and parentage; output completeness; child exit versus launcher end. |
| `conversation@1` | Input is accepted, entered, absorbed, withdrawn or uncertain; it is tied to the turn it joined; each turn ends once, with its status and its assembled reply. |
| `prompt@1` | A prompt opens and closes; who may answer it; an answer is checked against the still-open request. Questions and permissions are distinct. |
| `task@1` | Something running beside the turns (a background task, a subagent run, a workflow run) with identity, owner, parent and lifecycle; stopping it is a separate optional capability. |
| `usage@1` | Quantity, unit, scope, cumulative or incremental, and how it was measured. |
| `drain@1` | Work admitted before a boundary can no longer get in the way of a named operation (Desktop's clear, a model switch, a session handover). |
| `progress@1` | A measurement: a step, a loss, a test count. |

An adapter implements the interfaces its program actually supports, and conformance is tested on whole traces: an
interrupt acknowledgement without evidence that the turn stopped does not conform. Anyone can publish more interfaces
under their own name (`torad/experiment@1`), without a seatd release. ACP is not the foundation of any of this: it is
one adapter (for programs that speak ACP) and one translator (for editors that do).

### Kinds of adapter

- **Built in**, shipped with `seatd-pipe`: `claude-stream` (Claude Code), `acp` (agy and any ACP agent), `codex`, and
  `jsonl` (one JSON object per line, named by a field the profile picks). `acp` and `codex` are extracted from today's
  translators by responsibility, not rewritten: those translators already perform the real handshakes, hidden setup
  turns, background-job turn ends and silent handoffs that a passive parser would get wrong.
- **Declarative**, as profile data reloaded on `SIGHUP`: framing, the catalog with each fact's rules (a regular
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
branches advance at once without invalidating one another. A decision is accepted in one SQLite transaction: it checks
the versions of the facts it read, records the event or decision it consumed, publishes accepted facts and edges,
creates activations and effect intents, and advances the stream cursor it consumed. Effects run after the transaction.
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
   since checking capacity only at assignment lets another client take the slot the verifier needs.
8. **Retirement that settles.** A stop for an episode that works under session containment and ends in a settled
   state, not merely an exit.

## Workflows react to facts

The coordinator reads each session's journal through the workflow's translator, which names the facts the workflow
hears; facts implementing `conversation@1` turn ends, `prompt@1` and failures, and process exits, always reach the
plan. A run never waits on a session to report correctly: it waits for the turn to end and decides from what came
back. A result is accepted only through its causal chain (the action the coordinator sent, the turn that input entered,
that turn's reply), never because it arrived last.

Fleet metering moves out of the Desktop path into its own consumer of validated turn, prompt and usage facts, keeping
its baselines, ownership rules and provenance, so a context-size reading is never billed as spend.

# Part 3: Workflows

## The plan

A workflow is `.seatd/workflows/<name>.ts` in the project. Its TypeScript constructs a plan: a typed graph of agents,
panels, gates, branches, bounded repeats, decision nodes and activities. TypeScript functions build and reuse
fragments, so a plan can be as sophisticated as the project needs, and the result is a finite object the verifier
analyzes.

```ts
const draft = agent("draft", { session: researcher, result: Draft, attempts: 2, deadline: "30m" });

const panel = parallel("review", [review(astra, draft.output), review(carbon, draft.output)]);

const approval = human("approval", { role: "approver", protects: [draft.output, panel.output], deadline: "48h" });

const receipt = activity("receipt", { reads: [measure.output.channel], run: readReceipt, deadline: "10m" });

flow(
  draft,
  panel,
  branch(panel.output.hasBlockingFindings, {
    yes: repeat(draft, { max: 3, exhausted: decide() }),
    no: approval,
  }),
  branch(approval.passed, {
    yes: lock.requires(approval.receipt),
    no: repeat(draft, { max: 2, exhausted: abort() }),
  }),
  measure,
  receipt,
  branch(receipt.output.ok, { yes: end(), no: decide() }),
);
```

`branch`, `repeat`, `requires` and `panel.output` build plan objects; they do not run code against a future result.

**Code where it decides.** A decision node runs code: it declares its inputs, its outputs, the outcomes it may return
and its deadline, and its implementation is a deterministic function, an external checker, a person or later a model
such as Jev. Its declared outcomes are what the verifier reasons about. An **activity** is an outside operation (read
a receipt, call a model, run git): it gets a durable invocation id and an input fingerprint, its receipt or failure
becomes a fact, and its uncertain outcome is reconciled, never blindly re-run.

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

An attempt's result moves through `reported → awaiting-verification or awaiting-decision → accepted`. Only acceptance
publishes its facts or satisfies a join. A gate passes only with a positive receipt bound to the exact fact versions it
protects: a valid role submitting `approved: false` is a recorded verdict, and nothing reaches `lock` without the
receipt `lock.requires`. An `any` join elects its winner in a transaction, after acceptance, before cancelling the
rest; an `all` join waits for every member's acceptance or decision.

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

## Example: closing 005 while 006 is brainstormed

```ts
const measure = agent("measure", { session: researcher, result: Measured });
const receipt = activity("receipt", { reads: [measure.output.channel], run: readReceipt });
const wrapup = agent("wrapup", { session: researcher, result: Closeout });
const brainstorm = agent("brainstorm", { session: brainstormer, result: Ideas });
const questions = decision("questions", { reads: [wrapup.output.questions], outcomes: ["none", "open"] });
const draft = agent("draft", { session: researcher, reads: [brainstorm.output.ideas, wrapup.output.questions] });

flow(
  measure,
  receipt,
  branch(receipt.output.ok, { yes: all(wrapup, brainstorm), no: decide() }),
  questions,
  branch(questions.outcome.is("open"), { yes: decide(), no: draft }),
  draft,
  end(),
);
```

The researcher's turn ends with `measure`'s result naming the panel's channel; the driver ties that reply to the brief
the coordinator sent. The receipt activity reads the channel. `wrapup` and `brainstorm` run at once in two sessions,
and agy's subagents in the brainstorm session appear as `task@1` facts that the workflow and, if it watches, Desktop
both see. When both results are accepted the join releases; an open question goes to a case before `draft` runs.

## Campaign and the research project

A campaign's stages fit the same plan, with landing gated by a receipt binding the candidate commit, the base, the
checked tree and the check's identity. The research project's loop engine goes away; its MCP tools become a client of
`seatd workflow`, and its framing approval becomes a gate receipt.

# Part 4: Build plan

Each step lands as pull requests that keep the tree working, with checks that prove what they claim; where a step
replaces a path, its check proves the old path is gone. The order tests the central premise first.

1. **Prove interaction identity** on the existing bridges without replacing them: a dispatched brief, a concurrent
   self-started turn, a prompt, a final reply assembled from the turn's output, and a replacement, each attributed
   correctly on the Claude, ACP and Codex paths. *Started as the Torad Campaign `seatd-interaction-identity`.*
2. **The v2 stream and journal**: the envelope, lossless line framing with the quiet-period flush, process facts,
   catalogs and snapshots, commit and torn-tail recovery, gaps, cursors, unlimited readers, v1 untouched. *Check:* late
   subscription, restart, a torn tail, slow readers and explicit loss.
3. **Actions and managed launch**: the two-way socket, capabilities, the ordered queue with control classes and
   barriers, outcomes, managed launch, the typed action path, cancellation reaching queued input, lineage, retirement.
   *Check:* daemon and coordinator death at every boundary.
4. **The plan format, verifier and simulator** together, with `seatd workflow build` and `check`. *Check:* both
   examples run entirely against recorded journals, and every verifier rule refuses a case built to break it.
5. **A minimal coordinator**: one session, one checker, one gate, bounded retry, durable decisions, recovery, and no
   reporting call from the worker.
6. **Parallelism, joins, capacity reservation, fair scheduling and escalation.** *Check:* runs competing for the same
   resources, and recovery during verification and cancellation.
7. **Adapters and translators generalized**: drivers and observers extracted from the ACP and Codex bridges by
   responsibility, declarative and executable adapters, interfaces with trace conformance, the `desktop`, `acp`,
   `filter` and `passthrough` translators, fleet metering as its own consumer. Desktop moves to the new path only after
   the live check and the scene tests from the ACP fixes in flight now pass on it, and the protocol corpus shows the
   same traffic.
8. **The research loop** runs in observation mode beside its current engine, comparing decisions and receipts without
   duplicating effects; one run cuts over with a way back; then the old engine and interop pull request #36 go.
   Campaign follows.

## Open questions

- **Run and journal lifetime.** When finished runs and pipe journals are archived, and how long replay keeps them.
- **Interface governance.** How a community interface becomes a core one, and how a major version retires.
