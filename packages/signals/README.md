# Signals

Use a profile in a trusted deployment, not in the program being observed.
The tap owner controls field access and authenticates evidence. The external
subscriber cannot schedule operations or settle a run.

```ts
import { attachSignals, bindSignals, type Rule } from "@seatd/signals";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import { SqliteSignalStore } from "@seatd/signals/sqlite";

const checks: readonly Rule[] = [{
  on: "inspection.finished", issuer: "inspector", suite: "format@1",
  translate: { GOOD: "pass", BAD: "fail" },
  label: "inspection@1", values: { pass: 1, fail: 0 },
  credit: { via: "operation.decision", role: "editor", policy: "isolated@1" },
}];

const subscription = bindSignals({
  run, subscriber: "quality", revision: 1, retention: 256, signals: checks,
});
await attachSignals(host.programs, subscription, "analyst");
// source is the authorized tap for subscription.fields and this revision.
using store = new SqliteSignalStore("signals.sqlite");
const subscriber = new SignalSubscriber(source, store);
subscriber.register(subscription);
await subscriber.catchUp(subscription);
const page = subscriber.allocations({ ...subscription, after: 0, limit: 32 });
```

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

For a shared contribution use `policy: "shared@1", weights: { left: 3, right: 1 }`.
A direct decision ID is the controller name followed by a colon and its
committed menu revision. A delayed checker names the same immutable `subject`
in its arguments and verified receipt. For joint evidence it also supplies
`contributor` in both. Each reference must uniquely resolve to an earlier
applied choice in the same run and input version. The issuer is the bound
capability ID, never a field provided by the endpoint. Lineage subscriptions
read the reaction cursor without host annotations.

Keys are decision IDs. Multiple paths to the same decision count once.
Both recipients must be present and eligible; otherwise the verified label
remains but neither recipient earns credit. A changed mapping, policy or
objective needs a new channel identity.
