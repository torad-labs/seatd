# Signals and credit

`@seatd/signals` turns authorized tap streams from running or completed programs into signed labels, causal model-credit allocations and idempotent training deliveries — without reading or mutating `workflows.sqlite`.

## Observe a run through an authorized tap

Attach signal rules to the trusted capability binding that issues the verified outcome, then follow the admitted run from a separate `SqliteSignalStore`:

```ts
import { connectPrograms } from "@seatd/client/program-client";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import { observeProgram } from "@seatd/signals/subscriber";

using store = new SqliteSignalStore("signals.sqlite");
const programs = connectPrograms(socketPath, { token: hostToken });
const { reader, subscriptions, refresh } = await observeProgram(programs, runId, store);

for (const sub of subscriptions) {
  const page = reader.allocations({ ...sub, after: 0, limit: 64 });
  // Process signed (+1 award / -1 retraction) changes in cursor order.
}
```

`observeProgram` reads only the signal grants pinned in the run's admitted plan. If a later host annotation or contradictory checker report invalidates an earlier verdict, the ledger emits a matching `sign: -1` withdrawal and marks downstream deliveries withdrawn.

## Model decision authentication and credit policies

An outcome earns model credit only when the decision that caused it was genuinely served by an admitted model checkpoint and applied without human intervention:

1. **Authenticated role selection (`servedCheckpoint`)** — On its role-scoped connection (`connectPrograms(socketPath, { token, role })`), the model runner reads `menu({ id })` and submits `select({ id, selection, servedCheckpoint })` where `servedCheckpoint` matches `menu.checkpoint`. Selections made by `host`, fixed rules or mismatched checkpoints still advance the program operationally, but produce an exclusion (`not-model-owned`) instead of training credit.
2. **Clean causal attestation** — Trainable receipts (`split: "train"`) must attest `unassisted: true`, `baselineClean: true`, `completeContributors: true` and equal non-empty `proposed` and `applied` digests.
3. **Credit policies**:
   - `isolated@1` — Allocates full credit when exactly one model decision caused the graded `subject`.
   - `shared@1` / `weighted@1` — Splits credit across cooperating decisions (for example `{ "$subject": 1, "$contributor": 2 }`) when a delayed examiner names both `subject` and `contributor` in its request arguments and receipt fields, joining each reference to its committed decision in the same input version.
   - `transfer@1` — Credits a recipe or curriculum author from a multi-seed matched before/after learner comparison.

## Separate export publication from optimizer consumption

`@seatd/signals` separates **delivery** (`store.exports`) from **optimizer use** (`store.consumption`) so retries and crashes never double-train on the same episode:

1. **Publish (`store.exports.publish`)** — Verifies that the allocation is still active and gap-free. `"outcome"` exports carry the scalar award; `"demonstration"` additionally requires a positive award and an exact `NativeSpan` (`prompt`, `generated`, `mask`); `"on-policy"` also requires aligned `behavior.sampled` token IDs and finite `behavior.logProbabilities` from the same `checkpoint` and `behaviorRevision`.
2. **Schedule, claim and confirm (`store.consumption`)** — `consumption.plan` registers the allowed use IDs for a native turn or sibling group (`NativeSample`). Only the first `consumption.claim(operation, delivery)` returns `status: "dispatch"`; a retry after a lost reply returns `"reconcile"` so the trainer looks up the original operation in its durable log. Pass the resulting proof (`{ operation, receipt }`) to `consumption.confirm(operation, proof)`. See [Observers and choices](Observers.md) and [Gym and evaluation](Gym-and-Evaluation.md).
