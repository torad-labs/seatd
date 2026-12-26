# Language

A subscription program answers one question per event: **what should happen next?** It can request one action, stop, or choose between two such exits. An independent objective tells the verifier which actions exist, what they can report, and what counts as proof. The program cannot grant itself success by inventing an event.

Use a **custom program** for named outcomes, typed state and branching. Use **fixed checks** when one action returns pass or fail, possibly with several Boolean findings. Both can wait for evidence before starting and require more checks before closing.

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

The program receives a subject such as `"box-17"`. The reader interprets `minimum` and reports `legible`. The program keeps the score but never tries to evaluate a numeric expression in a handler.

```ts
import { on, program, reduce } from "@seatd/workflow/program";

export default program({
  name: "labelQuality",
  initial: { box: "", threshold: 85, readable: false, lastScore: 0 },
  reducers: [
    reduce({ id: "remember", when: "program.started" }, { box: "subject" }),
    reduce(
      { id: "measure", when: "label.measured" },
      { readable: "legible", lastScore: "score" },
    ),
  ],
  rules: [
    on({ id: "first", when: "program.started" }, ({ request }) =>
      request("readLabel", { parcel: "box", minimum: "threshold" }),
    ),
    on({ id: "again", when: "label.retry" }, ({ request }) =>
      request("readLabel", { parcel: "box", minimum: "threshold" }),
    ),
    on({ id: "judge", when: "label.measured" }, ({ choose, stop }) =>
      choose("readable", { yes: stop("success"), no: stop("failure") }),
    ),
    on({ id: "missing", when: "label.missing" }, ({ stop }) =>
      stop("failure"),
    ),
  ],
});
```

The first request has arguments `{ "parcel": "box-17", "minimum": 85 }`. One `label.retry` spends a second request, with the same arguments but a different operation identity. A measurement of `{ "legible": false, "score": 63 }` then ends in failure. The proof event **permits** success; it does not force the program to take it.

## SDK entry points

Import the constructors and authoring types from `@seatd/workflow/program`. The signatures below use the SDK type names; the records and arrays are read-only inputs.

| Expression | Result | Meaning |
| --- | --- | --- |
| `program(source: Source)` | `Source` | Declare the program, usually the default export. |
| `spec(contract: Contract)` | `Contract` | Type a contract literal, not a whole objective. |
| `reduce({ id, when }, patch)` | `Reducer` | Copy selected fields of this event into state. |
| `on({ id, when }, handler)` | `Controller` | Build an intent for this event. |
| `request(action, reads)` | `Exit` of kind `"request"` | Bind input names to state keys. |
| `stop(disposition)` | `Exit` of kind `"stop"` | Request `"success"` or `"failure"`. |
| `choose(field, { yes, no })` | `Choice` | Select one of two `Exit` values using a fresh Boolean. |

The last three are **arguments to the handler**, not module exports. The handler runs at build time. It receives constructors, not a state object, event, clock or dispatcher. Both alternatives are constructed and validated; only the selected one takes effect. A nested `choose` is not an `Exit`.

For library use, pass the source and the separately supplied objective to `@seatd/workflow/reactions`:

```ts
import type { CheckObjective, ReactionPlan, Source } from "@seatd/workflow/program";
import { compileProgram, verifyReactions } from "@seatd/workflow/reactions";

function prepare(source: Source, objective: CheckObjective): ReactionPlan {
  return compileProgram(source, objective);
}

function admitData(candidate: unknown, objective: CheckObjective): ReactionPlan {
  return verifyReactions(candidate, objective);
}
```

`program` and `spec` preserve their arguments. Compilation checks the declarations and produces a data plan. Verification rebuilds the plan using the caller's objective and compares the serialized result. Keep the original plan intact; editing an index or reordering serialized properties can invalidate it. Do not use an untrusted plan's own objective as the authority for admitting it.

## Data types

| SDK type | Shape and interpretation |
| --- | --- |
| `Scalar` | `string`, `boolean` or a finite `number`. |
| `Fields` | Map of names to actual scalars, e.g. `{ score: 90 }`. |
| `Shape` | Map of names to the literal tags `"string"`, `"boolean"` or `"number"`, e.g. `{ score: "number" }`. |
| `Effect` | `{ input: Shape, outcomes: Record<string, Shape> }`. Every outcome has its own complete shape. |
| `Contract` | `{ scope: string, limit: number, effects: Record<string, Effect>, proof: string }`. Keys of `effects` are actions. |
| `Source` | `{ name: string, initial: Fields, reducers: Reducer[], rules: Controller[], endpoint?: Endpoint }`. Use `{}` or `[]` for empty state or reducers. |
| `Reducer` | `{ id: string, when: string, patch: Record<string, string> }`. |
| `Controller` | `{ id: string, when: string, intent: Exit or Choice }`. |
| `ReactionPlan` | Compiled data including the objective, event subscriptions, rule bank and applicable state and reducer declarations. |

No nullable, optional, array or nested object fields exist inside a `Shape`. Model alternatives as separate outcomes: an absent label is `label.missing` with `{}`, not a measurement with `score: null`. Dots in names are literal, not property traversal.

## Objective fields

`CheckObjective` is shared by both forms. Its type has optional properties, but the compiler enforces which combinations make sense.

| Field | Type | Constraint |
| --- | --- | --- |
| `action` | `string` | Required. The start rule must request this exact action directly. |
| `timeoutMs` | `number` | Required positive safe integer. The absolute deadline must also be a safe integer. |
| `contract` | `Contract` | Required by `compileProgram`, absent for `compileReactions`. |
| `requires` | `EvidencePort[]` | Optional, up to 64 observations consumed before start. |
| `criterion` | `Criterion` | Fixed checks only. Names the Boolean findings and assessment limit. |
| `duties` | `Duty[]` | Optional, up to 64 settlement checks after finish is requested. |
| `endpoint`, `extension`, `routes`, `policy` | `Endpoint`, `Extension`, `Route[]`, `Policy` | Optional specialized declarations. A policy requires a custom program. None is needed for ordinary local decisions. |

Names use `^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$`: an ASCII letter first, then up to 127 letters, digits, underscores, dots or hyphens. For custom program identities and record keys, avoid properties of `Object.prototype` such as `constructor` and `toString`; the verifier rejects them.

## State and binding direction

Each event is handled in this order:

1. Read its fields. The built-in `program.started` has exactly `{ subject: "string" }` as its shape.
2. Apply the optional patch to the existing state. Left side = **state destination**, right side = **event field**. Unmentioned keys retain their values.
3. Evaluate the controller against the updated state. For requests, left side = **action input**, right side = **state key**. The map must cover the input exactly.

For example, `{ box: "subject" }` followed by `{ parcel: "box" }` copies the subject through state to the reader. Writing `{ parcel: "box-17" }` instead would look for a state key named `box-17`. Put constants in `initial`. A request with no arguments still takes `{}`.

Declare each state key once in `initial`; its value fixes its scalar type. Patches cannot create keys, coerce values or compute new values. A choice must read a Boolean patched **on this event**, not an initial default or a value remembered from an earlier event. Values retained across events are fine for request inputs.

## Coverage and bounds

- `scope` identifies the subscription group. `proof` names an actual effect outcome, never `program.started`. Custom outcomes cannot start with `check.` or duplicate any other outcome, even on a different action.
- Each effect needs at least one outcome. Provide exactly one controller and at most one reducer per event, including start. Controller and reducer IDs share a uniqueness constraint; duty IDs must not collide with them.
- Each program record (including state, shape, effects, outcomes, patch and reads) has at most 64 keys. The controller and reducer arrays each have at most 64 entries. Since start needs a controller, there is room for at most 63 custom outcome names in total.
- `contract.limit` is an integer from 1 through 64. It counts requests, including the first one and every feedback request. At least one success path and every subscription must be reachable from start within that budget. This is a possibility check, not a promise that every run succeeds.
- Only the proof event may use `stop("success")`, including inside a choice. A request beyond the limit closes as `exhausted`. With the label objective, three successive retry reports leave no fourth reading. Unused ordinary slots are not extra settlement opportunities.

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
