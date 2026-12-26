# Language

A `ProgramPlan` v2 program answers one question per event: **what should happen next?** A controller can request an effect, emit a synchronous internal event, pause on an awakeable deadline, attach a child program, evaluate guarded `match` branches, open a binary or multi-option policy choice, attach `onExit` cleanup finalizers, or stop with a typed disposition. An independent objective tells the verifier which actions, capabilities, monitors and scopes exist, what they can report, and what counts as proof. The program cannot grant itself success by inventing an event.

Use a **custom program** for named outcomes, typed structured state, pure `expr` computations and branching. Use **fixed checks** when one action returns pass or fail, possibly with several Boolean findings. Both can wait for evidence before starting and require settlement duties before closing.

## Source and objective

Suppose a shipment must have a readable label. A reader may report a measurement, ask for another reading, or report that the label is missing. The caller supplies this objective as data:

```json
{
  "action": "readLabel",
  "timeoutMs": 30000,
  "contract": {
    "scope": "shipping",
    "limit": 3,
    "effects": {
      "readLabel": {
        "input": { "parcel": "string", "minimum": "number" },
        "outcomes": {
          "label.measured": { "legible": "boolean", "score": "number" },
          "label.retry": {},
          "label.missing": {}
        }
      }
    },
    "proof": "label.measured"
  }
}
```

The program receives a subject such as `"box-17"`. Reducers can copy event fields directly or compute derived state with the pure `expr` AST from `@seatd/workflow/expr`, and controllers can branch on expressions with `match` or on a patched Boolean with `choose`:

```ts
import { expr } from "@seatd/workflow/expr";
import { on, program, reduce } from "@seatd/workflow/program";

export default program({
  name: "labelQuality",
  initial: { box: "", threshold: 85, readable: false, lastScore: 0, passedThreshold: false },
  reducers: [
    reduce({ id: "remember", when: "program.started" }, { box: "subject" }),
    reduce(
      { id: "measure", when: "label.measured" },
      { readable: "legible", lastScore: "score" },
      {
        compute: {
          passedThreshold: expr.and(
            expr.event("legible"),
            expr.gte(expr.event("score"), expr.state("threshold")),
          ),
        },
      },
    ),
  ],
  rules: [
    on({ id: "first", when: "program.started" }, ({ request }) =>
      request("readLabel", { parcel: "box", minimum: "threshold" }),
    ),
    on({ id: "again", when: "label.retry" }, ({ request }) =>
      request("readLabel", { parcel: "box", minimum: "threshold" }),
    ),
    on({ id: "judge", when: "label.measured" }, ({ match, stop }) =>
      match([
        { guard: expr.state("passedThreshold"), intent: stop("success") },
        { intent: stop("failure") },
      ]),
    ),
    on({ id: "missing", when: "label.missing" }, ({ stop }) =>
      stop("failure"),
    ),
  ],
});
```

The first request has arguments `{ "parcel": "box-17", "minimum": 85 }`. One `label.retry` spends a second request, with the same arguments but a different operation identity. A measurement of `{ "legible": false, "score": 63 }` then ends in failure. The proof event **permits** success; it does not force the program to take it.

## SDK entry points

Import the core constructors and authoring types from `@seatd/workflow/program`, expression builders from `@seatd/workflow/expr`, capability and scope builders from `@seatd/workflow/capabilities`, and cluster composition from `@seatd/workflow/cluster`. The records and arrays are read-only inputs.

| Expression | Module / Source | Meaning |
| --- | --- | --- |
| `program(source: Source)` | `@seatd/workflow/program` | Declare the program, usually the default export. |
| `spec(contract: Contract)` | `@seatd/workflow/program` | Type a contract literal (not a whole objective). |
| `spec(name, definition)` | `@seatd/workflow/program` | Declare a stateful `hot`/`cold` `SpecMonitor`. |
| `reduce({ id, when }, patch, { compute? })` | `@seatd/workflow/program` | Copy event fields into state and optionally evaluate pure `expr` computations. |
| `on({ id, when }, handler)` | `@seatd/workflow/program` | Build a controller intent for an event. |
| `expr.*` | `@seatd/workflow/expr` | Pure AST builders (`lit`, `state`, `event`, `var`, `get`, `len`, `add`/`sub`/`mul`, `eq`/`neq`/`gt`/`gte`/`lt`/`lte`, `and`/`or`/`not`, `if`, `concat`, `append`, `includes`, `every`/`some`, `object`, `array`). |
| `cap.endpoint` / `cap.service` / `cap.stream` | `@seatd/workflow/capabilities` | Declare managed endpoint, concurrent service, or daemon stream capabilities. |
| `scope.keyed(id, config)` | `@seatd/workflow/capabilities` | Declare a keyed scope (`replace-by-key` or `reject-duplicate`). |
| `cluster(name, options)` | `@seatd/workflow/cluster` | Compose capabilities, wires, budget, fragments and reverse-dependency drain order. |

### Handler constructors

The `on` handler runs at build time. It receives a `Handles` object of data constructors, not a live state object, event, clock or dispatcher. Every branch is constructed and verified at build time; only the selected intent takes effect at runtime.

| Constructor | Result | Meaning |
| --- | --- | --- |
| `request(action, reads, options?)` | `RequestIntent` | Bind action inputs from state keys and optional `payload` expressions, `cap`, and `onExit` finalizers. |
| `emit(port, options?)` | `EmitIntent` | Emit an internal synchronous event declared in `contract.emits` (acyclic, verified at build time). |
| `stop(disposition, evidence?)` | `StopIntent` | Close with `"success"`, `"failure"`, `"exhausted"`, or `"graduated"`, plus optional `evidence` expression. |
| `awakeable(port, { deadlineMs, onExpire, onExit? })` | `AwakeableIntent` | Pause until an external wake arrives on `contract.awakeables[port]` or `deadlineMs` elapses. |
| `attach(port, reads?, options?)` | `AttachIntent` | Trigger a child program at a declared extension port. |
| `choose(field, { yes, no })` | `BinaryChoice` | Select one of two `Exit` values using a Boolean field (or delegate it via `policy`). |
| `chooseMenu(port, { context, options, defaultOption? })` | `MenuChoice` | Open a named multi-option menu for a policy role with explicit visible `context` keys. |
| `match(branches)` | `MatchIntent` | Evaluate ordered `{ guard?, intent }` branches using pure `expr` predicates. |
| `onExit(action, { cap?, reads?, payload? })` | `CleanupIntent` | Build a cleanup finalizer passed in `options.onExit` on non-stop exits. |

For library use, pass the source and the separately supplied objective to `@seatd/workflow/reactions`:

```ts
import type { CheckObjective, ProgramPlan, Source } from "@seatd/workflow/program";
import { compileProgram, verifyReactions } from "@seatd/workflow/reactions";

function prepare(source: Source, objective: CheckObjective): ProgramPlan {
  return compileProgram(source, objective);
}

function admitData(candidate: unknown, objective: CheckObjective): ProgramPlan {
  return verifyReactions(candidate, objective);
}
```

`program` and `spec` preserve their arguments. Compilation checks the declarations and produces a unified `version: 2` `ProgramPlan` (`ReactionPlan` is a type alias for `ProgramPlan`). Verification rebuilds the plan using the caller's objective and compares the serialized result. Keep the original plan intact; editing an index or reordering serialized properties can invalidate it. Do not use an untrusted plan's own objective as the authority for admitting it.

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

- `scope` identifies the subscription group. `proof` names an actual effect outcome, never `program.started`. Custom outcomes cannot start with `check.` or duplicate any other outcome, even on a different action.
- Each effect needs at least one outcome. Provide one controller and at most one reducer per event, including start. Controller and reducer IDs share a uniqueness constraint; duty IDs must not collide with them.
- Each program record (including state, shape, effects, outcomes, patch and reads) has at most 64 keys. Expressions are bounded to depth 32, nested values to depth 8, and arrays to 256 elements.
- Synchronous `emit` graphs are checked for acyclicity at build time (`EMIT_CYCLE` is rejected).
- `contract.limit` is an integer from 1 through 64. It counts requests, including the first one and every feedback request. At least one success path and every subscription must be reachable from start within that budget.
- Only the proof event may use `stop("success")` or `stop("graduated")`, including inside a `choose` or `match`. A request beyond the limit closes as `exhausted`. Unused ordinary slots are not extra settlement opportunities.

## Fixed check subscriptions

If the caller needs a check rather than custom events, omit `contract`. Supply plain `Subscription` objects with exactly `id`, `when` and `intent`. Notice the wrapper `{ objective }` in this compiler's third argument.

```ts
import type { CheckObjective, Subscription } from "@seatd/workflow/program";
import { compileReactions } from "@seatd/workflow/reactions";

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
