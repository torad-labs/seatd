# Program SDK

[Language](../wiki/Language.md) · [Offline handbook](handbook.html) · [CLI](cli-reference.md#programs) · [Examples](../examples/programs/)

Seatd runs ordinary executables and programs that coordinate them. A workflow is a program that moves work toward a result. A service can keep handling requests. An attended program can wait for someone to decide. All three use the same events, authority checks and journal.

## Start with one command

```sh
seatd run --id notes bash
seatd attach notes
# After detaching:
seatd stop notes
```

No TypeScript, profile or custom adapter is required. Use an executable name, an absolute path or a path relative to the working directory. The following arguments are argv, not shell source.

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

Build, check and test accept trusted source; use a compiled plan to work with data alone. The compiler lowers the arrows into a version 2 plan. A handler returns a proposal, not a promise or a process. It may read its event and declared state, not the clock, network or filesystem. Keep those operations inside executables.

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

Use `replayProgram` for recorded decisions and `stopProgram` to withdraw work. A policy role uses `programMenu` and `chooseProgram`; a subscriber uses `programEvents` and `ackProgramEvents`. These operations do not require a second connection or a second daemon.

## Choose a binding

| Need | Declaration | Evidence |
| --- | --- | --- |
| One process per request | `cap.program` with `io: "stdio"` | Exit status, bounded stdout and output digest. A JSON object can supply named fields. |
| Persistent peer | `io: "jsonl"` | One line with `id`, `name`, `arguments` and `subject`; reply with the same `id`, an allowed `outcome` and its `fields`. |
| Terminal or agent | `io: "pty"` or `io: "agent"` | Terminal or turn evidence, not just a successful launch. |
| Shared catalog | `cap.service` and a scoped client | A ticket and the revision actually served. |
| Human decision | `mode: "attended"` and a human policy | A selection for the open menu and checkpoint. |

See [two Unix commands](../examples/programs/dispatch.ts), [the shared service](../examples/programs/service.ts), [its JSON lines peer](../examples/programs/catalog.ts) and [the attended program](../examples/programs/attended.ts). A cluster owns its seats and borrows clients. Its wires describe allowed connections, not permission to control another member. Set action and wall-time limits together. Cleanup drains dependents before providers.

## Integrate an existing owner

If another application already owns a side effect, keep that ownership. The [campaign](../integrations/campaign/) requests checked work on a pinned tree. The [research program](../integrations/research/) waits for independent approval and a final receipt. Neither should infer acceptance from a worker exiting. Return the original request, stable application identity, outcome and matching fields. After a lost reply reconcile by operation identity; replay never dispatches a write.

The following advanced examples include compatibility commands for batch and host operations. They use the same runtime as `seatd run`.

## Bounded program items

With the program service running on a private root, submit an endpoint plan and a JSON worklist:

```sh
seatd workflow batch plan.json work.json --objective objective.json --root "$ROOT" --id proofs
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

On the daemon connection, give show or replay the batch `id` and the optional `slotId` key to read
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
operational decisions are needed. The authenticated daemon accepts these commands:

```sh
seatd workflow --root "$ROOT" subscribe RUN profile.json
seatd workflow --root "$ROOT" annotate RUN observation.json
seatd --root "$ROOT" events RUN gauges 1 0 32 --role auditor
seatd --root "$ROOT" events RUN ack gauges 1 7 --role auditor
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
seatd --root "$ROOT" choose RUN --role operator
seatd --root "$ROOT" choose RUN selection.json --role operator
seatd workflow --root "$ROOT" decisions RUN
```

Return only the menu's run, decision, revision and checkpoint with option yes or no.
Only the host receives the outbox: recover the run for a local request. A managed
endpoint continues automatically. Replay consumes committed decisions; simulation accepts
an ordered `selections` array in its fixture. See the [socket example](../apps/workflows/e2e/policy.e2e.test.ts).

Host routes can prohibit an action or redirect an intermediate request to a compatible
declared binding. A prohibition wins over a redirect. A final proof or settlement cannot be
substituted. Rebuild with the independent objective to change the policy.

## Confined transforms

Use a Program v2 objective with a confined endpoint (`confinedEndpoint` or OS-level confinement).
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
(`seatd --root "$ROOT" events RUN meter 1 0 32 --role auditor` / `ack`) to compute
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
