# Workflow SDK

[Programming handbook](../wiki/Programming.md) · [Offline HTML](handbook.html) (download the raw file and open locally)

Maintainers: edit the chapters in `wiki/`, then run `sh docs/render-handbook.sh` from the repository root with the pinned Bun. Pass a new directory as an argument to also stage the Wiki pages with extensionless links. Compare that export with any existing Wiki before publishing; the script does not publish.

## Subscription programs

The workflow client accepts version 2 subscriptions with an independent JSON objective.
Build evaluates trusted source. Check, run, simulation and replay read only data. For
example, save this entry as `sample.ts`:

```ts
import { on, program, reduce } from "@seatd/workflow/program";
export default program({
  name: "stock", initial: { sku: "" },
  reducers: [reduce({ id: "remember", when: "program.started" }, { sku: "subject" })],
  rules: [
    on({ id: "ask", when: "program.started" }, ({ request }) => request("count", { code: "sku" })),
    on({ id: "accept", when: "stock.counted" }, ({ stop }) => stop("success")),
    on({ id: "reject", when: "stock.missing" }, ({ stop }) => stop("failure")),
  ],
});
```

Save the caller's objective as `stock.json`:

```json
{"action":"count","timeoutMs":120000,"contract":{"scope":"shelf","limit":1,
 "effects":{"count":{"input":{"code":"string"},"outcomes":{"stock.counted":{},"stock.missing":{}}}},
 "proof":"stock.counted"}}
```

```sh
seatd workflow build sample.ts --spec stock.json -o stock.plan
seatd workflow check stock.plan --spec stock.json
seatd workflow test stock.plan reports.json --spec stock.json > history.json
seatd workflow replay stock.plan history.json --spec stock.json
root=$(mktemp -d)
seatd workflow run stock.plan P42 --id shelf1 --spec stock.json --program-root "$root"
seatd workflow show shelf1 --program-root "$root"
```

For the test, `reports.json` can be
`{"subject":"P42","reports":[{"application":"receipt-1","outcome":"stock.counted","fields":{}}]}`.
For execution, only the winning claim returns a new `dispatch`. A trusted local adapter
takes that request, applies it using the run and operation key, and supplies a report with
the exact original `request` added. Pass that JSON file to
`seatd workflow answer shelf1 report.json --program-root "$root"`. The caller is responsible
for the adapter and its evidence; this mode does not authenticate a remote process.
On restart, use `recover shelf1 report.json` with independently recovered evidence, or
`recover shelf1` to record uncertainty if no evidence exists. Never reapply a request
from inspection. Use `replay shelf1` with the program root to recompute the recorded run.

Each declared outcome has one controller. Reducers copy fields from the event into
declared scalar state; request arguments read that updated state. A handler may use
`choose("ready", { yes: stop("success"), no: request("count", { code: "sku" }) })`
when the same event reduces a Boolean into `ready`. Only the objective's proof
event permits success. Each request consumes the finite limit, including feedback.
Outcome names must identify a unique producer. Settlement duties remain separate
from the ordinary request budget.

Use a fresh private root for each rehearsal. Instead of `init`, use
`drain-copy SOURCE_DIR --program-root DEST_DIR` on a disposable copy of a graph root.
`inventory` lists blockers. `archive ID` reads historical graphs. No program can
start until the original writer has drained and the new snapshot is clear. The
program writer refuses legacy roots. Never point a live service at a rehearsal directory.

### Serving a program root

An offline run creates a missing private program directory and store. Explicit `init` is safe to repeat.
For live runs start `seatd workflows` from the owner's login shell with the daemon running.
This initializes a missing store under the writer lease or reopens a program store without converting
a graph database. In another shell run `seatd workflow run stock.plan P42 --id shelf1 --spec stock.json`,
then `seatd workflow show shelf1`. On restart use the same ID to reconcile instead of reissuing work.
When `workflows.sqlite` does not yet exist at `--root`, `seatd workflows` initializes the program store automatically; an un-drained historical graph store fails closed read-only.
The coordinator takes the same writer lease as the offline client. A fenced database
runs only the program host. A legacy database still runs the graph coordinator.
The program host resumes pending reductions and arms persisted deadlines on startup.
It never claims an operation without a recipient and never resends a previous claim.

Omit `--program-root DIR` to use the discovered service, or override with `--root DIR` for run, answer, recover, observe,
list, show, cancel, replay, inventory and archive while the server holds the lease.
The workflow socket checks the current daemon host credential on every command.
The server verifies the plan against the submitted objective before admission.
Use the offline form only with the server stopped.

## Single-check subscriptions

The library entry `@seatd/workflow/reactions` compiles a bounded version 2 program with
`compileReactions(name, rules, { objective: { action, timeoutMs } })`. This is a separate plan version,
not an option on the running version 1 command. A trusted caller supplies the objective
again at admission. Each rule has a unique stable `id`, an input (`when`) and an `intent`.
One rule on `program.started` names the action. Complete the bank with
`check.passed → success`, `check.failed → failure`, `check.unknown → uncertain` and
`check.expired → expired`. Registration order has no meaning.

The coordinator's `reactions(store)` uses the workflow database. Admission pins one subject
reference and version, a launch, realm and child generation. Supply references, not secrets.
A reduction atomically records the subject, consumes the single allowance and commits the
request. Its key is the run plus the JSON tuple of root, start delivery, rule ID and slot.
The payload fingerprint is lowercase SHA-256 of its UTF-8 JSON bytes. Changing the request
under that key is a conflict.

A committed dispatch claim precedes the external send. After a disconnect, resume via
`unfinished()` and `progress`: a claimed request can only be looked up, never resent.
The trusted checker must corroborate the application, not just transport acceptance.
No proof means uncertainty, including a crash between claim and send. An expired unsent
request has a distinct disposition. `replay(history)` recomputes the decisions from the
admission and recorded inputs, with no checker or live credentials.

### Evidence before dispatch

An optional `requires` array names the finite input set. Each port pins an ID,
producer and generation. All IDs in `after` and at least one ID in `anyOf`
(when supplied) must have been consumed before reducing it. Admission rejects
closed waits. The trusted source adapter captures one boolean observation and
a reference per port for the admitted subject version. A negative value is
evidence too. Capture does not mean consumption: the least capture ordinal
among ready observations wins. A missing input expires without a dispatch.
The request contains the ordered evidence, not a count of arrivals.

### Bounded assessments

A caller can require a finite series of assessments with `criterion: { fields, limit }`.
A completed check must supply exactly those boolean findings. All must be positive
in the same report to request finish. Otherwise the next assessment consumes a
slot and names the preceding application. Exhaustion ends without success.
A missing or uncertain application is not a negative report and never authorizes
a new assessment. Settlement duties do not restart this budget.

### Required evidence at finish

A launch objective can add up to 64 required checks as `duties`. Each names a unique
`id`, its approved `action` and an `after` array of other duty IDs. A passing initial
check requests finish. Only then can a duty run. The runtime issues one ready duty at
a time, breaking ties by ID. Requests carry the original proof and their declared
predecessor references; all consume the same absolute deadline. A missing producer
or cycle fails admission. The last required proof closes the run.

Use the coordinator's `capture` entry for trusted supersession, cancellation or
withdrawal. It serializes with the finish transaction. Earlier capture prevents
success even if a worker already read the old state. The admitting principal owns
reconciliation of unfinished work; invalidation alone is not proof of cancellation
at the receiver.

### Rehearsing a graph drain

The SQLite adapter's `copyForDrain` takes a consistent copy in a fresh private
directory. Use a disposable fixture as the source. Only the copy refuses new
graph admissions, even after reopening. Run the existing graph transitions there.
`inventory` lists pinned plans, archived IDs and outstanding runs, effects, cases
and cleanup. An expired unanswered case or an uncertain effect still needs its
original owner. Do not translate an in-flight graph to a subscription.

An empty blocker list describes that snapshot only. It cannot confirm which
triggers or plan files are installed outside the database. The rehearsal does
not change the running writer, contact an endpoint or authorize a switch.

## Graph workflows

A project can keep a workflow at `.seatd/workflows/<name>.ts`. The entry file
imports from `@seatd/workflow` and default-exports the result of
`workflow(name, fragment, { cases })`. The compiler embeds the SDK; building
does not install packages or require a local checkout of seatd.

Try the [research review](../examples/workflows/research.ts) and
[closeout](../examples/workflows/closeout.ts) workflows from this repository.
Keep [sessions.ts](../examples/workflows/sessions.ts) and
[checks.ts](../examples/workflows/checks.ts) next to them if copying them out.

```bash
seatd workflow build examples/workflows/research.ts -o research.json
seatd workflow check research.json
seatd workflow test research.json
seatd workflow build examples/workflows/closeout.ts -o closeout.json
seatd workflow test closeout.json "questions answered"
```

**Build runs trusted project code as the caller.** Use it only on code you
would run yourself. Check reads the resulting JSON without importing project
files or invoking activities. The bundled source and recorded cases are part
of the plan, not secrets storage. A digest checks for mismatched bytes, not
who approved a plan. Build and check refuse a plan over 1 MiB of JSON, which no
run takes. Every activity carries its own program, so a plan grows with its steps.

## Building a graph

```ts
import { abort, agent, branch, end, flow, human, session, workflow } from "@seatd/workflow";

const worker = session("author", {
  adapter: "agy",
  argv: ["agy"],
  cwd: ".",
  workspace: "isolated",
  interfaces: ["conversation@1", "prompt@1"],
  actions: ["input", "question", "permission"],
});
const draft = agent("draft", {
  session: worker, prompt: "Draft a proposal.", result: { text: "string" }, deadline: "20m",
});
const approve = human("review", {
  role: "reviewer", protects: [draft.output], deadline: "1d",
});
const publish = agent("publish", {
  session: worker, prompt: "Publish this proposal.", reads: [draft.output.text],
  requires: [approve.receipt], deadline: "10m",
});

export default workflow("publish", flow(
  draft, approve, branch(approve.passed, { yes: publish, no: abort("not approved") }), end(),
));
```

- A session name identifies a reusable workspace in this run. After retirement, a new
  generation starts in that same workspace; prior process memory is not preserved.
  Use declared reads for values that must survive a new process. Declare the
  adapter, executable and argument vector, working directory, `isolated` or
  explicitly `shared` workspace (an isolated one is
  [yours to delete](cli-reference.md#workflows)), versioned interfaces and actions. Input-driven
  sessions need at least `conversation@1` and `input`. Verification checks the
  declaration; the deployed adapter must actually supply these capabilities.
  The adapter `"profile"` takes the one the program's
  [harness profile](harness-profiles.md) names with `pipeAdapter`. The adapter
  `"terminal"` runs the program in a [terminal a person can take over](managed-pipes.md#terminal-sessions).
  A turn a person spoke in is not the step's own, so its reply is not accepted and the attempt fails.
- `workflow(name, fragment, { group: "batch" })` puts every session of the run in that
  [seat group](#a-seat-group-for-the-run), under its caps.
- `steers` on an agent names the roles that may add to its running turn with
  `seatd workflow steer`; `[]` lets only the host, and without it nobody may. The run
  records each steer before sending it, and only for the turn that runs: one that comes after that turn is refused,
  and so is one for a session whose adapter cannot add to a running turn (`codex`, `acp`, `terminal`). Its reply is accepted only when every input
  the turn took in is the step's own brief or one of those steers, so a message sent
  around the workflow still fails the attempt, as does a steer whose fate is unknown.
- `flow(...steps)` sequences fragments. Use ordinary TypeScript functions to
  make reusable fragments with distinct node IDs. `branch(predicate, { yes, no })`
  accepts a boolean read, `not(predicate)`, a gate's `.passed`, or a declared
  `.outcome.is("label")`. `skip()` rejoins the continuation. `end()` succeeds;
  `abort(reason)` terminates the run.
- `result` declares required fields of a JSON object. Available types are
  `string`, `number`, `boolean`, `object`, `array` and `json`. Read a field or
  the whole `.output`; `.or(fallback)` handles an absent optional producer.
  A fallback must match the field type. Reads are in declaration order, not
  whatever order a set of parallel replies arrives in.
- A human with `protects` is a gate. An approved verdict has outcome `approved`
  and `output.approved: true`; a rejected verdict has `rejected` and `false`.
  A gate cannot protect a fallback. A new version of a protected fact
  invalidates the old receipt even if the new value is identical. An ordinary
  human response without `protects` uses `accepted`.
- `loop([first, ...rest], { until, max, exhausted })` counts the first pass
  toward `max`. `back(first, { max, exhausted })` counts only jumps. A bounded
  edge redirects on the next traversal after its budget is spent. The
  exhaustion route itself must not introduce an unbounded cycle.
- `all(a, b)` and `any(a, b)` fork into independent arms, with a 24-hour join
  deadline. Use `arm(prefix, finalMember)` for a multi-step arm and
  `parallel("panel", [a, b], { mode: "all", deadline: "1h" })` for a named
  join. Only final members publish: all accepted members for `all`, or just
  the accepted winner for `any`. Do not read a particular winner without a
  fallback. When all members declare a boolean `hasBlockingFindings`, the
  panel exposes their logical OR. Optional `failed`, `cancelled`, `replaced`
  and `resolved` fragments handle join outcomes. Failures default to abort;
  validated resolution defaults to the success continuation.
- `decide({ id, deadline, pool, answers })` opens an escalation. The pool is
  an optional list of eligible sessions. A host or trusted role can still
  resolve the case. The default answers are `continue` and `abort`; to
  customize them, map each label to a fragment.
- A deadline is a positive integer in milliseconds or a duration such as
  `250ms`, `30s`, `5m`, `1h` or `2d`. `attempts` includes the initial attempt
  and defaults to one. A retry budget is not permission to repeat an
  activity whose outcome is uncertain. A step that provably never started is another
  matter: when its session could not be started or given its input before the deadline,
  or its program could not be run, the next attempt is made. The effect's `reason` then
  says what stood in the way, as in `deadline: workflow daemon connection unavailable`.

## A seat group for the run

A workflow can name the [seat group](deployment.md#cgroup-limits-and-seat-groups) its sessions run in, so
that all of them together stay under that group's caps:

```ts
export default workflow("publish", flow(draft, approve, publish), { group: "batch" });
```

The group is the run's, not a session's: every session a step, a verifier, a `decide` pool or the resolver
starts goes in it, and none can be left out. It is the plan's optional `group`, frozen with the run by the
plan's digest, so a launch asked for again after a restart names the same one. A plan without it runs as
before, each session under its own scope's caps alone.

- Set the caps with `seatd groupSet`. Naming a group sets none, and a group nobody has capped limits nothing.
  [Managed pipes](managed-pipes.md#groups) says what a group holds on each platform.
- `check` only asks that the name is not empty, since the daemon judges names. The first launch the
  daemon cannot place ends the run as `abort`, with the reason in `seatd workflow show ID`: a daemon that does not
  list `managed-launch-group-v1`, or a name that is no group's. No session is started outside the group.
- The group holds sessions. Pinned activities and decisions are the coordinator's own children and run under the
  limits of its service.
- To move a run to another group, [migrate](#changing-the-plan-of-a-running-workflow) it to a plan that names that
  one. Sessions launched from then on start there.
- A coordinator from before this field ignores it, so one still running after an
  [upgrade](deployment.md#upgrading-or-restarting-the-daemon-without-losing-seats) must be restarted first.

## Observing pipes

Use the **source and directory together** from one `seatd-pipe --sources-v2` record, or the
registration of an existing managed launch. Copy the values into trusted project configuration
before building. A seat name never identifies a journal. For example, given an imported receipt:

```ts
import { flow, human, observe, pipeFacts, workflow } from "@seatd/workflow";
import { directory, source } from "./build-receipt";

const finished = observe("finished", {
  directory, source, fact: "processExited", deadline: "1h",
});
const review = human("review", {
  role: "reviewer", deadline: "1h",
  protects: [finished.output.payload, pipeFacts(finished)],
});
export default workflow("watch-build", flow(finished, review), {
  translator: { facts: ["testSummary"], interfaces: ["progress@1"] },
});
```

`observe` reads an existing private journal, including history. It accepts the **first**
matching fact after `after` (exclusive sequence, default zero). On a loop the same node
continues after its last match. Two nodes and two runs each have independent cursors.
The output contains `source`, `seq`, `child`, `at`, `fact`, `evidence` and `payload`.
A process exit is evidence of that process exiting, **not** proof that every process
exited or the build passed. Check the child, PID, code and coverage. To wait for the end of a program whose adapter
takes no action and has all four facts of `process@1`, observe `launcherClosed`, which comes once and last
([adapters](pipe-adapters-v2.md)): the program's own `processExited` fact before it, the one with the same `child`, has its code. The wait fails when an
output was cut, as when something the program started still holds it, and lasts until its deadline when the launcher
was killed or a power cut [took the end of the record](pipe-stream-v2.md#loss-and-recovery). An observer never
reserves a worker, writes input, answers a prompt, drains, stops or archives the pipe.
An incomplete capture, wrong binding or closure before a match fails the attempt. The
normal deadline, retry and intervention rules apply. Cancellation stops only the read.

The optional workflow `translator` takes the union of exact `facts` names and versioned
core `interfaces` (for example `task@1`). To select an interface somebody else publishes, also
list what it promises: `contracts: { "torad/experiment@1": ["trialFinished"] }`. Its facts cannot
be core or mandatory ones. Use exact names for other custom facts. An empty
selector keeps only mandatory events: turn ends, prompts, failures and process exits.
Without a translator, an observation also selects its named fact. With one, `check`
rejects a wait excluded by that selection. Neither a selection nor an observed prompt
grants control. The managed reply and permission checks always see the raw evidence.

Use `pipeFacts(step)` in reads or a gate's protected inputs to get the selected events,
in journal order through that accepted agent reply or observed match. An observation
retry keeps the prefix from earlier attempts of the same wait. A new loop iteration
starts a new projection. These are not fields supplied by the worker. The host can inspect the projection on each observer or
translator-enabled worker in `seatd workflow show ID`. Use a new run to change a
translator or rebind a previously activated observer. Migration also refuses a new
read of pipe facts that were not frozen when the original result was accepted.

For offline cases supply `observation: { ndjson }` on the recorded observation fact,
with the complete sealed v2 journal, and the exact expected event as `output`. An
agent whose selected facts are read needs its bound `journal` recording. Test and
replay do not open the observed directory or contact the program.

### A translator program

To wait for something no single fact says, give the translator a pinned reducer over the frames
of each pipe the run reads:

```ts
translator: { derives: ["suiteGreen"], run: implementation("./suite.ts", "reduce") },
```

```ts
import type { TranslatorAnswer, TranslatorStep } from "@seatd/workflow/plan";

export function reduce({ state, frame }: TranslatorStep): TranslatorAnswer {
  const green = frame.kind === "fact" && frame.fact === "progress" ? Number(state ?? 0) + 1 : state;
  return { state: green, facts: green === 3 ? [{ fact: "suiteGreen", payload: { runs: 3 } }] : [] };
}
```

It is called once for each frame, in order, starting with the state `null`, and must be pure. Its state (at
most 64 KiB) and what it published are committed with that frame's cursor, so a restart goes on
from there. A derived fact has the evidence `inferred`: it can end an `observe`, and `pipeFacts` includes it,
but it never proves that an input entered, a turn ended or a prompt opened. It cannot take the
name of a core, mandatory or selected fact. A frame it fails at, or takes too long over, takes
back nothing from the frames before it, live or in a recording: a step that one of those completed is
complete. When the run still needs that frame, the program is asked again twice, for up to 30 seconds each
time, and then fails the attempt.

A managed session's journal is acknowledged as the run commits it, under the consumer
`workflow:RUN`. A pipe the run only observes is not, since its owner decides what to keep.

## Decisions and activities

Name an ESM export relative to the workflow entry with
`implementation("./checks.ts", "hasOpen")`. This is a reference, not a
closure over the authoring process. At build time the compiler bundles the
export and its static imports into a single JavaScript program and pins a
SHA-256 digest of that program. Use static local imports, not runtime module
lookups. Bundles target the portable JavaScript subset with Bun globals
available at invocation. They must not depend on a module installation.

```ts
import type { CallResult, Invocation } from "@seatd/workflow/plan";

export function hasOpen({ inputs: [questions] }: Invocation): CallResult {
  if (!Array.isArray(questions)) throw new Error("Expected questions");
  return { outcome: questions.length ? "open" : "none", output: {} };
}
```

Declare the read and every possible outcome at the call site:

```ts
const questions = decision("questions", {
  reads: [wrapup.output.questions], outcomes: ["none", "open"],
  run: implementation("./checks.ts", "hasOpen"), deadline: "30s",
});
```

Decisions must be pure and replayable. Their deadline defaults to 30 seconds.
For file, network, model or other outside work use `activity` with an explicit
deadline and a result schema. Its default outcome is `accepted`. Use the
durable invocation ID for any external idempotency or reconciliation key.
Feed the recorded result to a decision instead of calling the outside system
from that decision.

The activity's `effect` declaration tells recovery what is safe:

- `"read"`: a repeatable observation, like the example's receipt lookup.
- `"keyed"`: use the original invocation ID to look up an existing receipt
  or perform the operation idempotently. A new key is not a safe retry.
- `"reconcile"` (default): if the result is uncertain, reconcile it before
  further action. Do not repeat an irreversible effect on a timeout.

For mandatory verification, declare a second session, a pinned checker or
both on an agent:

```ts
const candidate = agent("candidate", {
  session: author, result: { commit: "string", tree: "string" }, deadline: "30m",
  verifier: { session: reviewer, prompt: "Review this candidate.", deadline: "1h" },
  check: { run: implementation("./checks.ts", "testTree"), deadline: "20m", effect: "read" },
});
```

This expands to ordinary plan nodes. `candidate.report` is the producer;
`candidate.verifier` (a different session) and `candidate.check` each read
that entire report and return outcome `accepted` with `{ ok: boolean }`.
Only declared steps run, in that order. A negative verdict aborts. After
positive verdicts a pinned decision named `candidate` publishes the original
report unchanged, including when it is a fork member. Include all these
effect IDs in simulator cases, not the intervening branch nodes. `check` takes `diagnostic` too,
[as an activity does](#unattended-recovery). A verifier
opinion does not certify a check: a trusted checker must itself validate the
claimed commit and tree against external evidence. A failed or missing mandatory
check cannot be resolved by entering a positive verdict by hand. The coordinator
accepts only the original verifier or checker evidence for success.

The supervisor invokes a pinned program in a separate Bun process. Standard
input is one JSON `{ id, inputs, fingerprint }` object, recursively frozen before the
function runs. The function may return a promise. Standard output is reserved
for exactly one JSON `{ outcome, output }` object; log to stderr. Record the
invocation, exact inputs, result or failure before acting on the result.
Cancellation and deadlines end the supervised process group and interrupt output
draining. Code that deliberately escapes that group must arrange its own containment.

## Unattended recovery

Pass `resolver: { pool: [reviewer, backup], attempts: 3, deadlineMs: 60000 }` in
the third argument to `workflow` to bound failure handling. Compiled plans name
sessions by ID. Without this option, intervention remains manual. A managed
`decide` uses its own pool and attempt bound. Other unhandled failures give the
resolver the original inputs, failure, node, attempt ID and journal location. Parallel arms
sharing a resolver wait for that session to retire within their own deadlines.
A new session cannot launch until cleanup of the old attempt has settled.

A resolver is asked to find why the attempt failed and to remove the cause itself when it can
do so in its working folder. It is told when the step cannot be run again, and why. It replies
with one JSON object: `{"action":"retry"}` once the cause is gone,
`{"action":"substitute","outcome":"accepted","output":{...}}` matching the node's contract, or
`{"action":"abort","reason":"..."}` when nothing it can change would let the run go on. The reason
is the run's `reason` in `seatd workflow show`, and the resolver effect's when only a parallel arm
gives up. Supply every field in `result` as an object in `output`, not a
quoted string. The coordinator also accepts one action-first object surrounded by
prose and unwraps one JSON-encoded output object. It never chooses between multiple
objects. Result types, outcomes and required verification evidence are still checked.

Set `recovery: "retry-only"` on an agent, activity or decision that must supply its own
result, such as an independent review. A resolver can request a retry or abort but cannot
supply the verdict. Allow at least two step attempts if a retry should be possible. A retry
cannot exceed the worker budget or repeat an uncertain non-idempotent activity. A decision or a
`read` activity has run as often as its `attempts` allow before a resolver sees it, so a resolver
can only substitute its result or abort.
Exhaustion, refusal or an expired human approval takes the enclosing failure edge
or aborts the run. Automatic recovery never grants a human approval.

A failed activity or decision reports its exit code. To include a short error explanation
in the durable case and resolver brief, set `diagnostic: "stderr"` **only** on programs
whose stderr is safe to share. The coordinator takes up to 1,024 characters, collapses
whitespace and withholds common credential markers. That filter is not a secret detector;
leave the option unset for private output. In a plan with a resolver, `seatd workflow check`
names the programs that leave it unset.

A session that was killed outright, or lost with the power, writes no end to its journal. When a
running step's journal has been quiet for two seconds, the coordinator asks the daemon about its
session, and once that is gone and the rest of the journal is read, the step fails as uncertain.

As host, `seatd workflow case-event ID 0` reads the first committed opening or
expiry. Use the returned cursor for the next event. With none available the call
waits for a change or 20 seconds, returning the same cursor if nothing arrived.
The cursor survives a restart.

## Changing the plan of a running workflow

`seatd workflow migrate ID PLAN --from DIGEST` moves a run to another plan while nothing is
running in it. When steps were renamed or their results changed, say so in the new plan:

```ts
export default workflow("review", flow(/* … */), {
  migrations: [{
    from: "0f3a…",                                       // the digest of the plan the run has now
    nodes: { write: "draft" },                           // old name: new name
    outputs: { draft: { text: { from: "body" }, kind: { value: "note" } } },
    counters: [{ node: "gate", outcome: "rejected", to: { node: "review", outcome: "rejected" } }],
  }],
});
```

`outputs` goes by the new names, and a field it does not list keeps its value. A bounded edge keeps the
passes it has used under the step's new name; `counters` moves them elsewhere, or drops them with
an edge that is gone, and never lowers them. The whole change is worked out on a copy and refused if a result
does not fit, an answered or open question, a `decide` step or a failure somebody settled by hand would have been
about other values, a budget would be handed back or
the translator differs. The run records what changed, by digest.

## Verification and cases

`@seatd/workflow/compiler` exports `buildWorkflow(path): Promise<WorkflowPlan>`.
`@seatd/workflow/plan` exposes the [version 1 types](../packages/workflow/src/plan.types.ts).
`@seatd/workflow/verify` provides `validOutput(schema, value)` and
`verifyPlan(value)`. A failed check includes a diagnostic code, message and
counterexample trace. A successful check includes the validated plan, peak
demand, properties proved, declared case names and external assumptions.

The verifier replaces counted jumps with exhaustion routes to detect residual
cycles. It follows choices using the tested boolean and string values, tracks
published versions and receipts and compares the session demands of concurrent
arms. Demand is a conservative upper bound: after a counted edge has been
traversed the verifier considers earlier exhaustion as well as further repeats
when proving safety. It cannot prove a program is pure, that an adapter is
installed, that someone will respond, or that external work will succeed.

A case names an ordered sequence of accepted facts, expected effect IDs in
dispatch order and an expected `end` or `abort` status. Each fact supplies
`node`, `outcome`, `output` and a human responder's `role` where applicable.
Optional `initial` facts seed the simulator, not gate approvals. Check validates
case declarations; only test executes the traces. The two examples include
both successful and unsuccessful cases, including a correction, a rejection,
budget exhaustion and a skipped human response.

For a recorded agent turn include `journal: { source, sender, actionId, generation, ndjson }`
on its fact. The recording must include the entire contiguous, sealed v2 journal without a gap.
Its input must match the generated brief, with the recorded action ID, not just the prompt.
The simulator checks confirmed entry, the opener and final reply, unsettled prompts and
foreign contributions. [The example tests](../apps/workflows/e2e/recorded-examples.e2e.test.ts)
capture every agent turn through the live ACP adapter and a deterministic protocol peer.

Replay recomputes the original pinned decisions, rejecting a recording that claims a different
answer. It then runs the edited pure decisions and stops at an unknown external outcome if
the node, session template, input values or accepted versions no longer match. Artifacts get
`{ id, inputs, fingerprint }`: a keyed activity must use this id to look up or create its
receipt, and reject a conflicting fingerprint. An attempt ID is not a replacement key.

## Managed program endpoints

Supply an `endpoint` in the independent program objective. It contains a managed `template`
(id, absolute cwd, workspace, argv and adapter), the expected `catalog` (adapter and revision),
an exact list of ordinary `actions` including duties, and a positive `cleanupMs` budget.
Build again to switch between version 2 (local outbox) and 3 (managed). Verify the plan and
objective together. Simulation uses the same rules and fixture reports, without starting a process.

Run managed batches through the authenticated program host, not the offline writer. The host saves a
launch key before reserving capacity. It requires a scoped launcher and a ready registration
before assigning work. The executable adapter must declare each action with required fields
`id: string` and `request: object`. The ID hashes the JSON pair of run and logical operation.
Forward that identity to the program. Emit a protocol fact named `application` with required
`id: string` and `receipt: object`. Include the original request in the receipt along with
application ID, outcome and any declared results. A transport acknowledgement alone does not
advance a rule. See the [executable example](../apps/workflows/e2e/_endpoint-peer.ts).

Inspect the run with show. Recovery looks up the original action rather than repeating it.
Cancel withdraws the run; retirement is separate from its disposition. If cleanup fails, keep
the original store and recover against the same daemon. Drain managed runs before downgrading.

## Bounded program items

With the program service running on a private root, submit an endpoint plan and a JSON worklist:

```sh
seatd workflow batch plan.json work.json --spec objective.json --root "$ROOT" --id proofs
seatd workflow show proofs --root "$ROOT"
seatd workflow withdraw proofs cover --root "$ROOT"
```

```json
{"version":1,"capacity":1,"maxActions":4,"slots":[{"id":"cover","subject":"front"},{"id":"index","subject":"back"}]}
```

Each item gets its own run, assignment and deadline. Admission reserves the full action bound,
including settlement duties. Duplicate keys fail before launch. A queued item has no process.
Withdrawing an item stops only its endpoint. Use cancel on the batch to withdraw all items.
The coordinator keeps a slot charged through retirement. A quarantined item still counts:
inspect its evidence before reconciling it. It is never retried under a fresh key automatically.

For a shared provider, include a `service` object with `id`, `revision`, `capacity` and `queue`.
The coordinator rotates between waiting clients. The adapter sends the request ticket to
the independently owned provider. Return the actual revision as `receipt.served`; changing
the echoed ticket or serving a different revision cannot satisfy the request. The provider
owns withdrawal on client disconnect. Do not put service credentials in a manifest.

On workflows.sock, give show or replay the batch `id` and the optional `slotId` key to read
one history. Use observe with that pair to submit evidence. An ordered observation has a
one-based `sequence` per producer generation. Retry the same bytes after pressure clears;
a sequence gap is not an acknowledgement. Read cursors, then send project with
`projection: {consumer, through}` to advance that reader through a committed revision.
Neither operation dispatches work.

Use `--slot SLOT` with show, replay, observe, project or cursors to select a batch member.
An interrupted retirement remains charged. Recover the batch to finish cleanup, or restart
its program host. If the proof is still disputed after retirement, the host may explicitly
abandon the result with `seatd workflow --root DIR abandon ID SLOT RUN`. Use the original
member run from show. This frees capacity only after verified retirement, preserves the
uncertain disposition and issues no replacement request.

## Attached programs

A managed Program v2 objective declares an `extension` with `maxProposals`, `maxActions`,
`maxChildren`, `maxDepth` and a list of `ports`. Each port pins an `id`, a child objective,
the allowed `actions`, a positive `reserveMs` for the parent and optionally a successor role.
Declare the corresponding required evidence with the same id and producer and generation 1.
The parent remains responsible for checking the returned application reference. The child gets
the original subject and its own scoped endpoint, never the parent's control authority.
See the [printer example](../apps/workflows/e2e/_attachment.ts).

Use the authenticated program service. The host checks the proposed plan against the declared
objective and reserves its subtree. Registration does not launch it. Here the parent is still
waiting at journal revision zero. Retry with the same trigger and plan after a lost response.

```sh
seatd workflow --root "$ROOT" attach edition sheet first-print 0 print.json
seatd workflow --root "$ROOT" links edition
seatd workflow --root "$ROOT" trigger edition sheet first-print 1
```

To transfer the right to trigger **instead** of starting the child directly:

```sh
seatd workflow --root "$ROOT" prepare edition sheet first-print 1
seatd workflow --root "$ROOT" ready edition sheet first-print 1 --role editor
seatd workflow --root "$ROOT" barrier edition sheet first-print 1
seatd workflow --root "$ROOT" activate edition sheet first-print 2 --role editor
seatd workflow --root "$ROOT" trigger edition sheet first-print 2 --role editor
```

The incumbent freezes at preparation. The durable barrier fences epoch 1 even across restart.
Only the named role can activate. This transfers an unstarted obligation at its sole receiver,
not ownership of a remote process already writing. Cancel the root to withdraw its subtree.
A nested attachment names the child ID from links, not a guessed seat or process ID.

## Program observations

A host may grant an existing run an optional reader. No changes to the program or its
operational decisions are needed. The authenticated workflow service accepts these commands:

```sh
seatd workflow --root "$ROOT" subscribe RUN profile.json
seatd workflow --root "$ROOT" annotate RUN observation.json
seatd workflow --root "$ROOT" deltas RUN gauges 1 0 32 --role auditor
seatd workflow --root "$ROOT" ack RUN gauges 1 7 --role auditor
seatd workflow --root "$ROOT" revoke RUN gauges 1
```

Example profile:

```json
{"id":"gauges","revision":1,"reader":"auditor","fields":["phase","operation","receipt.fields.stable","annotation.fields.band"],"retention":64}
```

Read from zero, then from the returned `through`. Acknowledge only a page your consumer
has persisted. Pages have `head`, `acknowledged`, `through`, `deltas` and an optional
inclusive `gap: {from, through}` when history is outside the granted window. Each subscriber
revision has its own position. A slow or revoked reader never holds up dispatch.

Choose exact paths, not wildcards. Fields include input.kind, phase, event, rule, selected,
disposition, operation, action, receipt.outcome, receipt.served, selection.decision,
selection.revision, selection.checkpoint, selection.option, values.NAME, receipt.fields.NAME,
receipt.findings.NAME and annotation.fields.NAME. A field is returned under its flat path.
Limit pages to 64 changes, profiles to 32 fields and retention to 4096 positions.

A host annotation supplies `key`, positive `version`, `operation`, `kind` and scalar `fields`.
Use an operation from a committed receipt on this run. The first observation adds membership;
an incompatible observation of the same identity retracts it once and records a dispute.
It does not replace the operational verdict. A mandatory result belongs in a checked effect.

## Bounded choices

A Program v2 objective may pin a policy at a named choose rule with verified requests, composing freely with batches, extensions, and confinement.
Declare `rule`, `role`, `checkpoint`, a list of `visible` state keys, `limit` and `mode`.
In control mode the host waits at a durable menu until the deadline. In shadow mode the
ordinary boolean decides and a policy answer is recorded separately for comparison.

```sh
seatd workflow --root "$ROOT" menu RUN --role operator
seatd workflow --root "$ROOT" select RUN selection.json --role operator
seatd workflow --root "$ROOT" decisions RUN
```

Return only the menu's run, decision, revision and checkpoint with option yes or no.
Only the host receives the outbox: recover the run for a local request. A managed
endpoint continues automatically. Replay consumes committed decisions; simulation accepts
an ordered `selections` array in its fixture. See the [socket example](../apps/workflows/e2e/policy.e2e.test.ts).

Host routes can prohibit an action or redirect an intermediate request to a compatible
declared binding. A prohibition wins over a redirect. A final proof or settlement cannot be
substituted. Rebuild with the independent objective to change versions. This version is
for standalone programs, not a child or a batch template.

## Confined transforms

Use a Program v2 objective with a confined endpoint (`confinedEndpoint` or OS-level confinement).
Supply `endpoint: confinedEndpoint({id, bytes, cleanupMs})` from
`@seatd/workflow/reactions`. The host pins up to 32 KiB of Core WebAssembly in the plan.
Use the scoped managed service, not a local outbox. A parent can offer this objective at an
extension port and check the artifact independently.

The guest imports only `seatd.memory` (one page, maximum one), exports only
`transform(i32) -> i32`, and has no start function or tables. Read the supplied number
of UTF-8 bytes at offset zero. Return the byte count for UTF-8 output at the same offset.
Each direction is limited to 4096 bytes. The VM and its memory are single use.

Read the artifact ID, content and digest in the authenticated host’s show response. For a child, use links on the parent after the port has returned.
Cancellation fences writes before retirement. An interrupted claim without a committed
artifact is quarantined; recovery never transforms the subject a second time.

## Portable authoring libraries

Import `fragment`, `compose` and `effectPort` from `@seatd/workflow/fragments`.
A fragment scopes a snapshot of a program's declarations. Composition prefixes private state
and rule names, but preserves public events, actions and payload keys. A nested declaration
does not start another interpreter. The host objective still sets the legal outcomes and
proof. See the [lamp examples](../examples/workflows/portable/README.md) for a plain host,
two wrappers, and equivalent interactive and native trials.

Only build accepts `--modules FILE`: an array of `{name, abi: 1, source}` entries, where
source is trusted TypeScript text. The program, workflow and fragments SDK paths are
reserved. The resolver does not install missing modules. The same optional array is the
second argument to buildSource and buildWorkflow. Workspace libraries expose their source
types to editors. The optional `@seatd/gym` library constructs an ordinary program, objective
and batch. It supplies no executor. Use `--map PATH` to inspect the plan digest, implementation
pins, generated identities, reads and assumptions. The map carries no authority.

## Evidence and allocation pages

A host may add `signals` to the observation profile. Each channel pins the action, a granted
receipt field or host annotation kind, an exact scalar mapping and units. For example:

```json
{
  "id":"meter","revision":1,"reader":"auditor","retention":128,
  "fields":["receipt.fields.lit","annotation.fields.id","annotation.fields.actor",
            "annotation.fields.role","annotation.fields.checkpoint"],
  "signals":[{"id":"light","action":"inspect","source":"receipt","field":"receipt.fields.lit",
    "values":[{"when":true,"label":"bright","value":1},{"when":false,"label":"dark","value":0}],
    "units":"marks","decision":{"kind":"assignment","role":"operator","checkpoint":"v1"},"required":true}]
}
```

Use a verified application receipt, not inferred output. For a receipt channel the host
annotates the same operation and input version with key `app:` followed by the lowercase SHA-256 hex digest of the UTF-8 JSON string encoding of the application identifier,
with kind `assignment` in this example, and fields `id`, `actor`, `role` and `checkpoint`.
For a delayed report, set source to `annotation`, declare a distinct kind and grant
`annotation.fields.NAME`. Use the same key for that report and its decision.
A host annotation is an attestation by the host, not a credential passed by the program.

Use the Layer-2 `@seatd/signals` subscriber over the Layer-1 post-commit tap delta feed
(`seatd workflow --root "$ROOT" deltas RUN meter 1 0 32 --role auditor` / `ack`) to compute
signal mappings, label joins, and credit allocations in a subscriber-owned store outside
`workflows.sqlite`.

Pass the last `through` as the next offset. The response contains `head`, `through`,
`changes`, `gaps` and `ready`. A catching-up page may advance the source frontier without
producing a change. Store each page with its cursor. A negative sign withdraws membership;
it is not a negative score. A zero value is still an allocation. Use the semantic ID, not
the subscriber, to deduplicate deliveries. A disputed label does not count as a loss.

Readiness belongs to this evidence objective. A required allocation waits for its decision;
the work and other subscribers do not. Missing evidence is not a verdict. Revoking the
subscription stops delivery without deleting the evidence or repeating an operation.

The first host approval pins the channel meaning for the run, including the mapping, units
and recipient contract. Give a new interpretation a different channel ID. A revision may
change its delivery or readiness requirements, not revalue the same channel. Allocation
pages replace operation addresses with SHA-256 digests unless `operation` is explicitly granted.
The receipt-derived subject in those pages is the exact key to use for its decision annotation.
