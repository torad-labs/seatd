# Write a program

Start with an event. Which operation may it request? What can come back? Which result justifies stopping? For a command without decisions, use `seatd run` directly.

## Source and objective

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

## SDK entry points

Import `program`, `on`, `reduce`, `port`, `stop`, `emit`, `attach`, `choose`, `awakeable`, `cap`, `cluster` and `spec` from `@seatd/program`. Use `port<T>(name, schema)` for typed event data. An action's qualified name joins its capability and operation, for example `reader.read`. Every node in a program can invoke not only an executable or shared `cap.service`, but also a **full child Seatd program or multi-slot batch** via `attach`, an inline `cluster` sub-program, or a replaceable human/model policy menu via `choose`.

- `reduce(event, (state, data) => patch)` computes the next state before the controller reads it.
- `on({ when, reads, requests, stops }, (data, ctx) => intent)` declares the state keys and exits a handler can use. Access a declared key as `ctx.state.key`. Return an action, an event or a terminal decision. Declare emitted ports in `emits`.
- Use `cluster` to combine owned seats, borrowed clients and typed wires under one action and wall-time budget. The [dispatch program](https://github.com/torad-labs/seatd/blob/main/examples/programs/dispatch.ts) passes a printer result to a scanner.
- An autonomous program needs a bounded way forward. For human input, use an attended program with a named policy and [menu](Observers.md). For a shared provider, see the [service lab](Managed-Lab.md).

Use `callerAction` for work the submitting caller owns. The request keeps its external name, such as `draft`, and never runs on a seat. A mixed plan may also launch managed capabilities. Give caller actions names distinct from both qualified and bare capability actions. The host answers only the current caller request; managed effects still require evidence from their own endpoints. In TypeScript, list the action in `requests` and call it with typed event data:

```ts
import { callerAction, on } from "@seatd/program";

const draft = callerAction("draft", { topic: "string" });
const requestDraft = on({ when: "program.started", requests: [draft] }, start => draft({ topic: start.subject }));
```

When constructing an intent synchronously, use `draft.from({ topic: "topic" })`. The value names a state key to read, not a literal or an event field.

Use `programAction` instead when the launch objective decides who handles an action. For example, a portable fragment can run with a host-supplied endpoint. A mixed objective must pin `caller: true` on each caller-owned effect. An action cannot change ownership through a redirect.

The issuing rule determines the charge. Each committed request counts once against the cluster that defines the rule and each ancestor. A parent rule borrowing a child's action does not spend the child's budget unless the rule also belongs to that child. A binding-only group meters requests to its owned bindings.

The stdio driver captures a bounded UTF-8 prefix and reports the complete stream’s `outputBytes` and `outputDigest`. It parses JSON only from complete output. A tool’s own JSON field named `truncated` keeps its value; otherwise that field describes the capture.

A replacement fences the old key before interrupting its owned stdio invocation or targeting a supported agent turn. For a JSON lines tool or custom adapter without targeted cancellation, reconciliation waits within the run deadline. A revoked confined operation may remain unresolved; a successor cannot use it as proof. A shared ticket never authorizes stopping the provider.

An expiring wait can end in failure or exhaustion without proving success, including through a named expiry handler. A retry must spend a finite allowance. A success path must still satisfy the monitor and all required receipts. A policy that forbids a mandatory settlement duty is rejected before launch.

A service client can rebind to a replacement provider only before a fresh claim. Delivery and recovery of an outstanding operation stay pinned to the original provider.

A stream gap that could hide a required observation still missing from the current evidence set invalidates that set as `withdrawn`. A later event cannot fill the gap. A gap confined to an unrelated channel does not invalidate the proof.

The following tables describe the data that the compiler produces, not another language to learn.

## Data types and structured schemas

| SDK type | Shape and interpretation |
| --- | --- |
| `Scalar` | `string`, `boolean` or a finite `number`. |
| `StateValue` | `Scalar`, `null`, bounded array (up to 256 elements) or bounded nested object (up to 64 keys, depth 8). |
| `Fields` | Map of names to `StateValue` entries, e.g. `{ score: 90, tags: ["a", "b"] }`. |
| `FieldSchema` | `"string" \| "boolean" \| "number" \| "null"` or a structured `SchemaNode`: `object` (`properties`, `required?`), `array` (`element`, `maxLength?`), `union` (`variants`), `nullable` (`of`), `literal` (`value`), or `ref` (`name` in `schemas`). |
| `Shape` | Map of field names to `FieldSchema` entries. |
| `Effect` | `{ input: Shape, outcomes: Record<string, Shape>, cap?: string }`. Every outcome has its own complete shape. |
| `Contract` | `{ scope: string, limit: number, effects: Record<string, Effect>, emits?: Record<string, Shape>, awakeables?: Record<string, Shape>, schemas?: SchemaRegistry, proof: string }`. |
| `Source` | `{ name: string, initial: Fields, reducers: Reducer[], rules: Controller[], endpoint?, caps?, clusters?, specs?, scopes?, schemas? }`. |
| `ProgramPlan` | Compiled `version: 2` data including the objective, subscriptions, rule bank, reducers, capabilities, clusters, schemas, monitors and scopes. |

Dots in field names are literal, not property traversal; use `expr.state("a", "b")` or `expr.get(...)` to read nested object paths.

## Stateful monitors and keyed scopes

- **Stateful monitors (`spec(name, { observes, state, initial, states, successStates?, isSealed? })`)**: attach `hot`/`cold` state machines to a program or objective. Each state declares `kind: "hot" | "cold"`, `on` transitions (with optional `guard` and `patch` expressions), and an optional `escape` state. If a run closes while a monitor is in a `hot` state, or fails to reach `successStates` when declared, the monitor flags the violation. Setting `isSealed: true` prevents participant rules from reading the monitor's private state.
- **Keyed scopes (`scope.keyed(id, { keyField, policy, events, cleanupMs? })`)**: partition concurrent instances of declared events by `keyField` under `"replace-by-key"` (superseding an active key's work with cleanup) or `"reject-duplicate"`.

## Objective fields

`CheckObjective` is shared by custom programs and fixed checks. The compiler enforces which combinations make sense.

| Field | Type | Constraint |
| --- | --- | --- |
| `mode` | `autonomous`, `attended` or `service` | Defaults to autonomous. |
| `action` | `string` | Required. The start rule must request this exact action (or reach it directly). |
| `timeoutMs` | `number` | Required positive safe integer. The absolute deadline must also be a safe integer. |
| `contract` | `Contract` | Required by `compileProgram`, absent for `compileReactions`. |
| `requires` | `EvidencePort[]` | Optional, up to 64 observations consumed before start. |
| `criterion` | `Criterion` | Fixed checks only. Names the Boolean findings and assessment limit. |
| `duties` | `Duty[]` | Optional, up to 64 settlement checks after finish is requested. |
| `caps`, `clusters` | `Capability[]`, `ClusterSpec[]` | Optional unified capability declarations (`pipe-tool`, `pipe-agent`, `terminal`, `service`, `daemon-stream`, `transform-wasm`) and cluster wiring/drain order. |
| `specs`, `scopes` | `SpecMonitor[]`, `ScopeSpec[]` | Optional `hot`/`cold` specification monitors and keyed scopes. |
| `endpoint`, `extension`, `routes`, `policy` | `Endpoint`, `Extension`, `Route[]`, `Policy` | Optional managed endpoint, child extension ports, action routes (`forbid`, `redirect`, `intercept`) and policy governance. |

Names use `^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$`: an ASCII letter first, then up to 127 letters, digits, underscores, dots or hyphens. For custom program identities and record keys, avoid properties of `Object.prototype` such as `constructor` and `toString`; the verifier rejects them.

## State and binding direction

Each event is handled in this order:

1. Read its fields. The built-in `program.started` has `{ subject: "string" }` as its shape.
2. Apply the optional reducer to the existing state: first `patch` (left side = **state destination**, right side = **event field**), then optional `compute` expressions evaluated against the event and state. Unmentioned keys retain their values.
3. Evaluate the controller against the updated state. For requests, `reads` maps left side = **action input** to right side = **state key**, and optional `payload` computes input fields with pure `expr` ASTs.

For example, `{ box: "subject" }` followed by `{ parcel: "box" }` copies the subject through state to the reader. Writing `{ parcel: "box-17" }` instead would look for a state key named `box-17`. Put constants in `initial` or `expr.lit(...)`. A request with no arguments still takes `{}`.

Declare each state key once in `initial`; its value fixes its type. A binary `choose` reads a Boolean patched or computed on this event; use `match` with `expr.state(...)` when branching on retained or computed values.

## Coverage and bounds

- `scope` identifies the subscription group. `proof` names an actual effect outcome, never `program.started`. Custom outcomes cannot start with `check.`. Non-proof outcomes can be shared across actions only with the same schema.
- Each effect needs at least one outcome. Provide one controller and at most one reducer per event, including start. Controller and reducer IDs share a uniqueness constraint; duty IDs must not collide with them.
- Each program record (including state, shape, effects, outcomes, patch and reads) has at most 64 keys. Expressions are bounded to depth 32, nested values to depth 8, and arrays to 256 elements.
- Synchronous `emit` graphs are checked for acyclicity at build time (`EMIT_CYCLE` is rejected).
- `contract.limit` is an integer from 1 through 256 (`MAX_REQUESTS = 256`; episodes default to 64 unless raised up to 256). It counts requests in that program, including the first one, feedback requests and rule-issued `attach` continuations (each child program or multi-slot batch `attach` spends 1 parent request while running its own up-to-256-request program or multi-hundred-slot batch). At least one success path and every subscription must be reachable from start within that budget.
- Only the proof event may use `stop("success")` or `stop("graduated")`, including inside a `choose` or `match`. A request beyond the limit closes as `exhausted`. Unused ordinary slots are not extra settlement opportunities.

## Fixed check subscriptions

If the caller needs a check rather than custom events, omit `contract`. Supply plain `Subscription` objects with exactly `id`, `when` and `intent`. Notice the wrapper `{ objective }` in this compiler's third argument.

```ts
import type { CheckObjective, Subscription } from "@seatd/program";
import { compileReactions } from "@seatd/program/reactions";

const objective: CheckObjective = { action: "inspect", timeoutMs: 30000 };
const rules: Subscription[] = [
  { id: "begin", when: "program.started", intent: objective.action },
  { id: "pass", when: "check.passed", intent: "success" },
  { id: "fail", when: "check.failed", intent: "failure" },
  { id: "unknown", when: "check.unknown", intent: "uncertain" },
  { id: "timeout", when: "check.expired", intent: "expired" },
];
const plan = compileReactions("inspection", rules, { objective });
```

The exported `exits` map fixes the four non-start pairs above. `Outcome` is the union of those four event names; `EventName` adds `program.started`. These types describe fixed checks, not your custom vocabulary. All five subscriptions are required once each, with unique IDs. Array order does not set priority. A passing check can still require an assessment decision or settlement before the run closes.

---

[First run](First-Run.md) · [Overview](Programming.md) · [Evidence](Evidence.md)
