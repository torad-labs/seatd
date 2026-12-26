# Evidence

A dispatch tells you what was requested. A receipt tells you what was applied. A successful run means the program accepted the required proof **and** every settlement duty passed. These are three different claims.

Consider an inspection of shipment `box-17`. A scale and a scanner provide observations before inspection. An inspector assesses two findings together. A passing assessment must still be recorded and sealed. Here is the fixed-check objective:

```json
{
  "action": "inspect",
  "timeoutMs": 90000,
  "requires": [
    { "id": "weight", "producer": "scale", "generation": 2, "after": [] },
    { "id": "front", "producer": "scanner", "generation": 4, "after": [] },
    {
      "id": "summary", "producer": "desk", "generation": 1,
      "after": ["weight"], "anyOf": ["front", "back"]
    },
    { "id": "back", "producer": "camera", "generation": 1, "after": [] }
  ],
  "criterion": { "fields": ["intact", "readable"], "limit": 2 },
  "duties": [
    { "id": "seal", "action": "sealRecord", "after": ["record"] },
    { "id": "record", "action": "saveRecord", "after": [] }
  ]
}
```

This objective permits at most two ordinary assessments and two settlement requests. All four share **one 90-second deadline**, including time waiting for observations. The second assessment is optional; neither duty is.

## Reading the lifecycle

| Phase | What is known | What moves it forward |
| --- | --- | --- |
| `waiting` | Required observations are outstanding or ready to consume. | Capture facts and consume eligible ones until all ports are satisfied. |
| `pending` | The start event is ready. | Apply the start rule. |
| `committed` | A request exists and has consumed a slot. No dispatch claim yet. | Claim it against the admitted binding before the deadline. |
| `sent` | A dispatch claim was recorded before the external send. | Accept matching application evidence or record uncertainty. |
| `answered` | A report or a system outcome is ready for reduction. | Apply the decision, issue another request, enter settlement or close. |
| `choosing` | A decision explicitly delegated by policy is open. | Accept the matching selection or close on invalidation or expiry. Ordinary Boolean choices need no pause. |
| `closed` | A terminal disposition is recorded. | No later report reopens the run. |

Without `requires`, admission goes straight to `pending`. Admission pins the objective and verified plan, subject and version, and the launch identity including realm and child generation. Changing the subject version is not a way to update an existing observation.

## Observations before the first request

Each `EvidencePort` declares a unique `id`, a `producer`, a positive safe integer `generation` and a required `after` array. `anyOf` is optional. There can be at most 64 ports. Use named identifiers and distinct known port IDs within each dependency list. Admission must be able to find an order that consumes every port: a closed dependency loop or an empty `anyOf` cannot work.

For subject version 7, an observation for the scale might be:

```json
{
  "id": "weight",
  "producer": "scale",
  "generation": 2,
  "subject": "box-17",
  "version": 7,
  "reference": "weighing-208",
  "isPositive": false,
  "sequence": 1
}
```

The port identity, producer, generation, subject and version must match. Supply a nonempty reference and a real Boolean, not `"false"`. Do not add application-specific keys. A port holds one fact: an identical delivery cannot count twice, and changing a fact under the same port ID conflicts. A negative observation is still evidence. The inspector decides what it means; it does not automatically fail the run.

**Capture** records an observation and its arrival ordinal. **Consumption** makes it available to dependants. Eligibility requires all `after` predecessors and, if specified, at least one `anyOf` predecessor to have been consumed. Among eligible deliveries the earliest captured wins.

For example, suppose the mailbox already contains `summary`, `front`, `weight`, `back` in that order:

1. `summary` is blocked. Consume `front`, then `weight`.
2. `summary` now has `weight` and one view. It was captured before `back`, so consume it next.
3. Consume `back`. Only now can inspection begin.

`anyOf` changes **when a port is eligible**, not **which ports are required**. If the back view never arrives, the run expires without dispatch. The request includes the ordered observations as `{ ordinal, fact }` entries, not a count or a single combined Boolean.

## Ordering within a source

`sequence` is optional. For ordered delivery, start at 1 and increase by one within each run, producer and generation. Do not mix sequenced and unsequenced facts on one source. A gap is not a reserved slot for a future fact.

An ordered source may have eight captured but unconsumed facts, each with a reference of at most 4,096 string units. When the window fills, wait for consumption before submitting the next one. A blocked head prevents a later fact from the same ordered source overtaking it. Other sources can still supply a missing predecessor. If two ports share an ordered source, send the prerequisite first.

## Requests and application receipts

Use the pair `(run, operation)` as the identity of an application. Keep the original request intact. It carries the action, family, binding, input version, serialized payload and fingerprint as well as that identity. A routine custom action uses the action as its family; fixed checks and settlement use `check`.

A payload includes `subject`. Depending on the request it also includes `arguments` from program state, `evidence` in consumption order, `prior` for a later assessment, or `dependencies` for a duty. These fields are inside the payload, not independent edits to the request.

The following are **report bodies**. A live receipt must also include `request`, the exact dispatched object. Use a nonempty `application` reference that identifies the external application, not merely a queue acknowledgement.

| Kind | Allowed outcome | Required result data |
| --- | --- | --- |
| Custom effect | An outcome declared for this particular action | `fields` exactly matching the outcome shape, including `{}` for an empty shape. No `findings`. |
| Simple check or settlement duty | `check.passed` or `check.failed` | Neither `fields` nor `findings`. |
| Assessment completed | `check.passed` | `findings` with exactly the specified Boolean keys. No `fields`. |
| Assessment failed | `check.failed` | Neither `fields` nor `findings`. This is a failure, not another assessment opportunity. |

A custom measurement:

```json
{
  "application": "reading-32",
  "outcome": "label.measured",
  "fields": { "legible": true, "score": 92 }
}
```

A completed inspection with a negative finding:

```json
{
  "application": "inspection-51",
  "outcome": "check.passed",
  "findings": { "intact": true, "readable": false }
}
```

A live receipt for the record duty, with `request` bound to the original dispatch:

```ts
const receipt = {
  request,
  application: "record-83",
  outcome: "check.passed",
};
```

Do not add arbitrary receipt keys. Only a ticketed request also needs `served`, equal to the ticket revision. An altered request, a result belonging to another action, a missing field or a string in place of a Boolean is rejected as invalid evidence. This is different from an accepted negative result. The system produces `check.unknown` and `check.expired`; neither is a report outcome to submit.

## Assessments must agree in one report

A `Criterion` has `fields` (1–64 distinct names) and `limit` (an integer from 1 through 64). Only fixed checks support it. Without it there is one ordinary check. With it, `check.passed` means the assessment completed; the findings decide whether it met the criterion.

| First report | Second report | Result |
| --- | --- | --- |
| Both true | Not requested | Enter settlement immediately. |
| Only `intact` true | Both true | Enter settlement with the second application as proof. |
| Only `intact` true | Only `readable` true | `exhausted`. Never combine positives across reports. |
| `check.failed` | Not requested | `failure`. |
| Application unknown | Not requested | `uncertain`. |

After `inspection-51` the next request names `"prior": "inspection-51"`. It is a new operation, not a resend. Missing findings are malformed evidence, not false findings. A missing application is not an assessment at all.

## Finish and settlement

For a custom program, the controller must actually choose `stop("success")` on the declared proof outcome. For a fixed check, the check must pass and any criterion must be satisfied. This requests finish and preserves the receipt as the first proof. With no duties the run can close successfully at once.

Each `Duty` has a unique `id`, an approved `action` and a required `after` array of distinct duty IDs. Use `[]` for a duty with no predecessors. Up to 64 duties are allowed. IDs cannot collide with program rule IDs. Unknown predecessors and cycles prevent admission.

Only one ready duty runs at a time. The smallest ready identifier wins in string order, regardless of declaration order. The example runs `record` before `seal`. Each duty receives the original proof plus proofs of its declared direct predecessors. For example, if the initial request rule was `begin`, the seal request might carry:

```json
{
  "dependencies": [
    { "id": "begin", "cause": 14, "application": "inspection-52" },
    { "id": "record", "cause": 17, "application": "record-83" }
  ]
}
```

Here `cause` is the journal sequence of the corresponding answer, not a timestamp. The original proof is identified by the issuing rule, not the name of the success outcome. Settlement uses reserved slots, discards unused ordinary allowance and never restarts the assessment budget. A failed seal means failure even though inspection passed. Only the last required passing receipt permits success.

## Causality and deterministic decisions

For a plain request the operation string encodes a JSON tuple of scope, causal sequence, issuing rule ID and slot. For example, a start rule without preceding observations can yield `["shipping",0,"first",0]`. With required observations, the reduction consuming the last one supplies the start cause. Later requests refer to the event that caused them. Two readings with identical arguments can therefore be distinct operations.

For an ordinary unticketed, unrouted request, the fingerprint is the lowercase SHA-256 digest of the UTF-8 payload bytes. Identity answers “which operation?” and the fingerprint answers “which content?” A matching fingerprint alone does not identify an application. Preserve the request rather than regenerating it from selected fields.

Determinism means **the same admitted data and recorded inputs yield the same decisions**. It does not mean concurrent sources always arrive in the same order. Capture ordinals resolve evidence ties; stable IDs resolve duty ties. State updates precede choices and request projections. A dispatch claim is recorded before sending, so `sent` alone cannot establish that a receiver applied anything.

## Terminal results and replay

| Disposition | Interpretation |
| --- | --- |
| `success` | Required proof accepted and all duties satisfied. |
| `failure` | Explicit failure exit, failed check or duty, or forbidden action. |
| `exhausted` | Another ordinary request was needed beyond the limit, or the final assessment did not meet the criterion. |
| `expired` | The deadline elapsed while waiting for required input, an open selection or an unclaimed request. |
| `uncertain` | A claimed operation lacks timely application proof. Even a matching receipt arriving at or after the deadline is treated as unknown. |
| `invalidated` | Withdrawal, supersession or cancellation was recorded before closure. This does not prove external work was undone. |

The journal orders invalidation against finish. A previously read positive result cannot override an invalidation that closes the run first. A deadline is not extended by a new request or the start of settlement.

Replay takes the admission, start time and ordered entries. Each entry contains its one-based sequence, recorded time, input and resulting state snapshot. Replay re-verifies the plan, reconstructs the initial state, applies each recorded input and compares the complete resulting snapshot at every step. It rejects a sequence gap, a divergent snapshot or a history ending before closure. A faithfully replayed failure is a valid replay.

Replay needs no live reader, inspector or dispatch. It establishes that the decisions follow from the recorded evidence. It does not independently establish that an external measurement was accurate; that is why application references and observation provenance matter.

---

[Language](Language.md) · [Overview](Programming.md) · [Managed lab](Managed-Lab.md)
