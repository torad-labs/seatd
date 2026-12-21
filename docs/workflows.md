# Workflows: seatd as the coordinator

Status: design. Nothing here is built yet.

A workflow is a project's description of how its agent sessions move work forward: which step runs after which,
who runs it, what has to be true before it starts, and where a person decides. The project keeps it in its own
repository, next to its code, the way it keeps a CI file. seatd loads it and runs it. One part of the daemon, the
coordinator, keeps each run of a workflow as a graph, finds which steps are ready, and acts: it starts a session,
hands it a task, wakes it, signals a channel, or asks a new session to decide what the workflow does not.

This replaces per-project engines that watch files, poll seat status and push messages from outside. Those check a
seat and then act on it, and the seat can change in between. Inside seatd the coordinator acts through the same
services that own seats, delivery and tasks, with the same checks.

## Where it sits

The coordinator is a compiled extension, `workflows-v1`, beside `fleet-v1` and `task-signals-v1`. It is off unless
the capability is enabled. Responsibilities split this way:

- **Workflows** own the graph: which nodes exist, which are ready, the gates, the facts, deadlines, pending
  decisions and the decision log.
- **Fleet** owns execution: each attempt's claim, dispatch receipt, budget and verification record. Fleet
  dependencies are not used; readiness is the workflow's.
- **The seat service, messaging and channels** carry out actions with their own rules unchanged.

Fleet supervision never starts or interrupts a process or resubmits a brief. The coordinator starts sessions and
sends briefs, but only what a loaded workflow names, and only for sessions it owns (see Sessions).

Extensions cannot import one another, even for types (`.dependency-cruiser.mjs`), and fleet exposes verbs, not a
service another feature can call. So the coordinator reaches fleet and the turn queue through narrow ports that
composition wires, next to the fleet observer in `composition/daemon-supervision.ts`:

- a fleet command port: assign, dispatch, verify, fail, retry, cancel, archive, with the same authorization, budget
  and admission checks the verbs apply;
- a fleet reading port: read a task and its attempt from the ledger;
- a turn-queue port: enter a message by ID and read its answer;
- the seat service's launch and stop, and the channels service's signal.

While the daemon quiesces, the coordinator accepts no new effects.

## A reconciler, not an event bus

The coordinator does not rely on seeing every event. The daemon's observations are partly volatile: the seat
registry is in memory, the fleet feed keeps a 128-change window and carries only `seq`, `kind`, `id` and `at`,
channel signals coalesce in memory, and task signals keep a 64-event window. A crash between an observation and the
decision it should lead to would lose it.

So observations are hints. Each one names a run (or a session a run owns), and the coordinator reconciles that run:
it reads what actually happened from the durable stores, compares it with the run's graph, and decides.

| Hint | Comes from | What reconciliation reads |
| --- | --- | --- |
| A seat changed phase or was removed | Seat facts, `features/seats/seat-facts.port.ts` | The session's recorded episode against the seat registry |
| An activity reading (`working`, `idle`, `waiting`, `dead`, `unknown`) | `StatusReadingsPort.noted`, handed to the coordinator as well as the fleet observer | The current reading; readings arrive every few seconds and are not decisions |
| A fleet change | The fleet feed | The task and attempt in the fleet ledger, including any dependents fleet released |
| A delivery answer | The outbox (`confirmed`, `unverifiable`, `failed`) and the turn inbox (its own answers), committed separately | The stored delivery row or inbox answer for the effect's message ID |
| A seat recorded `done` | The `done` feature | `seat_results` by episode |
| A channel signal | `features/channels/channels.service.ts` | Nothing durable: a signal only prompts reconciliation |
| A project fact | New verb, `workflowFact` | The fact as stored in the run |
| A deadline | One clock-port timer per run, for its nearest persisted deadline | The run's deadlines |
| Daemon start | Recovery | Every unfinished run |

Task signals are not used for progress. Fleet is authoritative for task transitions; a project that enables task
signals can still read them, but no workflow waits on one.

Raw terminal output never reaches the coordinator.

## Workflows are project files

A workflow lives at `.seatd/workflows/<name>.ts` in the project's repository, one file per loop. A project can keep
several: a deep loop and a fast loop, say, or a research loop and a release loop.

The file is TypeScript, written against the `@seatd/workflow` package, and its default export is data. Conditions
come from a fixed vocabulary, so every one can be read and checked. The project type-checks its workflows with
`tsc --noEmit` in its own CI.

The daemon loads no code and opens no repository. Loading goes through the CLI:

```
seatd workflow load <repo> <name> [--commit REV]
```

The CLI reads the file at the commit (`HEAD` by default) from the repository's object store and evaluates it with
Bun to produce JSON. That is running the project's own code, as its CI does, so it happens in the CLI under the
caller's account, never in the daemon. A project can also commit the compiled JSON and load that. The CLI runs the
verifier and the cases, then sends the JSON to the daemon. The daemon runs the verifier again and stores the
definition by the hash of its JSON, with subgraphs expanded, in a lazily opened sidecar, `workflows.sqlite`, as
attempt leases keep theirs.

**A run is pinned to the definition it started with.** Loading a new version affects new runs only. Moving a
running run to a new version is an explicit `seatd workflow migrate`, which the verifier checks against the run's
current state (no active node removed, no fact retyped). Every decision is logged with the definition hash.

Definitions, facts, action lists and decision packets are bounded so they fit the wire: a frame is at most 262,144
bytes and a stamped message 65,536. Larger material is passed by reference: a path, a commit, a channel.

### The language

A workflow has nodes, edges, facts and gates.

- A **node** is a piece of work: draft a protocol, run a review, wrap up an experiment. It names the session that
  runs it, what facts it reads and writes, and its deadline.
- An **edge** moves the run from one node to the next when a condition holds. Edges leaving a node are exclusive
  choices by default: the first whose condition holds, in the order written. A `fork` starts several nodes at once.
  A `join` waits for all its inputs, or any of them.
- A **back-edge** returns to an earlier node and must say how many times: `{ back: true, max: 3, exhausted: "gate"
  }`. Its counter is stored in the run. When it runs out, the run goes to the named node, typically a gate.
- A **fact** is a named, typed value. Every fact belongs to the node activation that wrote it (below), so a
  revision's protocol never satisfies the next review's precondition by being left over from the last.
- A **gate** is a node someone outside the run decides: a person, or a panel of sessions joined into one result.

```ts
import { workflow, session, review, human, when } from "@seatd/workflow";

export default workflow("research-deep", {
  facts: {
    protocol: "ref",
    blocking: "count",
    approval: "boolean",
    receipt: { ok: "boolean", channel: "string" },
  },
  nodes: {
    draft: { run: session("researcher"), writes: ["protocol"] },
    review: { run: review(["astra", "carbon"]), reads: ["protocol"], writes: ["blocking"] },
    revise: { run: session("researcher"), reads: ["blocking"], writes: ["protocol"] },
    approval: { run: human("marcos"), reads: ["protocol"], writes: ["approval"] },
    lock: { run: session("researcher"), reads: ["approval"] },
    measure: { run: session("researcher"), writes: ["receipt"], deadline: "6h" },
  },
  edges: [
    ["draft", "review"],
    ["review", "approval", when("blocking", "==", 0)],
    ["review", "revise", when("blocking", ">", 0)],
    ["revise", "review", { back: true, max: 3, exhausted: "approval" }],
    ["approval", "lock", when("approval", "==", true)],
    ["lock", "measure"],
  ],
  require: [{ path: "lock", through: "approval" }],
});
```

`session(name)` is a session the run owns. Its launch (program, model, working directory) is a seat declaration,
data as today, never workflow code. `review([...])` starts one session per member as separate activations and joins
their results into the node's facts with a declared rule (all must pass, say). `human(name)` waits for a fact posted
by a principal the workflow trusts for that gate (see Authority).

The condition vocabulary is small on purpose: compare a fact with a value, test a node's outcome, combine with
`all`, `any` and `not`. A loop that needs more is a reason to add to the vocabulary in seatd, with its own tests.

A deep loop and a fast loop are two files in the same language. The fast one might be `draft → measure → read`
with no review and no gate. A workflow can include another as a subgraph.

## The verifier

The verifier is the workflow's compiler. It runs in the CLI on `load` and in the daemon on receipt; a workflow that
fails it is never stored. It checks:

1. **References.** Every node, fact, session and gate an edge or condition names exists, with the right type.
2. **Structure.** Removing the declared back-edges leaves the graph acyclic. Every back-edge has a `max` and an
   exhaustion target. Every node is reachable from the start and can reach an end.
3. **Choices.** Exclusive edges leaving a node are ordered, and the verifier reports a choice whose conditions can
   all be false at once (a missing case) or where a later edge can never fire. Parallel starts are written as
   `fork` and never mistaken for a choice.
4. **Required paths.** Every `require` holds on every path, back-edges and exhaustion targets included: no path
   reaches `lock` without passing `approval`. The coordinator enforces the same rule again when it executes, for
   every decider (see Deciding).
5. **Progress diagnostics.** A back-edge whose loop writes none of the facts its exit reads, and a node whose
   written facts nothing reads, are reported. They are diagnostics, not proofs: a loop can legitimately end on an
   outside fact, and a node can matter for what it does outside the run.
6. **Decision points.** The verifier lists every outcome a node can report that no edge handles. Those are where
   the run will stop and ask (see Escalation), and the list shows them in advance.

## Runs, activations and sessions

A run is one instance of a pinned definition, started with `seatd workflow start <project> <name> [--facts JSON]`.
A `run.started` step makes its start nodes ready.

Each time a node becomes ready it gets an **activation**: an opaque ID, the node, the back-edge counter that led
there, and its own facts. An activation that runs in a session becomes one fleet task when it is ready, never
before:

- The fleet task ID is compact and opaque (fleet IDs are at most 64 restricted characters); the run keeps the
  mapping.
- The task has no fleet dependencies. Readiness, joins, `any`, gates and back-edges are all the workflow's.
- A correction within one activation (a failed check, a rejected report) is a fleet retry of the same task. A
  later visit through a back-edge is a new activation and a new task.
- Fleet keeps 64 visible tasks and one active task per worker generation. The coordinator archives an
  activation's task once the run has taken its result, and queues ready activations until both their session and a
  fleet slot are free.

**Sessions.** A run owns its sessions exclusively: no two runs drive the same declared seat. When the coordinator
launches a session it records the episode the launch returned, and every later effect on that session (assign,
dispatch, wake, stop) checks that episode is still the live run of that seat in the same step that carries it out,
as `done` checks its run before it stops one. A replacement under the same name is never adopted by name: the run
sees its session ended and decides (start again, or ask). When a launch is refused for capacity, the coordinator
waits for a slot (`waitCapacity`) instead of escalating.

**Authority.** Every write to a run says who made it, and the run accepts it only from that writer:

- Facts a node writes come from the session running its current activation, checked by that seat's token and its
  recorded episode, and only for the facts the node declares.
- A gate's fact comes from the principal the workflow names for it: the host, or a configured role. seatd
  authenticates principals, not people, so `human("marcos")` means the role or host connection Marcos uses.
- Starting facts come from the caller of `start`.
- An escalation's answer comes from the session started for that case (see Escalation).

**Finishing a node.** A node's activation is done when fleet has its report and every fact it declares has been
posted by its session. Fleet allows `verify` only from `reported`, so the coordinator waits for both, in either
order, and then verifies the task. A node whose result needs a program run (tests, a check) puts a verifier node
after it that reads the reported, unverified result; the daemon runs no programs, so the check runs in that
session or in the CLI, and the verifier node reports its evidence.

## Deciding

Reconciliation asks the decider one question: given what changed and the run's state, what now? It answers with
one of:

- `actions`: a list of effects (below);
- `wait`: nothing to do until something else changes, the common answer to an activity reading or a launch phase;
- `ignore`: the observation does not concern the run;
- `needsDecision`: a node reported an outcome no edge handles, a session ended mid-activation, or a back-edge ran
  out with no target. Only this starts an escalation.

**Rules, now.** The workflow's edges and conditions are the decider. They are pure: they read the run's state and
return an answer, with no clock, file or network.

**A model, later.** A model such as Jev can fill the same slot and give the same kinds of answer. Every decision is
logged with the definition hash and exactly what the decider was given, so a model has real cases to learn from and
be checked against.

**Every answer is checked before it runs.** The actions must be in the allowed set, must apply to the run state the
decider saw (if the run changed, it reconciles again), and must keep every `require` true. A decider cannot set a
gate's fact, verify a node whose facts are missing, or move a run past a gate.

### Effects

Each effect has a durable identity: run, activation, decision and the effect's position in it. Its arguments are
stored with its intent before it is carried out, so after a restart the coordinator knows what it meant to do.

| Effect | Carried out by | Its result |
| --- | --- | --- |
| `launch` a session | The seat service, from the declaration | The episode, or a refusal (capacity, undeclared) |
| `assign`, `dispatch` an activation | The fleet command port | The task and its outbox receipt, or a refusal (budget, occupied worker) |
| `wake` a session | The turn-queue port, by message ID | The inbox answer for that ID |
| `verify`, `fail`, `retry`, `archive` | The fleet command port | The ledger row |
| `signal` a channel | The channels service | None needed: a signal is a hint |
| `stop` a session | The kill path, checked against the recorded episode | The seat's phase |
| `notify` | A wake to a configured session, or a channel | As `wake` |

Every effect returns `succeeded`, `refused` or `uncertain` with its identity, and the coordinator records it. A
refusal is an answer the rules can handle, and a capacity refusal waits for a slot. An uncertain result is
reconciled, never repeated: fleet dispatch reads its existing receipt by its own key, the turn queue answers a
repeated message ID with its first answer, and a launch is checked against the seat registry. Delivery is evidence
that a brief arrived, not that the work ran: a turn the inbox calls `entered` can still come back to the box, and a
node is finished only by its report and facts.

## Escalation

When the decider answers `needsDecision`, the coordinator opens a case.

1. **The case** gets a durable ID, the activations it concerns and their state at that moment, a deadline, and an
   outcome when it closes. Those activations pause; the rest of the run goes on.
2. **A session** is launched for the case from the workflow's `escalate` declaration, with a packet: the case, the
   run's graph around it, what the rules could not decide, and the allowed answers. It must be a terminal seat,
   since `done` refuses pipe and isolated seats.
3. **The answer is the session's `done` result.** A `done` result is recorded durably by episode, up to 65,536
   bytes, before the run stops, so the answer and the end of the session are one step. The coordinator reads it from
   `seat_results`, checks it as it checks any decider's answer, and checks it against the case: an answer to a case
   that has since closed, or about activations that have moved on, is refused.
4. **Its own events go to the case.** Phase changes, readings and the session's end are reconciled against the
   case, never through the run's rules, so an escalation cannot set off another.
5. **No answer.** If the session ends without a usable result or the deadline passes, the case is escalated once
   more. If that fails too, the case closes as `unanswered`, its activations stay paused, and the coordinator
   notifies the workflow's `notify` target. A paused activation resumes only when a principal with authority over
   the run posts a decision.

Escalations that keep recurring for the same node and outcome are where the workflow needs a rule. The decision log
shows them.

## Restart

The sidecar holds everything the coordinator needs to resume: definitions, runs, activations, facts with their
writers, deadlines as absolute times, cases, and every effect's intent and result. On start the coordinator
reconciles each unfinished run against the durable stores: episodes in the seat registry and declarations, `done`
results, outbox rows and inbox answers, and the fleet ledger. An effect recorded as intended with no result is
reconciled as uncertain. Volatile hints lost in the crash cost nothing, since every run is reconciled anyway.

## Testing a workflow

`seatd workflow test <repo> <name>` runs in the CLI, without the daemon:

- **Cases.** Files under `.seatd/workflows/<name>.cases/`, each a starting state, a sequence of changes and the
  answers expected. They are the workflow's unit tests.
- **Replay.** Recorded reconciliations from the daemon's log, with the effect results and external decisions they
  saw, run through the pinned definition and the edited one, listing every decision that changes.

`load` runs the verifier and the cases before sending anything to the daemon.

## Example: closing 005 while 006 is brainstormed

The research project's loop. Experiment 005 is measuring; its challenge panel runs in its own seat.

```ts
nodes: {
  measure: { run: session("researcher"), writes: ["receipt"] },
  wrapup: { run: session("researcher"), reads: ["receipt"], writes: ["closeout", "questions"] },
  brainstorm: { run: session("brainstorm"), reads: ["receipt"], writes: ["ideas"] },
  draft: { run: session("researcher"), reads: ["ideas", "questions"], writes: ["protocol"] },
},
edges: [
  ["measure", fork("wrapup", "brainstorm"), when("receipt.ok", "==", true)],
  [join("wrapup", "brainstorm"), "draft"],
],
```

1. The panel's supervisor publishes its receipt. The researcher session, running `measure`'s activation, posts
   `receipt` with `ok: true` and the channel, then reports. The coordinator verifies `measure`.
2. The fork makes two activations ready. `wrapup` runs in `researcher`, which this run owns and which is idle, so
   it is assigned and dispatched there. `brainstorm` needs a new session, so the coordinator launches it, records
   its episode, assigns and dispatches.
3. Both run at once. `draft` waits on the join.
4. `brainstorm` posts `ideas` and reports, and is verified. `wrapup` reports an outcome no edge handles: the
   closeout raises a question the protocol cannot answer. That is `needsDecision`. A case opens and pauses `wrapup`;
   the escalation session reads the packet and ends with `done`, answering: verify the closeout, and carry the
   question to 006 as a `questions` fact. The coordinator checks the answer against the case and applies it.
5. The join is satisfied, so `draft` is dispatched to `researcher` with the ideas and the question.

## Campaign as a second user

A campaign's stages fit the same language: `hand` opens activations; each `item` is an activation with its
session; `finish` is a node after a join on every item. A graph can require that verification comes before
landing, but not that the verification applies to the current tree with the base merged in. That evidence stays
with a trusted CLI or worker: it binds the result to the exact candidate commit and base, the daemon stores it as a
fact, and the landing node rechecks it against the candidate when it runs. Moving campaign over is separate work,
after the research loop runs on this.

## What changes for the research project

The research loop's own engine, outbox, delivery checks and take-backs go away. What stays is the research: the
workflow files and their cases, the facts the project posts (receipts, gates, approvals), and the MCP tools, which
become a thin client of `seatd workflow` (show, test, load, start, fact). The framing approval in a committed
`approval.json` becomes a gate fact the project posts as the approving principal when the file changes.

## Open questions

- **Review joins.** How a review's members' results merge into one fact: all pass, a count of blocking findings,
  or a gate that a person resolves when they disagree.
- **Run lifetime.** When a finished run's activations, facts and decision log are archived, and how long replay
  keeps them.
