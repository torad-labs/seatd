# Workflows: seatd as the coordinator

Status: design. Nothing here is built yet.

A workflow is a project's description of how its agent sessions move work forward: which step runs after which,
who runs it, what has to be true before it starts, and where a person decides. The project keeps it in its own
repository, next to its code, the way it keeps a CI file. seatd runs it. A seatd component, the coordinator, keeps
each run of a workflow as a graph, finds which steps are ready, and acts: it starts a session, hands it a task,
wakes it, or asks a new session to decide what the workflow does not.

This replaces per-project engines that each watch files, poll seat status and push messages their own way. There
is one coordinator for every project on the machine, and it acts only through verbs that already fence what they
touch inside the daemon.

## Where it runs

The coordinator is `seatd-workflows`, a separate program that ships with seatd and runs beside the daemon, as
`seatd-web` does: its own systemd unit and launchd plist, connected to `seatd.sock` with the host token. It is a
client of wire protocol 1, not part of `seatd-daemon`. Its own CLI commands (`seatd workflow ...`) reach it on
`workflows.sock` under the seatd root, with the same permissions as `seatd.sock`.

That keeps the daemon what `CLAUDE.md` says it is, a session server that other programs drive, and it costs the
coordinator nothing: the races an outside engine fears are already closed inside the daemon, in the verbs it would
call.

- `fleet dispatch` checks the assignment, the running episode and the budget before it enqueues, and stores the
  brief and its receipt in the outbox under its own key.
- `sendMessage` with a work id pins the message to a live run, so it can reach no other.
- `done` records a seat's result by episode before anything stops, and acts only on the run its token belongs to.
- `start` launches a declared seat; `wait --capacity` waits for a slot without polling.
- `subscribe --all` and `fleet watch --follow` stream seat events, activity and task changes.

Running outside the daemon also means the coordinator can read a project's committed files and the fleet's check
evidence the way the CLI already does, without the daemon opening a repository. It keeps its own state in
`workflows.sqlite` under the seatd root. Nothing in the daemon changes, except where Open questions says so.

Responsibilities split this way:

- **The coordinator** owns the graph: which nodes exist, which are ready, gates, facts, deadlines, pending
  decisions and the decision log.
- **Fleet** owns execution: each activation's claim, dispatch receipt, budget and verification record. Fleet
  dependencies are not used; readiness is the coordinator's.
- **The daemon** carries out every effect with its own rules unchanged.

## A reconciler

The coordinator never depends on seeing every event. Streams reset (a `fleet watch` cursor from another daemon
lifetime resets, and its window holds 128 changes), channel signals coalesce, and either program can restart. So
an observation is a hint that names a run, or a session a run owns, and the coordinator reconciles that run: it
reads what actually happened from the daemon's durable answers, compares it with the run's graph, and decides.

| Hint | Comes from | What reconciliation reads |
| --- | --- | --- |
| A seat spawned, exited or changed activity | `subscribe --all` | The session's recorded episode against `status`; activity is read, never acted on by itself |
| A task changed | `fleet watch --follow` | The task and its attempt with `fleet show` |
| A message was answered | The outbox | `deliveryStatus` for the effect's message |
| A seat recorded `done` | `subscribe --all` exit | `result` by episode |
| A project fact | `seatd workflow fact` (below) | The fact as stored in the run |
| A deadline | The coordinator's own clock | The run's persisted deadlines |
| Either program started | Recovery | Every unfinished run |

Task signals are not used: fleet is authoritative for task transitions, and task signals are host-enabled,
in-memory, and never to be written to SQLite.

## Workflows are project files

A workflow is a JSON file at `.seatd/workflows/<name>.json` in the project's repository, one file per loop: a deep
loop and a fast loop, say, or a research loop and a release loop. seatd reads JSON only. An installed seatd is a
compiled binary with no Bun on the host, and evaluating a project's code would run it with the caller's rights, so
the coordinator never executes anything from a repository.

Projects that want to write workflows in TypeScript can: seatd publishes a small builder package and a JSON
Schema, the project's own build turns `<name>.ts` into `<name>.json`, and both are committed, the way a lockfile
sits next to the manifest. The project type-checks the TypeScript with `tsc --noEmit` in its own CI.

```
seatd workflow check <repo> <name> [--commit REV]
seatd workflow load <repo> <name> [--commit REV]
```

`check` reads the JSON at the commit (`HEAD` by default) from the repository's object store, as `fleet changes`
does, and runs the verifier and the cases. `load` does the same and hands the definition to the coordinator, which
verifies it again and stores it by the hash of its JSON, with subgraphs expanded.

**A run is pinned to the definition it started with.** Loading a new version affects new runs only. Moving a
running run to a new version is an explicit `seatd workflow migrate`, which the verifier checks against the run's
current state (no active node removed, no fact retyped). Every decision is logged with the definition hash.

Definitions, facts, action lists and decision packets are bounded so they fit what carries them: a frame is at
most 262,144 bytes, a stamped message and a `done` result 65,536. Larger material is passed by reference: a path, a
commit, a channel.

### The language

A workflow has nodes, edges, facts and gates.

- A **node** is a piece of work: draft a protocol, run a review, wrap up an experiment. It names the session that
  runs it, what facts it reads and writes, its outcomes and its deadline.
- An **edge** moves the run from one node to the next when a condition holds. Edges leaving a node are exclusive
  choices by default: the first whose condition holds, in the order written, and the last may be `else`. A `fork`
  starts several nodes at once. A `join` waits for all its inputs, or any of them.
- A **back-edge** returns to an earlier node and says how many times: `{ back: true, max: 3, exhausted: "approval"
  }`. Its counter is stored in the run. When it runs out, the run goes to the named node, typically a gate.
- A **fact** is a named, typed value. Every fact belongs to the activation that wrote it (below), so a protocol
  from the last revision never satisfies the next review by being left over.
- A **gate** is a node someone outside the run decides: a person, or several sessions whose results are joined into
  one.

Shown here through the TypeScript builder; the JSON is the same structure.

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
    review: { run: review(["astra", "carbon"], { join: "all" }), reads: ["protocol"], writes: ["blocking"] },
    revise: { run: session("researcher"), reads: ["blocking"], writes: ["protocol"] },
    approval: { run: human("approver"), reads: ["protocol"], writes: ["approval"] },
    lock: { run: session("researcher"), reads: ["approval"] },
    measure: { run: session("researcher"), writes: ["receipt"], deadline: "6h" },
  },
  edges: [
    ["draft", "review"],
    ["review", "approval", when("blocking", "==", 0)],
    ["review", "revise", "else"],
    ["revise", "review", { back: true, max: 3, exhausted: "approval" }],
    ["approval", "lock", when("approval", "==", true)],
    ["approval", "draft", "else"],
    ["lock", "measure"],
  ],
  require: [{ path: "lock", through: "approval" }],
});
```

`session(name)` is a declared seat the run owns; how it launches (program, model, working directory) is its seat
declaration, as today. `review([...])` starts one session per member as separate activations and joins their
results into the node's facts by the declared rule. `human(role)` waits for a fact posted by that role (see
Authority).

The condition vocabulary is small on purpose: compare a fact with a value, test a node's outcome, combine with
`all`, `any` and `not`. A loop that needs more is a reason to add to the vocabulary in seatd, with its own tests.

A deep loop and a fast loop are two files in the same language. The fast one might be `draft → measure → read`
with no review and no gate. A workflow can include another as a subgraph.

## The verifier

The verifier is the workflow's compiler. It runs in `check` and `load`, and in the coordinator when it stores a
definition; a workflow that fails it is never stored. It checks:

1. **References.** Every node, fact, outcome and gate an edge or condition names exists with the right type, and
   every session name is a valid seat name. Whether the seat is declared is checked when a run starts, since
   declarations live in the daemon and can change.
2. **Structure.** Removing the declared back-edges leaves the graph acyclic. Every back-edge has a `max` and an
   exhaustion target. Every node is reachable from the start and can reach an end.
3. **Choices.** Every node's exclusive edges cover every outcome it declares (with `else` or explicitly), and no
   edge comes after one that always holds. Parallel starts are `fork`, never mistaken for a choice.
4. **Required paths.** Every `require` holds on every path, back-edges and exhaustion targets included: no path
   reaches `lock` without passing `approval`. The coordinator enforces the same rule again before every effect, for
   every decider (see Deciding).
5. **Sessions.** Two branches that can be active at once never need the same session at the same time, or they say
   that one waits for the other.
6. **Progress diagnostics.** A back-edge whose loop writes none of the facts its exit reads, and a node whose
   written facts nothing reads, are reported. They are diagnostics, not proofs: a loop can end on an outside fact,
   and a node can matter for what it does outside the run.
7. **Decision points.** Outcomes a node can report but that the workflow sends to `decide` (below) are listed, so
   where the run will stop and ask is known in advance.

## Runs, activations and sessions

A run is one instance of a pinned definition: `seatd workflow start <project> <name> [--facts JSON]`. Starting
checks that every session the run names is declared and free, and makes the start nodes ready.

Each time a node becomes ready it gets an **activation**: an opaque ID, the node, the back-edge counter that led
there, and its own facts. An activation that runs in a session becomes one fleet task when it is ready, never
before:

- The fleet task ID is compact and opaque (fleet IDs are at most 64 restricted characters); the run keeps the
  mapping.
- The task has no fleet dependencies. Readiness, joins, `any`, gates and back-edges are the coordinator's.
- A correction within one activation (a failed check, a rejected report) is a fleet retry of the same task. A
  later visit through a back-edge is a new activation and a new task.
- Fleet keeps 64 visible tasks and one active task per worker generation. The coordinator archives an
  activation's task once the run has taken its result, and queues ready activations until both their session and a
  fleet slot are free.

**Sessions.** A run owns its sessions exclusively: no two runs drive the same declared seat, and a run holds that
claim in `workflows.sqlite` until it ends. The coordinator launches a session with `start`, waiting for a slot with
`wait --capacity` when the daemon refuses for capacity, and records the episode it got. Every later effect names
that episode: fleet assign claims that live generation, `sendMessage` carries the activation's work id pinned to
that run, and a stop is `killEpisode` with the episode. If a different episode is running under the name, the session ended; the
run decides what follows (start it again, or ask), and never adopts the replacement by name.

**Authority.** Every write to a run says who made it, and the coordinator accepts it only from that writer. A caller
of `seatd workflow fact` presents its token; the coordinator opens a daemon connection with that token and asks
`whoami`, so the daemon says who it is.

- Facts a node writes are accepted only from the seat and episode running the node's current activation, and only
  the facts that node declares.
- A gate's fact is accepted only from the principal the workflow names: the host, or a configured role. seatd
  authenticates principals, not people, so `human("approver")` is the role the person uses.
- Starting facts come from the caller of `start`, which must be the host or a role.
- An escalation's answer comes only from the seat and episode started for that case.

**Finishing a node.** An activation is done when fleet has its report and every fact the node declares has been
posted, in either order. Fleet allows `verify` only from `reported`, so the coordinator waits for both, then verifies
the task. A node whose result needs a program run (tests, a check) puts a verifier node after it that reads the
reported, unverified result; the check runs in that session or with `fleet review --check`, and the verifier node
reports its evidence.

## Deciding

Reconciling a run asks the decider one question: given what changed and the run's state, what now? It answers with
one of:

- `actions`: a list of effects (below);
- `wait`: nothing to do until something else changes, the usual answer to an activity reading or a launch phase;
- `ignore`: the observation does not concern the run;
- `decide`: a choice the workflow leaves open. A node reported an outcome the workflow routes to `decide`, a
  session ended mid-activation, or a back-edge ran out with no target. Only this starts an escalation.

**Rules, now.** The workflow's edges and conditions are the decider. They are pure: they read the run's state and
return an answer, with no clock, file or network.

**A model, later.** A model such as Jev can fill the same slot and give the same kinds of answer. Every decision is
logged with the definition hash and what the decider was given, so a model has real cases to learn from and be
checked against.

**Every answer is checked before it runs.** The actions must be in the allowed set, must apply to the run state the
decider saw (if the run changed, it reconciles again), and must keep every `require` true. No decider can set a
gate's fact, verify an activation whose facts are missing, or move a run past a gate.

### Effects

Each effect has a durable identity: run, activation, decision and its position in the decision. Its arguments are
stored with its intent before it is carried out, so after a restart the coordinator knows what it meant to do.

| Effect | Carried out with | Its result |
| --- | --- | --- |
| `launch` a session | `start`, after `wait --capacity` if refused for capacity | The episode, or a refusal |
| `assign`, `dispatch` an activation | `fleet assign`, `fleet dispatch` | The task and its outbox receipt, or a refusal (budget, occupied worker) |
| `remind` a session | `sendMessage` with the activation's work id and an idempotency key | The delivery's state |
| `verify`, `fail`, `retry`, `archive` | The fleet verbs | The ledger row |
| `stop` a session | `killEpisode` naming the recorded episode | The seat's state |
| `notify` | `sendMessage` to a configured seat | The delivery's state |

Messages go through the outbox only. Not every seat takes turns through the turn inbox, and a turn-inbox message
clears the run's work id, which `done` checks; one path keeps both consistent.

Every effect ends `succeeded`, `refused` or `uncertain`, recorded with its identity. A refusal is an answer the
rules handle. An uncertain result is reconciled, never repeated: a repeated `fleet dispatch` reads its existing
receipt, a repeated idempotency key reads the first delivery, and a launch is checked against `status`. Delivery is
evidence that a brief arrived, not that the work ran; an activation is finished only by its report and its facts.

## Escalation

When the decider answers `decide`, the coordinator opens a case.

1. **The case** gets a durable ID, the activations it concerns and their state at that moment, a deadline, and an
   outcome when it closes. Those activations pause; the rest of the run goes on.
2. **A session** is started for the case from the workflow's `escalate` declaration, a terminal seat with its own
   case name, and is sent a packet with the case's work id: the case, the run's graph around it, what the rules left
   open, and the allowed answers.
3. **The answer is the session's `done` result**, naming the case's work id. `done` records the result by episode
   before the seat stops, and refuses when that work id is no longer the run's current work, so the answer and the
   end of the session are one step. The
   coordinator reads it with `result`, checks it as it checks any decider's answer, and checks it against the
   case: an answer to a case that has closed, or about activations that have moved on, is refused.
4. **Its own observations go to the case.** The escalation seat's spawn, activity and exit are reconciled against
   the case, never through the run's rules, so an escalation cannot start another.
5. **No answer.** If the session ends without a usable result or the deadline passes, the case is escalated once
   more. If that fails too, the case closes `unanswered`, its activations stay paused, and the coordinator notifies
   the workflow's `notify` target. They resume when a principal with authority over the run posts a decision.

Escalations that recur for the same node and outcome are where the workflow needs a rule; the decision log shows
them.

## Restart

`workflows.sqlite` holds what the coordinator needs to resume: definitions, runs, activations, facts with their
writers, session claims and episodes, deadlines as absolute times, cases, and every effect's intent and result.
When the coordinator starts, or reconnects after the daemon restarts, it reconciles every unfinished run against
the daemon's answers: `status` for episodes, `result` for `done`, `deliveryStatus` for messages, `fleet show` for
tasks. An effect recorded as intended with no result is reconciled as uncertain. Hints lost meanwhile cost nothing,
since every run is reconciled anyway.

## Testing a workflow

`seatd workflow test <repo> <name>` runs without the daemon or the coordinator:

- **Cases.** Files under `.seatd/workflows/<name>.cases/`, each a starting state, a sequence of changes and the
  answers expected. They are the workflow's unit tests.
- **Replay.** Recorded reconciliations from the decision log, with the effect results and outside decisions they
  saw, run through the pinned definition and the edited one, listing every decision that changes.

`check` and `load` run the verifier and the cases first.

## Example: closing 005 while 006 is brainstormed

The research project's loop. Experiment 005 is measuring; its challenge panel runs in its own seat.

```ts
nodes: {
  measure: { run: session("researcher"), writes: ["receipt"] },
  wrapup: {
    run: session("researcher"),
    reads: ["receipt"],
    writes: ["closeout", "questions"],
    outcomes: ["closed", "open-question"],
  },
  brainstorm: { run: session("brainstorm"), reads: ["receipt"], writes: ["ideas"] },
  draft: { run: session("researcher"), reads: ["ideas", "questions"], writes: ["protocol"] },
},
edges: [
  ["measure", fork("wrapup", "brainstorm"), when("receipt.ok", "==", true)],
  ["measure", "decide", "else"],
  ["wrapup", "decide", when(outcome("open-question"))],
  [join("wrapup", "brainstorm"), "draft"],
],
```

1. The panel's supervisor publishes its receipt. The researcher session, running `measure`'s activation, posts
   `receipt` with `ok: true` and the channel, then reports. The coordinator verifies `measure`.
2. The fork makes two activations ready. `wrapup` runs in `researcher`, which this run owns and which is idle, so it
   is assigned and dispatched there. `brainstorm` needs a new session: the coordinator starts it, records its
   episode, assigns and dispatches.
3. Both run at once. `draft` waits on the join.
4. `brainstorm` posts `ideas`, reports, and is verified. `wrapup` reports `open-question`: the closeout raises a
   question the protocol cannot answer, and the workflow sends that outcome to `decide`. A case opens and pauses
   `wrapup`; the escalation session reads the packet and ends with `done`, answering: verify the closeout, and carry
   the question to 006 as a `questions` fact. The coordinator checks the answer against the case and applies it.
5. The join is satisfied, so `draft` is dispatched to `researcher` with the ideas and the question.

## Campaign as a second user

A campaign's stages fit the same language: `hand` opens activations, each `item` is an activation with its
session, and `finish` is a node after a join on every item. A graph can require that verification comes before
landing, but not that it applies to the current tree with the base merged in. That evidence comes from `fleet
review --check` run against the exact candidate commit and base, bound to both, and the landing node rechecks it
against the candidate when it runs. Moving campaign over is separate work, after the research loop runs on this.

## What changes for the research project

Its own loop engine, outbox, delivery checks and take-backs go away. What stays is the research: the workflow files
and their cases, the facts it posts (receipts, gates, approvals), and its MCP tools, which become a thin client of
`seatd workflow` (show, test, load, start, fact). The framing approval in a committed `approval.json` becomes a
gate fact posted by the approving role.

## Open questions

- **A wake for the coordinator.** `subscribe --all` and `fleet watch --follow` cover seats and tasks. A project's
  own events (a supervisor's receipt) reach the coordinator as `seatd workflow fact`. If more sources turn up, the
  daemon could forward committed changes it already records, but nothing in this design needs a daemon change.
- **Review joins.** How a review's members' results merge into one fact: all pass, a count of blocking findings, or
  a gate a person resolves when they disagree.
- **Run lifetime.** When a finished run's activations, facts and decision log are archived, and how long replay
  keeps them.
