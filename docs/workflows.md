# Workflows: seatd as the coordinator

Status: design. Nothing here is built yet.

A workflow is a project's description of how its agent sessions move work forward: which step runs after which,
who runs it, what has to be true before it starts, and where a person decides. The project keeps it in its own
repository, next to its code, the way it keeps a CI file. seatd loads it and runs it. One part of the daemon, the
coordinator, takes every event seatd already observes about seats, turns and work, finds which steps a change makes
ready, and acts: it wakes a session, starts one, hands it a task, signals a channel, or asks a new session to decide
what the workflow does not.

This replaces per-project engines that watch files, poll seat status and push messages from outside. Those have to
check a seat, then act on it, and the seat can change in between. Inside seatd the coordinator decides with the
same state the turn queue and the seat registry keep, and delivery goes through seatd's own outbox.

## Where it sits

The coordinator is a compiled extension, `workflows-v1`, beside `fleet-v1` and `task-signals-v1`. It is off unless
the capability is enabled. It reads; the features it drives carry out its actions through their own services, so no
rule of theirs changes:

- the seat service still owns seat records and lifecycle;
- the messaging feature still owns delivery, receipts and the turn inbox;
- the fleet ledger still owns task claims, attempts, budgets and verification records;
- the channels feature still owns signals.

Fleet supervision never starts or interrupts a process or resubmits a brief. The coordinator does start sessions and
send briefs, but only the actions a loaded workflow names, and only for seats it started or a run was given.

## Events

Every event the coordinator handles already happens in the daemon. The coordinator is one more reader of each,
for all seats at once, as the fleet observer is; nothing subscribes per consumer. Some sources already hand their
changes to readers; for the others, composition gains a listener on the place the change is committed, the way
seat facts are published today.

| Event | Says | Where the daemon decides it now | Reader |
| --- | --- | --- | --- |
| `seat.entered` | A seat changed lifecycle phase (`spawning`, `live`, `killing`, `exitedAwaitingScope`, `settled`, `stuck`). | Seat facts, `features/seats/seat-facts.port.ts` | Exists: subscribe to all seats |
| `seat.removed` | A seat's record is gone. | Seat facts | Exists |
| `seat.activity` | An activity reading: `working`, `idle`, `waiting`, `dead`, `unknown`. | `StatusReadingsPort.noted` | Composition hands each reading to the fleet observer and the coordinator |
| `turn.receipt` | A message the coordinator sent reached a final receipt (`entered`, `settled`, `refused`, `cancelled`, `uncertain`, `handled-at-desk`, `unconfirmed`). | The messaging outbox and turn inbox (`messaging-outbox.service.ts`, `turn-inbox-endings.service.ts`) | New listener where the receipt is committed |
| `task.changed` | A fleet task changed state: `pending`, `assigned`, `working`, `blocked`, `reported`, `verified`, `failed`, `cancelled`. | The fleet feed (`extensions/fleet/fleet-feed.service.ts`) | Exists: the feed's changes |
| `seat.done` | A seat ended its own run with a recorded result. | The `done` feature, `seat_results` | New listener after the result is written |
| `channel.signaled` | A named channel was signaled. | `features/channels/channels.service.ts` | New listener on `signal` |
| `task.signal` | A task signal from an enabled seat (intervention, correction, completion, verifier pass or fail). | `extensions/task-signals/` | New listener on the extension's events |
| `fact.posted` | A project posted a named fact with a value to a run, for example "receipt landed" with its data. | New verb, `workflowFact` | New |
| `clock` | A deadline set by the workflow passed. | New: one clock-port timer per run, for its nearest deadline | New |

A project's own facts (an experiment's receipt, a gate it computed) come in as events with data; the coordinator
never reads a project's files.

Raw terminal output never reaches the coordinator. It is per-chunk bytes and would swamp it; the events above are
the ones derived from it.

## Workflows are project files

A workflow lives at `.seatd/workflows/<name>.ts` in the project's repository, one file per loop. A project can keep
several: a deep loop and a fast loop, say, or a research loop and a release loop.

The file is TypeScript, written against the `@seatd/workflow` package, and it only builds data. It may not define
functions that run later: conditions come from a fixed vocabulary, so every one of them can be read and checked.
Bun type-checks the file in the project's own CI, so a misspelled node, a wrong action field or an edge to nothing
fails there.

The daemon loads no code (the PTY server contract) and opens no repository (fleet review reads Git object stores
from the CLI, not the daemon). So loading goes through the CLI:

```
seatd workflow load <repo> <name> [--commit REV]
```

The CLI reads the file at the given commit from the repository's object store (`HEAD` by default), runs it with Bun
to produce the workflow's JSON, runs the verifier, and sends the JSON to the daemon with the commit. The daemon runs
the verifier again on what it receives and keeps the loaded version, keyed by project and name, in a lazily opened
sidecar, `workflows.sqlite`, as attempt leases keep theirs. Every decision is recorded with the commit of the
workflow that made it. Changing a workflow is an ordinary commit and pull request; loading the new commit replaces
the old version for new decisions.

### The language

A workflow has nodes, edges, facts and gates.

- A **node** is a piece of work: draft a protocol, run a panel, wrap up an experiment. It names who runs it, what
  facts it reads and writes, and its limits.
- An **edge** says a node becomes ready after another, optionally when a condition holds. A node with several
  incoming edges waits for all of them unless it says `any`.
- A **fact** is a named value in the run: written by a node's report, posted by the project with `workflowFact`, or
  set by a gate. Conditions read facts.
- A **gate** is a node a person or a panel decides. Gates are how a workflow says "Marcos approves the framing here".

```ts
import { workflow, session, panel, human, when, all } from "@seatd/workflow";

export default workflow("research-deep", {
  facts: {
    protocol: "ref",
    findings: { blocking: "count", total: "count" },
    approval: "boolean",
    receipt: { ok: "boolean", channel: "string" },
  },
  nodes: {
    draft: { run: session("researcher"), writes: ["protocol"] },
    review: { run: panel(["astra", "carbon"]), reads: ["protocol"], writes: ["findings"] },
    revise: { run: session("researcher"), reads: ["findings"], writes: ["protocol"] },
    approval: { run: human("marcos"), reads: ["protocol"], writes: ["approval"] },
    lock: { run: session("researcher"), reads: ["approval"] },
    measure: { run: session("researcher"), writes: ["receipt"], deadline: "6h" },
  },
  edges: [
    ["draft", "review"],
    ["review", "revise", when("findings.blocking", ">", 0)],
    ["revise", "review", { max: 3 }],
    ["review", "approval", when("findings.blocking", "==", 0)],
    ["approval", "lock", when("approval", "==", true)],
    ["lock", "measure"],
  ],
  require: [{ path: "lock", through: "approval" }],
});
```

`session(name)` is a seat the run owns: a declared seat the project names, started when a node first needs it and
reused by later nodes that name it. `panel([...])` starts one seat per member. `human(name)` waits for a fact posted
by that person, through the CLI or a tool that calls `workflowFact`. How a session is launched (program, model,
working directory) is declaration data, as it is today, never workflow code.

The vocabulary for conditions is small on purpose: compare a fact with a value, test an event's kind and fields,
combine with `all`, `any` and `not`. A loop that needs something the vocabulary lacks is a reason to add to the
vocabulary, in seatd, with its own tests.

A deep and a fast loop are two files in the same language. The fast one might be `draft → measure → read` with no
panel and no gate. A workflow can include another as a subgraph, so a deep loop can run the fast loop for its
exploratory probes.

## The verifier

The verifier is the workflow's compiler. It runs in the CLI on `load` and in the daemon on receipt, and a workflow
that fails it is never loaded. It checks:

1. **References.** Every node, fact, session and gate an edge or condition names exists, with the right type.
2. **Reachability.** Every node can be reached from a start node, and every node can reach an end. A node that
   cannot is an error.
3. **Termination.** Every cycle has a `max`, and at least one node inside the cycle writes a fact that the
   cycle's exit condition reads. A cycle whose exit reads only facts nothing in the cycle writes can never end, and
   is an error even with a `max`.
4. **Wasted steps.** A node whose written facts no condition or later node reads, and that is not an end, is
   reported as an unnecessary step. It is a warning, since a node can matter for what it does outside the run.
5. **Required paths.** Every `require` holds on every path: no path reaches `lock` without passing `approval`. This
   is checked on the graph once, not at run time.
6. **Ambiguity.** Two edges from one node that can both fire on the same facts, toward different nodes, without
   a declared priority, are an error.
7. **Expected escalations.** Events that can arrive at a node with no rule that handles them are listed. They
   are not errors: they are where the coordinator will ask a new session to decide (see Escalation), and the list
   shows in advance where that will happen.

## Runs and the graph

A run is one instance of a workflow: `seatd workflow start <project> <name> [--facts JSON]`. Its state is a graph:
the workflow's nodes, each with a state (`waiting`, `ready`, `running`, `done`, `failed`, `deciding`), an attempt,
the seat running it, and the run's facts.

Nodes that run in a session map onto fleet tasks, so the coordinator reuses what fleet already guarantees instead of
building a second ledger: the task ID is `<run>.<node>`, the edges into a node are its `--depends-on`, its brief
goes out with `fleet dispatch` (stamped, budgeted, with a durable outbox receipt), and a node is done when its
task is verified. A session posts the facts its node writes with `workflowFact` and then reports; the report's
artifact stays what fleet allows, a short reference. The coordinator verifies the task when every fact the node
declares as written has been posted and the node's own conditions hold. A node that needs a program run to verify
it (tests, a check) names a verifier node, since the daemon runs no verification programs. Fleet allows eight dependencies a
task; a node with more incoming edges waits on a join node the compiler inserts.

What fleet does not hold lives in `workflows.sqlite`: the loaded versions, each run's facts and node states, edges
with their conditions, and the decision log. On a daemon restart the coordinator rebuilds each run from that
sidecar, the fleet ledger and the seat registry, the same durable stores the facts are derived from, since seat
facts themselves are volatile.

Several nodes run at once whenever the graph allows it. The coordinator handles one event at a time per run, which
orders its decisions; the work those decisions start runs in parallel.

## Deciding

The coordinator asks one question of a decider for each event: given this event and the part of the run it
touches, what happens? The answer is a list of actions, or `abstain`.

- **Rules, now.** The workflow's edges and conditions are the decider. An event that completes a node and makes
  its successors ready produces their actions; an event no rule covers abstains. Nothing is guessed. The rules are
  pure: they read the event and the run's state and return actions, with no clock, file or network.
- **A model, later.** A model such as Jev can fill the same slot, answering the same question with the same
  output. Every decision is logged with exactly what the decider was given, so when a model takes the slot there is
  a record of real cases to train and check it on.
- **Every answer is checked the same way.** Actions must come from the allowed set and must apply to the run
  version the decider saw. If the run changed meanwhile, the event is decided again on the new state.

### Actions

| Action | Carried out by |
| --- | --- |
| `start` a session for a node | The seat service, from the session's declaration |
| `assign` and `dispatch` a node's brief | Fleet assign and dispatch: budget, ownership and outbox receipt |
| `wake` a session with text | The turn inbox, sent with a message ID, so a retry answers the first receipt |
| `verify` or `fail` a node | Fleet verify and fail |
| `signal` a channel | The channels feature |
| `stop` a session | The existing kill path |
| `notify` a person | A message to a configured seat or channel |
| `fact` | Set a fact in the run |

Each action carries an idempotency key, `wf:<run>:<node>:<attempt>:<action>`. Its result comes back as an event
(`turn.receipt`, `task.changed`, `seat.entered`), so the coordinator learns what happened the same way it learns
anything else. A send seatd never confirmed is never resent as a new message: the same key reads the first receipt.

## Escalation

When the decider abstains, the coordinator starts a new session to decide.

1. It marks the nodes the event touches `deciding`, so the same case is not escalated twice and nothing else acts
   on those nodes meanwhile. Every other event in the run is still handled.
2. It starts a terminal seat from the workflow's `escalate` declaration with a packet: the event, the run's graph
   around it, what the rules could not decide, and the allowed actions.
3. The session answers with one verb, `workflowDecide`, carrying its actions and the run version it decided
   against. The coordinator checks the answer as it checks any decider's.
4. The session ends itself with `done`. It has to be a terminal seat, since `done` refuses pipe and isolated seats.
5. If it ends without an answer, or its deadline passes, the case is escalated once more, then sent to the
   workflow's `notify` target.

An escalation is a case the rules did not know. Escalations that keep recurring for the same node and event are
where the workflow needs a rule, and the decision log shows them.

## Testing a workflow

`seatd workflow test <repo> <name>` runs in the CLI, without the daemon:

- **Cases.** Files under `.seatd/workflows/<name>.cases/`, each an event sequence with the actions expected. They
  are the workflow's unit tests.
- **Replay.** Recorded decisions from the daemon's log, run through the committed version and the edited one,
  listing every decision that changes.

`load` runs the verifier and the cases before sending anything to the daemon.

## Example: closing 005 while 006 is brainstormed

The research project's deep loop. Experiment 005 is measuring; its challenge panel is running in another seat.

1. The panel's supervisor publishes its receipt, and the research project posts `fact.posted receipt` with
   `ok: true` and the channel. The rule for `measure` marks it done.
2. Two nodes are now ready:
   - `wrapup` (005): its session is `researcher`, which is idle, so the coordinator wakes it with the wrap-up
     brief through fleet dispatch.
   - `brainstorm` (006): its session is a new seat, so the coordinator starts it and dispatches the brainstorm
     packet.
3. Both run at once. `draft` (006) has edges from both, so it waits.
4. `brainstorm` reports; `wrapup` reports a closeout with an open question the rules have no edge for. The
   decider abstains on that report, the coordinator starts an escalation session, and it answers: verify the
   closeout and record the question as a fact for 006. It ends itself.
5. Both of `draft`'s incoming nodes are done, so the coordinator dispatches `draft` to `researcher`, with the
   brainstorm's output and the open question.

```ts
nodes: {
  measure: { run: session("researcher"), writes: ["receipt"] },
  wrapup: { run: session("researcher"), reads: ["receipt"], writes: ["closeout", "questions"] },
  brainstorm: { run: session("brainstorm"), reads: ["receipt"], writes: ["ideas"] },
  draft: { run: session("researcher"), reads: ["ideas", "questions"], writes: ["protocol"] },
},
edges: [
  ["measure", "wrapup", when("receipt.ok", "==", true)],
  ["measure", "brainstorm", when("receipt.ok", "==", true)],
  [all("wrapup", "brainstorm"), "draft"],
],
```

## Campaign as a second user

A campaign's stages fit the same language. `hand` opens nodes; each `item` is a node with a session; `finish` is a
node whose edge requires every item verified on the current tree, with the base merged in; its "refuse to land on a
failure" is a `require` the verifier checks. The campaign ledger becomes run state. Moving campaign over is
separate work, after the research loop runs on this.

## What changes for the research project

The research loop's engine, its outbox, its delivery checks and its take-backs go away: seatd owns all of that.
What stays is the research itself: the workflow files, their cases, the facts the project posts (receipts, gates,
approvals), and the MCP tools, which become a thin client of `seatd workflow` (show, test, load, start, fact).

## Open questions

- **Gates from files.** The research project's framing approval lives in a committed `approval.json`. Either the
  project posts it as a fact when it changes, or a human gate reads it through the CLI. Posting keeps the daemon
  out of the repository.
- **Fact size.** Facts carry references and small values, not documents. A receipt's body stays in the project;
  the fact carries its channel, status and path.
- **Panels.** A panel is several seats answering one brief. Whether it is one node with several sessions or a node
  per member joined by a gate decides how its findings merge into one fact.
