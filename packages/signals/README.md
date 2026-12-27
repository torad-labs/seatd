# `@seatd/signals` — Layer-2 tap observation, causal model credit & training exports

`@seatd/signals` is an open Layer-2 library that projects authorized program `tap` streams into a separate `SqliteSignalStore` (`signals.sqlite`), computing signed (`+1` / `-1`) labels, checkpoint-authenticated causal model credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), training publications (`store.exports`) and idempotent optimizer schedules (`store.consumption`) — without mutating or coupling to Layer-1 `workflows.sqlite`.

`@seatd/signals` is **not** limited to discrete token RL rollouts. It supports three composable tiers of training consumption, and as a pure Layer-2 package can be extended directly whenever a new modality needs database-enforced span checks (see [`docs/development.md`](../../docs/development.md)):

1. **Modality-agnostic outcome credit & artifact pointers (`purpose: "outcome"`):** Carries checkpoint-authenticated scalar credit and contradiction withdrawals with **no token arrays required** — pair directly with typed receipt fields (such as continuous 50 Hz audio/video latent shard digests, SDFT teacher-student vector references, or checkpoint hashes) for dense or multimodal updates.
2. **Discrete token SFT and on-policy RL (`purpose: "demonstration"` and `purpose: "on-policy"`):** Validates exact `NativeSpan` token spans (`prompt`, `generated`, `mask`) and aligned `behavior.sampled` token IDs / `behavior.logProbabilities`.
3. **Custom Layer-2 export schemas:** Add new span variants alongside `NativeSpan` in `packages/signals/src/` whenever a continuous, audio, vision or preference trainer benefits from schema-checked span invariants in `signals.sqlite` — zero daemon or Layer-1 changes needed.

Use a profile in a trusted deployment, not in the program being observed.
The tap owner controls field access and authenticates evidence. The external
subscriber cannot schedule operations or settle a run.

```ts
import { cap } from "@seatd/program";
import type { Rule } from "@seatd/signals";
import { observeProgram } from "@seatd/signals/subscriber";
import { SqliteSignalStore } from "@seatd/signals/sqlite";

const checks: readonly Rule[] = [{
  on: "inspection.finished", issuer: "inspector", suite: "format@1",
  translate: { GOOD: "pass", BAD: "fail" },
  label: "inspection@1", values: { pass: 1, fail: 0 },
  credit: { via: "operation.decision", role: "editor", policy: "isolated@1" },
}];

// Binding module: the work rules do not import this subscriber.
const inspector = cap.program("inspector", {
  cmd: ["inspect"], io: "jsonl", signals: checks,
  actions: { check: { input: { subject: "string" }, outcomes: {
    "inspection.finished": {
      subject: "string", code: "string", suite: "string", split: "string",
      applied: "string", proposed: "string", baselineClean: "boolean",
      unassisted: "boolean", completeContributors: "boolean",
    },
  } } },
});

// External consumer: discover the pinned grants on the authenticated connection.
using store = new SqliteSignalStore("signals.sqlite");
const { reader, subscriptions, refresh } = await observeProgram(host.programs, run, store);
for (const subscription of subscriptions) {
  const page = reader.allocations({ ...subscription, after: 0, limit: 32 });
  // Consume page.changes and persist page.through with the downstream changes.
}
```

The host automatically activates a host-only grant per admitted binding. Descriptors
cannot choose readers, request extra fields or use another endpoint's issuer.
The binding controls event and suite; the host derives the issuer from the
applied action. Labels must be distinct within a run. Call `refresh()` on delivery
notifications and reopen the observer after restart to resume from the external store. A revoked grant
stays revoked. A failed consumer cannot change a program's operational result.

The database must be separate from the operational journal. Consume signed
membership changes in cursor order; a negative sign withdraws the previous
record, regardless of its numeric score. Do not treat exclusions as losses.
Retain the last accepted cursor, and check gaps before publishing a view.

The tap must emit only approved evidence. For an authenticated receipt,
`event` names the verified outcome matched by `on`; `issuer`, `suite` and `code` identify the observation.
`operation`, `subject` and integer `version` must identify the applied unit.
Only `train` and `training` splits are eligible. Never forward sealed exam data.
The separate `causality` array comes from the journal, not a participant's
response. It must contain the complete eligible decision set, or no edges
if intervention, incomplete provenance or access restrictions block attribution.
A repeated receipt can supply missing edges. A trusted contradictory verdict
for the same unit retracts all shares even when it supplies no edges.

For joint evidence use `policy: "shared@1", weights: { $subject: 3, $contributor: 1 }`.
A direct decision ID is the controller name followed by a colon and its
committed menu revision. A delayed checker names the same immutable `subject`
in its arguments and verified receipt. For joint evidence it also supplies
`contributor` in both. Each reference must uniquely resolve to an earlier
applied choice in the same run and input version. The issuer is the bound
capability ID, never a field provided by the endpoint. A host correction names the
applied report operation, its outcome as `kind`, the exact subject as `key`
and its input version. A single host annotation with
`fields: { suite, code }` contradicting the original mapped verdict appends
one withdrawal and one dispute. Repeating it is idempotent. The subscriber receives no annotation content.
Sealed or unrelated notes cannot revoke a label.

Weights may also be keyed by exact decision IDs. Multiple paths to the same decision count once.
Both recipients must be present and eligible; otherwise the verified label
remains but neither recipient earns credit. A changed mapping, policy or
objective needs a new channel identity.

### When an allocation is admissible

A valid verdict can still have no eligible model decision. The tap must identify
the decision as model-owned and its authenticated actor must match the role.
A human override, shadow answer or fixed rule is not a model decision. The
model provider calls `programs.call("select", { id, selection, servedCheckpoint })`
on its authenticated role connection with the immutable identity it actually
served. This must equal the checkpoint admitted for that menu. Omitting it
does not block the operational choice but prevents model credit. A field on
an applying tool's receipt can never supply or replace that identity.
The trusted report needs equal nonempty proposed and
applied digests, a clean baseline, no assistance and a closed contributor set.
If any condition fails the label survives, with an exclusion instead of credit.

A `transfer@1` profile evaluates the admitted recipe author, not a player
score. Its training panel supplies `receipt.fields.comparison` as serialized
JSON bound to the decision, recipe digest, checkpoint, operation and version.
Each independent seed compares disjoint authored and control learners with
matched diagnostics, inputs, sampling and budgets. The value is the mean
difference of their before-to-after changes in percentage points. At least
two seeds, complete coverage and the panel's quality decision are required.
The profile's mapping selects the label, not the magnitude of teaching credit.

### Separate delivery from consumption

Use `store.consumption.plan` on the trusted native manifest before an export.
Pin the learner lineage, recipe, consumer, batch, slot, physical attempt and
turn or whole sibling group, plus the allowed use IDs. A snapshot or label
revision never creates a new scheduled use. Only a `dispatch` response from
`claim` authorizes that operation. A lost confirmation requires `reconcile`
against the trainer's durable operation lookup, not another update. Record
a matching trainer receipt with `confirm`. No store method starts a trainer.

### Publication and correction

`store.exports.publish` checks the current grant against a still-active
allocation. An outcome-only delivery references that allocation and carries
no tokens. A demonstration instead requires a positive result and an exact
native token span; an on-policy request additionally needs aligned sampled
IDs and current behavior log probabilities. Missing evidence is not inferred
from terminal output. A revoked grant or a delivery gap blocks publication.

A receiver deduplicates by delivery ID. After the receiver commits, record
its receipt with `acknowledge`. An interrupted delivery keeps its original ID.
Read `withdrawals(consumer)` for corrections and record each removal with
`acknowledgeWithdrawal`. This outbox never rolls back a trainer update.
`offline` can reinterpret an acknowledged label with a different versioned
mapping; its result is neither an allocation nor a new consumption right.

### Authorizing a scheduled use

For a credit-backed delivery include the same native `sample` on the grant
and capture span. Bind the returned `publication` delivery ID in both
`consumption.plan` and `consumption.claim`. Reward-free samples instead use
`exports.publishNative` on a separate approved empty-channel view. Neither
publication authorizes dispatch until acknowledged by the designated consumer.
The claim transaction rechecks the exact manifest, active allocation, current
publication and gap status. Use `exports.revoke(consumer, delivery)` to remove
permission. A withdrawal blocks pending uses; it never undoes a committed
update or permits a second dispatch after a lost response.
