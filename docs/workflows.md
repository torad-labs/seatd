# Workflows: seatd as the coordinator

Status: design. Nothing here is built yet.

A workflow is a project's description of how its agent sessions move work forward: which step runs after which,
who runs it, what has to be true before it starts, and where a person decides. The project keeps it in its own
repository, next to its code, the way it keeps a CI file. seatd runs it. A seatd component, the coordinator, keeps
each run of a workflow as a graph, finds which steps are ready, and acts: it starts a session, hands it a task,
reminds it, or asks a new session to decide what the workflow does not.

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

- **The coordinator** owns the graph: which nodes exist, which are ready, gates, facts, outcomes, deadlines,
  pending decisions and the decision log.
- **Fleet** owns execution: each activation's claim, dispatch receipt, budget and verification record. Fleet
  dependencies are not used; readiness is the coordinator's.
- **The daemon** carries out every effect with its own rules.

Episodes are read from `list`, whose rows carry each live generation's `seat_<episode>` ID, and from the fleet
snapshot and `result`; `status` does not report the episode ID.

The coordinator reads the host token from `<root>/host.token` again on every reconnect, since the daemon mints a
new one each time it starts, and `seatd upgrade` restarts `seatd-workflows` along with the daemon.

### What the daemon needs

Seven small additions, each behind a capability, close what the existing verbs leave open. The first is required:
without it, `seatd-workflows` runs only in attested mode, where a node's result is submitted by the host or a role
on the worker's behalf and recorded as such. The others each have a conservative path until they land.

1. **Identifying a token.** A host-only verb that resolves a token to its kind, seat, launch name and episode in
   one step, without spending it (an attach token is single-use) and without being fooled by a rename. It is what
   lets a worker submit its own result.
2. **Reading a declaration.** A read-only verb that tells whether a seat is declared and with what launch fields, so
   a run can check its sessions before launching anything. Until then, an undeclared session is found when its
   launch is refused.
3. **A keyed launch.** `start` with a caller's key (as `episodeLabel`) that returns the episode launched under that
   key, whether this call made it or an earlier one did. Until then, a launch whose reply was lost cannot be told
   apart from someone else's start of the same seat, and the coordinator pauses the activation and asks.
4. **Work ids on dispatch, and a conditional message.** `fleet dispatch` takes a work id, bound to the episode in the
   same step that enqueues the brief, and `sendMessage --if-work W` checks W both when it enqueues and right before
   it types. The coordinator uses one work id per attempt, so a reminder for an earlier attempt or activation dies
   quietly. Until then, reminders are not sent; a session is reminded only by a new dispatch.
5. **A receipt lookup by key.** A read-only lookup of a message by the episode it was sent to and its idempotency
   key, answered whether or not that episode still lives. Until then, a send whose reply was lost keeps its
   session from being reused: the session is retired instead.
6. **A fenced retirement.** A stop for a given episode that works where `killEpisode` refuses, on hosts with session
   containment (macOS and Linux without systemd scopes), where a process may leave its scope. Until then, the
   coordinator retires a session by asking it to end itself with `done`, and a session that will not is reported.
7. **An episode's lineage.** For an episode, its current seat name, its settled state (exited and its scope
   released) and, for a pipe seat that re-registered the same process after a daemon restart, its successor. Until
   then, a renamed or reconnected session is `decide`.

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
| A seat recorded `done` | `subscribe --all` exit | `result` by episode |
| A submission or fact | `seatd workflow submit` (below) | The submission as stored in the run |
| A deadline | The coordinator's own clock | The run's persisted deadlines |
| A slot freed | Any task archived or session stopped | Every run with queued activations |
| Either program started or reconnected | Recovery | Every unfinished run |

Every effect that leaves something outstanding (a delivery, a launch, a stop) schedules a durable recheck, so a
run that hears nothing is still looked at. Task signals are not used: fleet is authoritative for task transitions,
and task signals are host-enabled, in-memory, and never to be written to SQLite.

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
verifies it again and stores it by the hash of its JSON, with subgraphs expanded. `load`, `start`, `migrate` and
resolving a case by hand need the host or a role the coordinator is configured to trust.

**A run is pinned to the definition it started with.** Loading a new version affects new runs only. Moving a
running run to a new version is an explicit `seatd workflow migrate`, which the verifier checks against the run's
current state (no active node removed, no fact retyped). Every decision is logged with the definition hash.

Definitions, submissions, action lists and decision packets have structured limits (node and edge counts, fact
sizes, list lengths) as well as byte limits that fit what carries them: a frame is at most 262,144 bytes, a stamped
message and a `done` result 65,536. Larger material is passed by reference: a path, a commit, a channel. The
decision log is read in pages.

### The language

A workflow has nodes, edges, facts and gates.

- A **node** is a piece of work: draft a protocol, run a review, wrap up an experiment. It names the session that
  runs it, the facts it reads and writes, the outcomes it can report, and its deadline.
- An **edge** moves the run from one node to the next. Edges leaving a node are exclusive choices by default: the
  first whose condition holds, in the order written; the last may be `else`. A condition reads facts and the node's
  outcome. A `fork` starts several nodes at once. A `join` waits for all its inputs, or any of them. Three targets
  are built in: `end` finishes the run, `abort` stops it with a reason, and `decide` escalates (see Escalation).
- A **back-edge** returns to an earlier node and says how many times: `{ back: true, max: 3, exhausted: "approval"
  }`. Its counter is stored in the run. When it runs out, the run goes to the named target, which must lie outside
  the loop.
- A **fact** is a named, typed value with declared writers: the node that produces it, and optionally `case`, when
  an escalation may set it. Every fact belongs to the activation and attempt that wrote it (below).
- A **reducer** turns several writers of one fact into one value, for a review's members or a join's branches:
  `sum`, `max`, `min`, `all`, `any`, or `list`.
- A **correction limit** bounds how often one activation is retried without crossing an edge (a failed check, an
  undelivered brief): `corrections: 3` by default, and when it runs out the activation goes to `decide`.
- A **gate** is a node someone outside the run decides: a person, or several sessions whose results are reduced
  into one.

Shown here through the TypeScript builder; the JSON is the same structure.

```ts
import { workflow, session, review, human, when, outcome } from "@seatd/workflow";

export default workflow("research-deep", {
  facts: {
    protocol: { type: "ref", writers: ["draft", "revise"] },
    blocking: { type: "count", writers: ["review"], reduce: "sum" },
    approval: { type: "boolean", writers: ["approval"] },
    receipt: { type: { ok: "boolean", channel: "string" }, writers: ["measure"] },
  },
  nodes: {
    draft: { run: session("researcher"), writes: ["protocol"] },
    review: { run: review(["astra", "carbon"]), reads: ["protocol"], writes: ["blocking"] },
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
    ["approval", "draft", { back: true, max: 2, exhausted: "abort" }],
    ["lock", "measure"],
    ["measure", "end"],
  ],
  require: [{ path: "lock", through: "approval", when: when("approval", "==", true) }],
});
```

`session(name)` is a declared seat the run owns; how it launches (program, model, working directory) is its seat
declaration, as today. `review([...])` starts one session per member, each a separate activation, and reduces their
facts with each fact's reducer. `human(role)` waits for a submission from that role (see Authority).

The condition vocabulary is small on purpose: compare a fact with a value, test an outcome, combine with `all`,
`any` and `not`. A loop that needs more is a reason to add to the vocabulary in seatd, with its own tests.

A deep loop and a fast loop are two files in the same language. The fast one might be `draft → measure → read`
with no review and no gate. A workflow can include another as a subgraph.

## The verifier

The verifier is the workflow's compiler. It runs in `check` and `load`, and in the coordinator when it stores a
definition; a workflow that fails it is never stored. It checks:

1. **References.** Every node, fact, outcome, writer and gate an edge or condition names exists with the right
   type, and every session name is a valid seat name. Whether the seat is declared is checked when a run starts,
   since declarations live in the daemon and can change.
2. **Structure.** Removing the declared back-edges leaves the graph acyclic, with each back-edge's exhaustion edge
   kept in. Every back-edge has a `max` and an exhaustion target outside its loop. Every node is reachable from the
   start and can reach an end. `verifiedBy` links form no cycle. Correction limits count as bounded loops whose
   exhaustion is `decide`.
3. **Choices.** Every node's exclusive edges cover every outcome it declares (with `else` or explicitly), and no
   edge comes after one that always holds. Parallel starts are `fork`, never mistaken for a choice.
4. **Facts.** Every fact with more than one writer that can be active at once has a reducer. Every fact a condition
   or a node reads has a writer on every path that reaches it, so a node is never dispatched without its inputs.
5. **Required paths.** Every `require` holds on every path, back-edges and exhaustion targets included: no path
   reaches `lock` without passing `approval` with its condition true. At run time the coordinator enforces it again
   before every effect, for every decider, and a pass counts only if it is newer than the latest activation of every
   node upstream of the gate: a rejected approval, or an approval followed by a new draft, does not open `lock`.
6. **Sessions.** Two branches that can be active at once never need the same session at the same time, or they say
   that one waits for the other.
7. **Progress diagnostics.** A back-edge whose loop writes none of the facts its exit reads, and a node whose
   written facts nothing reads, are reported. They are diagnostics, not proofs: a loop can end on an outside fact,
   and a node can matter for what it does outside the run.
8. **Decision points.** Outcomes the workflow routes to `decide` (below) are listed, so where a run will stop and
   ask is known in advance.

Both examples in this document are cases the verifier's tests must accept, each exhaustion path has a case, and the
second example's `closed` and `open-question` outcomes each run through the join.

## Runs, activations and sessions

A run is one instance of a pinned definition: `seatd workflow start <project> <name> [--inputs JSON]`. Inputs are
facts the workflow declares as inputs; a gate's or a node's facts can never be supplied this way. Starting checks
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

**Submissions.** A session finishes an attempt with one submission, `seatd workflow submit`, naming the activation
and the fleet attempt, its outcome, and the facts its node writes. Then it runs `fleet report` with a short
reference. Facts and outcomes belong to that attempt: a retry starts with none, a submission for a superseded
attempt is refused, and the history keeps every attempt's.

**Authority.** Every write to a run says who made it, and the coordinator accepts it only from that writer. A caller
of `seatd workflow submit` presents its token, and the coordinator has the daemon identify it (see What the daemon
needs). `seatd workflow` takes `--role NAME` to present a role's token, so a person submits as the role a gate
names; a gate accepts that role, or the host.

- A node's submission is accepted only from the seat and episode running that activation's current attempt, and
  only with the outcomes and facts that node declares.
- A gate's submission is accepted only from the principal the workflow names: the host, or a configured role. seatd
  authenticates principals, not people, so `human("approver")` is the role the person uses.
- A case's answer is accepted only from the seat and episode started for that case, and may set only facts that
  declare `case` as a writer.

**Finishing an activation.**

1. The attempt is **reported** when fleet has its report and the coordinator has its submission, in either order.
   Nothing is verified yet: the coordinator first decides the attempt's disposition from its outcome. An outcome
   the workflow routes to `decide` puts it in `awaiting-decision` (see Escalation), and the task stays `reported`.
2. If the node names a verifier (`verifiedBy: "test"`, for a result that needs a program run: tests, a check), the
   producer stays `reported` in fleet, which already releases its worker. The verifier node is activated with the
   reported, unverified result: it runs the check in its own session and submits the verdict with the commit and a
   digest. Fleet's manager verbs are the coordinator's, so the session never calls `fleet verify` itself.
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

A session reused by the next activation is handed over only when nothing addressed to the previous activation can
still arrive and its work has stopped. Delivery settles with `confirmed` or `failed`; `unverifiable` can still
become confirmed, so it counts as possibly delivered. With work ids on dispatch, a late brief or reminder for the
previous attempt dies on its own; without them, a session with a possibly delivered message for the previous
attempt is retired, not reused. A session whose task was cancelled (an `any` join's loser) is still working on it, so
it is retired unless it submits `abandoned` for that attempt first. Every brief and reminder names its activation and
attempt, so a worker can tell which it is answering.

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
- `decide`: a choice the workflow leaves open. An attempt submitted an outcome the workflow routes to `decide`, a
  session ended mid-attempt, a launch or a session's identity is ambiguous, or a correction limit ran out. Only this
  starts an escalation.

**Rules, now.** The workflow's edges, conditions and reducers are the decider. They are pure: they read the run's
state and return an answer, with no clock, file or network.

**A model, later.** A model such as Jev can fill the same slot and give the same kinds of answer. Every decision is
logged with the definition hash and what the decider was given, so a model has real cases to learn from and be
checked against.

**Every answer is checked before it runs.** The actions must be in the allowed set, must apply to the run state the
decider saw (if the run changed, it reconciles again), and must keep every `require` true. No decider can make a
gate's submission, verify an attempt whose submission is missing, or move a run past a gate.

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

- **`all`** releases when every member's attempt is finished; facts with several writers are reduced.
- **`any`** releases on the first member to finish. The others are cancelled in fleet; their sessions are stopped or
  kept by the session rules. A result that arrives after the release is recorded in the history and changes
  nothing.
- A member whose session ended without a submission is `decide`.

## Escalation

When the decider answers `decide`, the coordinator opens a case.

1. **The case** gets a durable ID, the activations it concerns and their state at that moment, a deadline, and an
   outcome when it closes. Those activations pause; the rest of the run goes on.
2. **A session.** Escalations run in a pool of declared seats the workflow names (`escalate: ["decide-1",
   "decide-2"]`), so each is an ordinary declaration that `start` can launch and `recover` already knows, and none
   is renamed or created per case. The case claims a free one, as a run claims a session, launches it and sends it
   a packet with the case's work id: the case, the run's graph around it, what the rules left open, and the answers
   it may give.
3. **The answer is the session's `done` result**, naming the case's work id. `done` records the result by episode
   before the seat stops, and refuses when that work id is no longer the run's current work, so the answer and the
   end of the session are one step. The coordinator reads it with `result`, checks it as it checks any decider's
   answer, and checks it against the case: an answer to a case that has closed, or about activations that have
   moved on, is refused. An answer can take edges, verify or fail the paused attempts, set facts that declare
   `case` as a writer, cancel an incomplete attempt and retry it on a session it names, or cancel it and abort the
   branch. An attempt interrupted before its report may have had effects outside seatd, so an answer that retries it
   says what it checked; the incomplete submission stays in the history only.
4. **Its own observations go to the case.** The escalation seat's spawn, activity and exit are reconciled against
   the case, never through the run's rules, so an escalation cannot start another.
5. **No answer.** Before a case times out, the coordinator reads `result` once more, since a `done` can have landed
   without a hint. If there is none, it retires the episode, waits until it has settled, and escalates once
   more. If that fails too, the case closes `unanswered`, its activations stay paused, and the coordinator notifies
   the workflow's `notify` target. They resume when the host or a trusted role resolves the case with `seatd
   workflow resolve`, which takes the same answers an escalation session can give.

The escalation pool counts against seat capacity like any session, so the session rules stop a run's idle sessions
before a case waits for a slot. Escalations that recur for the same node and outcome are where the workflow needs a
rule; the decision log shows them.

## Restart

`workflows.sqlite` holds what the coordinator needs to resume: definitions, runs, activations and attempts,
submissions with their writers, session claims and episodes, cleanup lists, deadlines as absolute times, cases, and
every effect's intent, preconditions and result. When the coordinator starts, or reconnects after the daemon
restarts, it reconciles every unfinished run against the daemon's answers: `list` for episodes, `result` for
`done`, `deliveryStatus` for messages, the fleet snapshot and `fleet show` for tasks. An effect recorded as intended
with no result is treated as uncertain, as above. Hints lost meanwhile cost nothing, since every run is reconciled
anyway.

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
facts: {
  receipt: { type: { ok: "boolean", channel: "string" }, writers: ["measure"] },
  closeout: { type: "ref", writers: ["wrapup"] },
  questions: { type: "list", writers: ["wrapup", "case"], reduce: "list" },
  ideas: { type: "ref", writers: ["brainstorm"] },
  protocol: { type: "ref", writers: ["draft"] },
},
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
  ["draft", "end"],
],
```

1. The panel's supervisor publishes its receipt. The researcher session, running `measure`'s attempt, submits
   `receipt` with `ok: true` and the channel, then reports. `measure` names no verifier, so the coordinator
   verifies it.
2. The fork makes two activations ready. `wrapup` runs in `researcher`: its last delivery for `measure` has
   settled, so it is assigned and dispatched there. `brainstorm` needs a new session: the coordinator starts it,
   records its episode, assigns and dispatches.
3. Both run at once. The join waits for both activations of this fork.
4. `brainstorm` submits `ideas`, reports, and is verified. `wrapup` submits `closeout`, an empty `questions` and
   outcome `open-question`, and reports. Had the outcome been `closed`, `wrapup` would be verified now and the join
   would release with no questions. The workflow routes `open-question` to `decide`, so `wrapup` stays `reported`
   in `awaiting-decision` and a case opens. The coordinator claims `decide-1`, launches it, and sends the packet.
   The session answers through `done`: verify `wrapup`, and add the open question to `questions`. `questions`
   declares `case` as a writer, so the answer is accepted.
5. `wrapup` is verified and archived, the join releases, and `draft` is dispatched to `researcher` with the ideas
   and the question. `brainstorm`'s session is retired, since nothing in the run will need it.

## Campaign as a second user

A campaign's stages fit the same language: `hand` opens activations, each `item` is an activation with its
session, and `finish` is a node after a join on every item. A graph can require that verification comes before
landing, but not that it applies to the current tree with the base merged in, and fleet's check evidence names a
commit, not a base. That needs a separate verification receipt binding the candidate commit, the base, the checked
tree and the check's identity, made by the campaign's verifier node and submitted as its verdict; the landing node
compares both current revisions against it and refuses on either change. Moving campaign over is separate work, after the
research loop runs on this.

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
