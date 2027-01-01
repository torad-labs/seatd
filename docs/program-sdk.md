# Program SDK

[Developer guide](development.md) · [Language](../wiki/Language.md) · [Extending Seatd](../wiki/Extending-Seatd.md) · [Offline handbook](handbook.html) · [CLI](cli-reference.md#programs) · [Examples](../examples/programs/)

Seatd runs ordinary executables and reactive programs that coordinate them — **a program for any program**, where **every node in a Seatd program can itself be a full-functioning Seatd program**. A shared service (such as a resident GPU trainer or catalog) keeps handling ticketed requests across runs and child trees. Any routing decision can start deterministic (`match`) and progressively delegate to or train a policy model (`choose` + `servedCheckpoint`). Multi-day self-improving organisms, dynamic child sub-programs (`attach`), evaluations (`@seatd/gym`), and causal credit pipelines (`@seatd/signals`) all compile down to the same events, authority checks, and journal.

## Start with one command

```sh
seatd run --id notes bash
seatd attach notes
# After detaching:
seatd stop notes
```

No TypeScript, profile or custom adapter is required. Use an executable name, an absolute path or a path relative to the working directory. The following arguments are argv, not shell source.

Use `seatd run --command ./tool.ts --id literal` to pass both trailing words to the executable. With `seatd run --program tool.ts` the file is a trusted declaration. In the SDK the two request shapes are `{id, argv, cwd}` and `{id, plan, subject, objective?}`. Submit one or the other. Each command is compiled to a checked PTY program; the ID also names the interactive seat. The run returns once bound; an exit is a separate observation.

## Subscribe to an outcome

Save this as `read.ts`. The built-in stdio driver sends one JSON line to `cat`. Its exit status selects a declared outcome. The reducer saves the returned text; only the successful outcome permits success.

```ts
import { cap, on, program, reduce, stop } from "@seatd/program";

const reader = cap.program("reader", {
  cmd: ["cat"],
  io: "stdio",
  actions: {
    read: {
      input: { code: "string" },
      outcomes: { Read: { stdout: "string" }, Failed: {} },
    },
  },
});

export default program({
  name: "reading",
  caps: [reader],
  initial: { last: "" },
  limit: 1,
  timeoutMs: 30_000,
  rules: [
    on({ when: "program.started", requests: [reader.actions.read] }, start =>
      reader.actions.read({ code: start.subject }),
    ),
    reduce("Read", (_, result) => ({ last: result.stdout })),
    on({ when: "Read", stops: ["success"] }, () => stop("success")),
    on({ when: "Failed", stops: ["failure"] }, () => stop("failure")),
  ],
});
```

```sh
seatd check read.ts
seatd run read.ts P42 --id shelf1
seatd inspect shelf1
seatd replay shelf1
```

For an offline rehearsal, save `{"subject":"P42","reports":[{"application":"r1","outcome":"Read","fields":{"stdout":"sample"}}]}` as `case.json`.

```sh
seatd build read.ts -o read.plan --map read.map.json
seatd test read.plan case.json >history.json
seatd replay read.plan history.json
```

Build, check, test and run accept trusted TypeScript source directly — including imports from both `@seatd/program` and `@seatd/gym` (`organism`, `lesson`, `environment`, `episode`, `exercise`, `trials`, `trainingReview`) without extra `--modules` flags; use a compiled plan to work with data alone. Blocking lifecycle commands (`seatd run`, `seatd batch`, `seatd reconcile`, `seatd take`, and `programs.run` / `programs.batch`) wait until the run or batch settles with no 180-second cutoff; pass `--timeout DURATION` (for example `30s`, `5m`, `24h`, or `0`) when a caller wants an explicit client wait bound. The compiler lowers the arrows into a version 2 plan. A handler returns a proposal, not a promise or a process. It may read its event and declared state, not the clock, network or filesystem. Keep those operations inside executables.

A JSON file from `buildSource` (the `--build-source` compiler output) contains
rules, not a compiled bank. You can pass it directly to `seatd check source.json`
or `seatd run --program source.json`. Seatd compiles the rules against the
supplied objective or derives one as it would for TypeScript. For offline
replay, save the canonical plan with `seatd build read.ts -o plan.json`.

For one wake, use [`delay`](../examples/programs/delayed-label.ts). A keyed
rule can replace that wake with another delay. The new deadline applies even
if both rules leave the run waiting. For repeated events, pair a timer or
command stream with a declared [awakeable port](../examples/programs/stream-label.ts)
or keyed scope. A child's wait expires independently of the outer run timeout.

## Who decides what counts?

For a trusted launch the compiler can derive the objective. An independent caller can instead supply `seatd check read.ts --objective caller.json` and `seatd run read.ts P42 --objective caller.json`. That file pins allowed actions, outcomes, budget, capabilities and proof. A child's declaration does not grant it access to the parent's resources. Retain the original plan and objective for replay.

Use `buildProgram(path, objective?)` from `@seatd/program/compiler` for TypeScript. The data APIs `compileProgram(source, objective?)` and `verifyReactions(plan, objective)` live in `@seatd/program/reactions`. Never dynamically import a handler module to execute a reaction yourself.

## Use one client

The same authenticated `SeatdClient` that drives seats also operates programs. For a connected host client and a compiled plan:

```ts
const id = "shelf1";
const admitted = await client.runProgram({ id, plan, subject: "P42" });
const runs = await client.listPrograms();
const explanation = await client.inspectProgram({ id });
```

Use `replayProgram` for recorded decisions and `stopProgram` to withdraw work. A policy role uses `programMenu` and `chooseProgram`; a subscriber uses `programEvents` and `ackProgramEvents`. These operations use the same client, credentials and socket address. Each program request uses its own short-lived connection to that daemon. For a role, pass both its `role` and its matching `token` to `createSeatdClient`; a name alone confers no authority.

Use `client.programs` for the full interface. Batch controls include `withdraw`, `abandon` (with the original run), `cursors` and `project`. For children, `attach` records a plan; `trigger` starts it. Use `links` to inspect membership, `prepare`, `ready`, `barrier` and `activate` to transfer ownership, and `cancelChild` with the current epoch to stop just that child. `inventory` and `archive` act on the selected store. `inspect` returns causal information; `show` reads the stored run. Both `inspect` and `show` (as well as `reconcile` and batch views) report `isSubtreeRetired` (and `unretired: [{ id, kind, reason }]` when `false`) across the entire descendant tree (attachments, batches, slots, superseded replacements, spawned loops, and `heldBelow`), and read-only inspection (`inspect`, `show`, `replay`, `cursors`, `link links`) accepts daemon-minted `child:<uuid>` and `batch:<uuid>` IDs directly.

A program-only consumer can import `connectPrograms` from `@seatd/client/program-client` (the older `workflow-client` import still works). Pass the actual socket path. When discovering a nondefault listener from a root, use `resolveDaemonSocket(root, files)` from `@seatd/client/daemon-address` with the host’s file adapter. Only an absent record selects the default. A stale or unsafe record is an error, not permission to try a different listener.

## Choose a binding

| Need | Declaration | Evidence |
| --- | --- | --- |
| One process per request | `cap.program` with `io: "stdio"` | Exit status, bounded stdout and output digest. A JSON object can supply named fields. |
| Persistent peer | `io: "jsonl"` | One line with `id`, `name`, `arguments` and `subject`; reply with the same `id`, an allowed `outcome` and its `fields`. |
| Terminal or agent | `io: "pty"` or `io: "agent"` | Terminal or turn evidence, not just a successful launch. |
| Shared catalog | `cap.service` and a scoped client | A ticket and the revision actually served. |
| Nested loops & child runs | `cap.subprogram` (`run`, `spawnLoop`, `cancelLoop`) | Grant-verified (`extension.ports` matching `cap.id`, shared parent escrow) child run/batch supervision, crash-safe `scope.keyed` wake events, and automatic subtree/service teardown on `cancelLoop` or parent settlement. |
| Human decision | `mode: "attended"` and a human policy | A selection for the open menu and checkpoint. |

See [two Unix commands](../examples/programs/dispatch.ts), [the shared service](../examples/programs/service.ts), [its JSON lines peer](../examples/programs/catalog.ts), [the attended program](../examples/programs/attended.ts), [the self-healing zero-cap supervisor](../examples/programs/self-healing-supervisor.ts), [the capacity-governed job coordinator](../examples/programs/capacity-job-coordinator.ts), [the multi-stage RSI lab](../examples/programs/multi-stage-rsi-lab.ts), and [the living self-evolving organism](../examples/programs/living-organism.ts). A cluster owns its seats and borrows clients. Its wires describe allowed connections, not permission to control another member. Set action and wall-time limits together. Cleanup drains dependents before providers.

Set `sandbox` on a cluster to supply the default for its `cap.program` and `cap.agent` seats, for example
`sandbox: { profile: "worker", readOnlyPaths: ["/data"] }`. A seat's explicit sandbox replaces this default.
Sibling clusters can use different defaults. Borrowing a service does not change its confinement.

For an `onExit` cleanup, `reads` and the payload capture values when the duty is registered. Use
`lateReads` for state that changes later, such as an identifier returned by the acquisition itself:

```ts
pool.actions.acquire({}, {
  onExit: [pool.actions.release({}, {
    reads: { pool: "poolName" },
    lateReads: { leaseId: "activeLease" },
  })],
})
```

The keys name arguments; the strings name state fields. Include both fields in the rule's explicit
`reads` list if it has one. Late values override captured arguments at the first drain claim. Recovery
uses that exact request, not a second read of the state. Because `lateReads` resolves at drain time
rather than acting as an acquisition predicate, make the cleanup action idempotent and treat an empty
identifier (`""`, when acquisition was denied/lost or the resource was already released explicitly) as a
harmless success no-op. Note also that `cap.service({ lease: "request" })` releases the service's RPC
invocation slot after each call, not a logical grant inside the service: release logical grants explicitly
as soon as work settles (before long external approvals), and keep `onExit` as the crash safety net.

The stdio driver captures a bounded UTF-8 prefix and reports the complete stream’s `outputBytes` and `outputDigest`. It parses JSON only from complete output. A tool’s own JSON field named `truncated` keeps its value; otherwise that field describes the capture.

A replacement fences the old key before interrupting its owned stdio invocation or targeting a supported agent turn. For a JSON lines tool or custom adapter without targeted cancellation, reconciliation waits within the run deadline. A revoked confined operation may remain unresolved; a successor cannot use it as proof. A shared ticket never authorizes stopping the provider. For a custom adapter, targeted cancellation depends on the verified agent-turn catalog advertising `prompt` and `cancelTurn`, not the capability label. Only a matching original application receipt can record a cancelled turn. It remains late evidence, never proof for the replacement.

An explicit `stop("failure")` may abort while a `spec()` monitor is hot. It does not certify a success
label, make a wait with no route to cold valid, or allow an unbounded hot cycle.

An expiring wait can end in failure or exhaustion without proving success, including through a named expiry handler. A retry must spend a finite allowance. A success path must still satisfy the monitor and all required receipts. A policy that forbids a mandatory settlement duty is rejected before launch.

A service client can rebind to a replacement provider only before a fresh claim. Delivery and recovery of an outstanding operation stay pinned to the original provider by default. When an action on a `cap.service` is explicitly idempotent, declare `onProviderLost: "OutcomeName"` on that action (pointing to a declared non-proof outcome accepting empty or `{ providerLost?, reason? }` fields, optionally paired with `retry: { retryOutcomes: ["OutcomeName"], ... }`): if the provider dies or is retired mid-call, Seatd journals that typed outcome instead of faulting the calling run so the program (or its retry rule) can re-acquire a fresh provider generation and reconcile safely. Non-service capabilities and unmarked service actions remain fail-closed.

A stream gap that could hide a required observation still missing from the current evidence set invalidates that set as `withdrawn`. A later event cannot fill the gap. A gap confined to an unrelated channel does not invalidate the proof.

### Budgets, retries and refusals

The issuing rule determines the charge. Each committed request counts once against the cluster that defines the rule and each ancestor. A parent rule borrowing a child's action does not spend the child's budget unless the rule also belongs to that child. A binding-only group meters requests to its owned bindings. A nested cluster does not enlarge its parent’s budget. The earliest applicable deadline runs from admission, not from a retry. Reopening the journal preserves time and action charges. Pass a stable `eventId` to `programs.keyed` for each source event within a run, scope and key. Distinct IDs permit repeated event names and identical values. Without an ID, the event name identifies the delivery. A duplicate keyed delivery with identical fields does not start a second operation. Reusing that identity with different fields is a conflict.

To handle transient tool or service failures without wrapping commands in shell `sleep` loops, declare `retry` directly on a capability action (`retry: { maxAttempts: 3, backoffMs: 1_000, multiplier: 2, maxBackoffMs: 10_000, retryOutcomes: ["StepFailed"] }`). Each retry attempt is journaled with its own deterministic operation sequence and `notBefore` backoff timestamp, counts against the owning cluster and run action budgets, survives daemon restarts mid-backoff, and replays offline with zero external dispatch.

To handle an explicit policy refusal, declare the named refusal outcome on the action and provide a controller for it. The refusal does not dispatch the action, generate a receipt or satisfy a proof requirement. Cancellation and replacement reconcile outstanding applications by the original operation ID; late evidence does not reopen the old branch.

## Integrate an existing owner

Use `callerAction` for work the submitting caller owns. The request keeps its external name, such as `draft`, and never runs on a seat. A mixed plan may also launch managed capabilities. Give caller actions names distinct from both qualified and bare capability actions. The host answers only the current caller request; managed effects still require evidence from their own endpoints. In TypeScript, list the action in `requests` and call it with typed event data:

```ts
import { callerAction, on } from "@seatd/program";

const draft = callerAction("draft", { topic: "string" });
const requestDraft = on({ when: "program.started", requests: [draft] }, start => draft({ topic: start.subject }));
```

When constructing an intent synchronously, use `draft.from({ topic: "topic" })`. The value names a state key to read, not a literal or an event field.

Use `programAction` instead when the launch objective decides who handles an action. For example, a portable fragment can run with a host-supplied endpoint. A mixed objective must pin `caller: true` on each caller-owned effect. An action cannot change ownership through a redirect.

In an `on` constructor, you can use a `programAction` handle's key or return its `.from()` intent directly. You can also prepare the intent once and return it from the constructor:

```ts
import { on, programAction } from "@seatd/program";

const send = programAction("send", { subject: "string" });
const pending = send.from({ subject: "topic" });
const dispatch = on({ id: "dispatch", when: "Ready" }, ({}) => pending);
```

Here `({}) => send.from({ subject: "topic" })` and `({ request }) => request(send.key, { subject: "topic" })` produce the same request. Named import aliases and SDK namespace imports work too. Keep the handle, state-key mapping and saved intent immutable, including through aliases.

A constructor factory may take an immutable configuration object, port or declared tool handle. Every call site must supply a value the compiler can inspect. An SDK action named `push` or `set` is a request, not a write to the handle. Writes through containers or destructured aliases still invalidate a capture.

Use `for (const tool of [first, second])` to build rules that call SDK actions in a loop. The compiler checks every element of the literal array. For a computed iterable, pass declared handles directly to a factory instead. A `var` initializer that reuses a captured parameter name counts as a write, even inside a loop.

If another application already owns a side effect, keep that ownership. The [campaign](../integrations/campaign/) requests checked work on a pinned tree. The [research program](../integrations/research/) waits for independent approval and a final receipt. Neither should infer acceptance from a worker exiting. Return the original request, stable application identity, outcome and matching fields. After a lost reply reconcile by operation identity; replay never dispatches a write.

The daemon admits worklists, handovers and observers on the same socket as individual runs.

## Bounded program items

With the program service running on a private root, submit an endpoint plan and a JSON worklist:

```sh
seatd batch plan.json work.json --objective objective.json --root "$ROOT" --id proofs
seatd show proofs --root "$ROOT"
seatd withdraw proofs cover --root "$ROOT"
```

```json
{"version":1,"capacity":1,"maxActions":4,"slots":[{"id":"cover","subject":"front"},{"id":"index","subject":"back"}]}
```

An optional `completion` object in the worklist pins `maxReplacements`, `stopAfterSuccesses` and `minimumSuccesses`. Replacement spends a fresh identity only after clean retirement proves no work was issued. A verified loss is never retried. An authorized early stop drains the active prefix; only untouched suffix slots are skipped. The success minimum is independent of that stop target. Read the raw counts, including invalid and unresolved slots, before filtering.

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

On the daemon connection, give show or replay the batch `id` and the optional `slotId` key to read
one history. Use observe with that pair to submit evidence. An ordered observation has a
one-based `sequence` per producer generation. Retry the same bytes after pressure clears;
a sequence gap is not an acknowledgement. Read cursors, then send project with
`projection: {consumer, through}` to advance that reader through a committed revision.
Neither operation dispatches work.

Use `--slot SLOT` with show, replay, observe, project or cursors to select a batch member.
An interrupted retirement remains charged. Recover the batch to finish cleanup, or restart
its program host. If the proof is still disputed after retirement, the host may explicitly
abandon the result with `seatd --root DIR abandon ID SLOT RUN`. Use the original
member run from show. This frees capacity only after verified retirement, preserves the
uncertain disposition and issues no replacement request.

## Attached programs and fractal program nodes

Every node in a Seatd program can itself be a full Seatd program: an inline `cluster` unit (`Unit extends Source`), a composed `fragment`, an asynchronous child loop waking its parent via `seatd keyed` / `seatd awake`, or a **verified attached child program or batch (`attach`)** — including one **synthesized at runtime by an agent**.

A managed program objective declares an `extension` with `maxProposals`, `maxActions`,
`maxChildren`, `maxDepth` and a list of `ports`. Each port pins an `id`, an immutable child objective (`child`),
the allowed `actions`, a positive `reserveMs` for the parent and optionally a successor role, `deniedPaths`,
`isOpenTopology`, and `realmPolicy`.

Use `childPort(id, childSourceOrPlan, options?)` and `extensionBudget(entries, options?)` from
`@seatd/program` instead of hand-stripping `__source_*` keys or computing escrow totals by hand:

```ts
import { attach, childPort, extensionBudget, instantiate, on, program } from "@seatd/program";

const workerPort = childPort("worker", workerProgram, { reserveMs: 5_000 });

export default program({
  name: "zero-cap-supervisor",
  mode: "service",
  // Pure orchestrators need no dummy cap.stream: extension ports alone make a program managed.
  limit: 2,
  timeoutMs: 3_600_000,
  extension: extensionBudget([{ port: workerPort, count: 2 }]),
  effects: {
    worker: {
      input: { proposal: "string" },
      outcomes: { workerDone: { child: "string" }, workerRefused: { reason: "string" } },
    },
  },
  initial: { generation: 1 },
  rules: [
    on({ when: "program.started", reads: ["generation"], attaches: ["worker"] }, (_, ctx) =>
      attach("worker", { proposal: instantiate(workerProgram, { generation: ctx.state.generation }) }),
    ),
    // ...
  ],
});
```

`extensionBudget` accepts bare `ExtensionPort` values or `{ port, count?, maxBatchSlots? }` entries
and computes the exact `maxProposals`, `maxChildren`, `maxActions`, and `maxDepth` matching Seatd's
static and runtime escrow rules across nested children and `batchFrom` waves. A pure orchestrator or
supervisor program with `caps: []` and `extension.ports.length > 0` runs directly on the managed
program host without needing a dummy capability or `cap.stream`.

Each attachment reserves its worst-case action cost before launch. After a clean return, only
the actions used by the child and its descendants stay charged to `extension.maxActions`.
A fault, cancellation or incomplete return keeps the reservation. Neither proposal attempts
nor child counts are refunded. With `--signals`, an authorized `operation.decision` report can
credit a parent choice through the attachment, including through a batch slot.

For an initial wait (where multiple heterogeneous children can run in parallel before the parent starts), declare required evidence with that `id`, `producer` and `generation: 1`. For a **mid-run dynamic expansion**, declare the port and its typed success/refusal outcomes in `effects`, then issue `attach` from a rule:

```ts
import { attach, on, port } from "@seatd/program";

const DrillBranch = port<{ proposal: string; batch: string }>("drillBranch", {
  proposal: "string",
  batch: "string",
});

// Expand dynamically when a hard problem requires an agent-authored child program or practice batch:
const expandRule = on({ when: "BranchSynthesized", attaches: [DrillBranch] }, (plan) =>
  attach(DrillBranch, { proposal: plan.proposal, batch: plan.batch }),
);
```

At runtime (`link-proposal.sqlite.ts` and `spawned-loop-proposal.ts`), `proposal` in `attach` and `cap.subprogram` (`run` / `spawnLoop`) accepts:
- **Parameterized sub-programs via `instantiate(childTemplate, { era: ctx.state.era, focus: event.gap })`:** Strips compiler location metadata and merges typed runtime `initial` state overrides into a `Source`, `ProgramPlan`, or `LessonPlan` with zero manual JSON string concatenation. Imported child modules may call normal build-time helper functions (such as reading env/config bindings) while keeping top-level template bindings immutable and frozen at build time.
- **Runtime `.ts`-authored Seatd programs via `tsProposal(pathOrCode, { initial, kind })` (or a `.ts` path):** Compiles an agent-authored TypeScript Seatd program (using `@seatd/program` and `@seatd/gym`) inside an OS-confined (`bwrap`/Seatbelt), network-isolated subprocess with `root` and all port `deniedPaths` (`sealedPaths`) kernel-masked into pure `Source` / `ProgramPlan` data before `verifyLink` admission.
- **Data-only `ProgramPlan` / `Source` / `LessonPlan` JSON or `{ artifactId }` committed over `SEATD_BROKER_FD`.**

Seatd never dynamically `import()`s or executes arbitrary JavaScript inside the coordinator: `verifyLink` checks every child against the parent's pinned `port.child` `CheckObjective` (`actions` and `realmPolicy` subsets, `timeoutMs + cleanupMs + reserveMs`, required proof, and `isSealed: true` monitors).

- **Easy iterations skip `attach` completely** (`0` child processes spawned).
- **Hard iterations can expand the same port repeatedly:** Each rule-issued `attach` mints its own `continuation:sha256([port, operation])` slot, up to `maxProposals` and `maxChildren`.
- **Recursive subtrees (`maxDepth >= 2`):** When `port.child` declares its own nested `extension` ports, an attached child Seatd program can dynamically attach **grandchild Seatd programs** within its escrowed share of the ancestor's budget.
- **Typed refusals and automatic contraction:** An invalid or over-budget agent proposal never crashes the parent — it debits one proposal and delivers the port's typed `refused: { reason, status: "refused" }` outcome. When a child program or batch settles, Seatd retires all its owned seats, pipes, sandboxes, and borrowed `cap.service` tickets automatically, collapsing the branch down to one verified receipt in the parent journal. The child gets the original subject and its own scoped endpoint, never the parent's control authority. See the [printer example](../apps/programs/e2e/_attachment.ts) and [confined runtime synthesis](../apps/programs/e2e/_curriculum-program.ts).

Use the authenticated program service. The host checks the proposed plan against the declared
objective and reserves its subtree. Registration does not launch it. Here the parent is still
waiting at journal revision zero. Retry with the same trigger and plan after a lost response.

```sh
seatd --root "$ROOT" link attach edition sheet first-print 0 print.json
seatd --root "$ROOT" link links edition
seatd --root "$ROOT" link trigger edition sheet first-print 1
```

To transfer the right to trigger **instead** of starting the child directly:

```sh
seatd --root "$ROOT" link prepare edition sheet first-print 1
seatd --root "$ROOT" link ready edition sheet first-print 1 --role editor
seatd --root "$ROOT" link barrier edition sheet first-print 1
seatd --root "$ROOT" link activate edition sheet first-print 2 --role editor
seatd --root "$ROOT" link trigger edition sheet first-print 2 --role editor
```

The incumbent freezes at preparation. The durable barrier fences epoch 1 even across restart.
Only the named role can activate. This transfers an unstarted obligation at its sole receiver,
not ownership of a remote process already writing. Cancel the root to withdraw its subtree.
A nested attachment names the child ID from links, not a guessed seat or process ID.

A parent rule may also attach an entire multi-slot `Batch` (such as a compiled `@seatd/gym`
`LessonPlan` formatted via `lessonAttachment(lessonPlan)`) in one parent request by supplying
both `proposal` and `batch` in the `attach` payload. Seatd routes the child directly through
`BatchRunner` and returns `batchStatus`, `expected`, `success`, `loss`, `graded`, `skipped`,
`invalid` and `replacements` on `returned`, keeping multi-hundred-slot campaigns well under
the per-program 256-request ceiling with no outside driver loop.

## Service request epochs

For a finite program, `limit` is the total request budget (at most 256). For a program with
`mode: "service"`, it is the budget per epoch. Closing the last request starts the next epoch
in the same journal transaction. The run ID, state, receipts, active leases and pending
`onExit` actions survive. Settled child attachments (`extension_links`) and settled `cap.subprogram`
loops from prior service epochs drop out of active escrow accounting once the new epoch begins,
while every historical row stays persisted for audit and any still-running child or loop from an
earlier epoch stays charged until it settles. Pairing `mode: "service"` with `limit: K` and
`extensionBudget([{ port, count: K }])` lets a supervisor restart children indefinitely across
crashes and epochs without an outer shell or systemd respawn loop. Epochs do not extend an
in-flight request deadline or relax `mode: "autonomous"` bounds. `seatd inspect` shows `serviceEpoch`
after the first rollover, and `terminalLabel` and a bounded `returned` summary when the program
provides them.

## External event wakes

Three routes wake a waiting program from external processes, trainers, remote Rig jobs or
post-run hooks:

```sh
# 1. One-shot callback token minted by ctx.awakeable(...) and passed to a launched job:
seatd --root "$ROOT" awake RUN CALLBACK_TOKEN '{"checkpoint":"step-400","loss":0.31}'

# 2. Named Seatd channels (also signaled automatically by `rig run --notify TOPIC`):
seatd --root "$ROOT" signal-channel rig.round04.succeeded

# 3. Unsolicited keyed events routed into scope.keyed(...) with idempotent --event-id:
seatd --root "$ROOT" keyed RUN mlflow run-99 mlflow.finished '{"mlflowRunId":"run-99"}' --event-id evt-99
```

Both `seatd awake` and `seatd keyed` accept either an inline JSON object or a `.json` file path.

## Program observations

A host may grant an existing run an optional reader. No changes to the program or its
operational decisions are needed. The authenticated daemon accepts these commands:

```sh
seatd --root "$ROOT" tap subscribe RUN profile.json
seatd --root "$ROOT" tap annotate RUN observation.json
seatd --root "$ROOT" events RUN gauges 1 0 32 --role auditor
seatd --root "$ROOT" events RUN ack gauges 1 7 --role auditor
seatd --root "$ROOT" tap revoke RUN gauges 1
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

A program objective may pin a policy at a named choose rule with verified requests, composing freely with batches, extensions, and confinement.
Declare `rule`, `role`, `checkpoint`, a list of `visible` state keys, `limit` and `mode`.
In control mode the host waits at a durable menu until the deadline. In shadow mode the
ordinary boolean decides and a policy answer is recorded separately for comparison.

```sh
seatd --root "$ROOT" choose RUN --role operator
seatd --root "$ROOT" choose RUN selection.json --role operator
seatd --root "$ROOT" choose BATCH selection.json --slot ep-0 --role participant --served-checkpoint step-400
seatd --root "$ROOT" decisions RUN [--slot SLOT]
```

Return the menu’s run, decision, revision and checkpoint with one offered option. In attended mode a manual choice without a policy waits for the host. Repeating an accepted answer is idempotent; a conflicting answer cannot overwrite it.
Only the host, or [a seat acting as the host](deployment.md#tokens-and-what-each-may-do), receives the outbox. Use `seatd reconcile RUN` to recover a local request or `seatd receipt RUN RECEIPT.json` to supply the original operation’s receipt. `seatd recover` starts declared seats and `seatd answer` answers a terminal question; neither command reconciles a program. A managed
endpoint continues automatically. Replay consumes committed decisions; simulation accepts
an ordered `selections` array in its fixture. See the [socket example](../apps/programs/e2e/policy.e2e.test.ts).

Host routes can prohibit an action or redirect an intermediate request to a compatible
declared binding. A prohibition wins over a redirect. A final proof or settlement cannot be
substituted. Rebuild with the independent objective to change the policy.

## Confined transforms

Use a program objective with a confined endpoint (`confinedEndpoint` or OS-level confinement).
Supply `endpoint: confinedEndpoint({id, bytes, cleanupMs})` from
`@seatd/program/reactions`. The host pins up to 32 KiB of Core WebAssembly in the plan.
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

Import `fragment`, `compose` and `effectPort` from `@seatd/program/fragments`.
A fragment scopes a snapshot of a program's declarations. Composition prefixes private state
and rule names, but preserves public events, actions and payload keys. A nested declaration
does not start another interpreter. The host objective still sets the legal outcomes and
proof. See the [lamp examples](../examples/workflows/portable/README.md) for a plain host,
two wrappers, and equivalent interactive and native trials.

Only build accepts `--modules FILE`: an array of `{name, abi: 1, source}` entries, where
source is trusted TypeScript text. The program, workflow and fragments SDK paths are
reserved. The resolver does not install missing modules. The same optional array is the
second argument to buildSource. Workspace libraries expose their source
types to editors. The optional `@seatd/gym` library constructs an ordinary program, objective
and batch. It supplies no executor. Use `--map PATH` to inspect the plan digest, implementation
pins, generated identities, reads and assumptions. The map carries no authority.

### Interactive Gym programs

For `episode`, a participant using a world with `reset` and `apply` inherits the interactive fence. For an ordinary `exercise`, set `mode: "interactive"` to request that protocol. Limits alone do not turn a repository action named `apply` into an interactive step. A world-only `episode` defaults to interactive mode; use `mode: "native"` for a single `episode` action.

The request budget includes reset, each turn’s work, the terminal response path and grading. An explicit episode budget may exceed the 64-request default, up to 256 requests. Participant state and world observation fences are independent.

Declare `goalAlreadyMet: "boolean"` on reset success. After injecting the task, the world must report `goalAlreadyMet: false` and nonempty strings for `epoch` and `observationVersion`. Each `apply` uses the current pair and returns the same epoch, a previously unused nonempty version and a boolean `terminal`. A nonterminal result at the turn limit is incomplete, not a scored loss.

In non-native lessons and `interactive(recipe)`, `ready` must report the same eligible reset baseline. Each `step` uses the latest pair. Both `advanced` and `closed` must return the reset epoch and a new, nonempty `observationVersion`. Reusing an earlier version or changing epochs invalidates the observation.

## Evidence and allocation pages

Declare the mapping on the executable binding, not in an application callback. Each signal names its issuer, event, suite, translation, values and credit rule. The daemon installs a bounded reader for that binding from the admitted host contract. It never treats a child’s payload as a grant. A revoked reader stays revoked across restart.

A `SignalSubscriber` from `@seatd/signals/subscriber` follows the run with `await reader.follow(run, plan)`. Persist its store separately from the operational journal. Catch up before reading the next allocation page. Redelivery must not add credit. Unresolved ancestry, incompatible evidence and retention gaps are not negative outcomes.

A policy can pin ordered `overrides` by one-based `fromChoice`, with a mode, checkpoint and optional boolean `learning`. Each decision keeps the identity in force when it was offered. A host answer is an intervention, not a model action. Only an authenticated model choice with matching application and checkpoint evidence is eligible for isolated model credit. A weighted rule can name `$subject` and `$contributor`; a transfer rule instead requires matched comparison evidence. Keep held-out reports private.

See the [Git exercise](../apps/programs/e2e/review-campaign.e2e.test.ts) and [delayed credit](../apps/programs/e2e/automatic-credit.e2e.test.ts) for complete examples.

### Model the whole pipeline and extend Layer 2 when needed

`@seatd/program` is domain-agnostic Layer-1 infrastructure, while `@seatd/gym` and `@seatd/signals` are open Layer-2 libraries built on top of it (`workflows.sqlite` contains zero hardcoded gym, token or reward tables). Keep multi-phase workloads — such as dataset or teacher preparation, dense continuous latent/frame warmup on a resident `cap.service`, pre-curriculum sealed benchmarks (`lesson(..., { mode: "evaluate" })`), reactive interactive waves (`lesson(..., { mode: "interactive" })`), and checkpoint graduation — inside one Seatd program or parent-child `attach` tree instead of wrapping Seatd in an ad-hoc outer script.

Likewise, `NativeSpan` (`prompt`, `generated`, `mask`, `behavior.sampled`) is one built-in Layer-2 export shape for discrete token sampling, not a ceiling of Seatd: `"outcome"` publications (`exports.publish(..., { purpose: "outcome" })`) and `consumption.plan` / `claim` / `confirm` work for any continuous or multimodal pipeline immediately alongside typed receipt artifact digests, and new Layer-2 export schemas can be added directly to `@seatd/signals` without touching the daemon. See [Developing on and extending Seatd](development.md) for complete recipes.
