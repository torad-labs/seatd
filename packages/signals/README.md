# Signals

Use a profile in a trusted deployment, not in the program being observed.
The tap owner controls field access and authenticates evidence. The external
subscriber cannot schedule operations or settle a run.

```ts
import { cap } from "@seatd/program";
import type { Rule } from "@seatd/signals";
import { SignalSubscriber } from "@seatd/signals/subscriber";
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
    "inspection.finished": { subject: "string", code: "string", suite: "string", split: "string" },
  } } },
});

// External consumer: source uses the host's authorized deltas and ack methods.
using store = new SqliteSignalStore("signals.sqlite");
const consumer = new SignalSubscriber(source, store);
for (const subscription of await consumer.follow(run, admittedPlan)) {
  const page = consumer.allocations({ ...subscription, after: 0, limit: 32 });
  // Consume page.changes and persist page.through with the downstream changes.
}
```

The host automatically activates a host-only grant per admitted binding. Descriptors
cannot choose readers, request extra fields or use another endpoint's issuer.
The binding controls event and suite; the host derives the issuer from the
applied action. Labels must be distinct within a run. Call `follow` on delivery
notifications and restart to resume from the external store. A revoked grant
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
and its input version. Contradictory annotations for that same address append
one withdrawal and one dispute. The subscriber receives no annotation content.
Sealed or unrelated notes cannot revoke a label.

Weights may also be keyed by exact decision IDs. Multiple paths to the same decision count once.
Both recipients must be present and eligible; otherwise the verified label
remains but neither recipient earns credit. A changed mapping, policy or
objective needs a new channel identity.
