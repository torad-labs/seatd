# Campaign program integration

This is an **opt-in source migration** for the Bun runner in a campaign
checkout's `torad-campaign/` directory. Nothing here runs from the seatd
daemon, changes an installed command, or selects an existing campaign.
Use a disposable checkout. The target is the runner layout with immutable
candidate refs, cross-model review, a SQLite ledger and the PR watcher.
The migration checks the exact affected files, not a repository name.

## Verify on the target

From the seatd source root with workspace dependencies and the native screen
library built, provide a trusted campaign repository path. The optional
revision defaults to its HEAD.

```bash
bash integrations/campaign/verify.sh "$CAMPAIGN_CHECKOUT" HEAD
```

The verifier exports only the committed runner subtree to a temporary Git
repository. It proves preflight is read-only, checks refusal of changed
source, applies the integration, and tests observation, handoff, reversal,
receipt rejection and restart after a lost reply or interrupted Git write.
It exercises this checkout's actual CLI, verifier, authenticated daemon,
control socket and store under disposable roots. Workers are in-process
fixtures and GitHub is simulated. The binary smoke test changes modes on a
paused fixture. Finally it reverses the source change and compares the tree.
There is no provider call, Git remote, delivery run or binary installation.

## Apply or remove the source change

These are separate operations. `check` is read-only; `apply` changes files
in the explicitly named checkout, not its index or history. `rollback`
removes only the matching integration. All use the same patch transaction.
Do not apply it over a previously migrated checkout. If a file differs,
inspect the change instead of forcing or resetting it.

```bash
bun integrations/campaign/migrate.ts check "$CAMPAIGN_CHECKOUT"
```

```bash
bun integrations/campaign/migrate.ts apply "$CAMPAIGN_CHECKOUT"
```

```bash
bun integrations/campaign/migrate.ts rollback "$CAMPAIGN_CHECKOUT"
```

[runner.edits](runner.edits) contains the new hook and test
lines. The [installer helper](../source-patch.ts) reads context and removed
lines from the target's own Git objects. Keep the original blobs available
for rollback. The migration also installs [the operator guide](program.md) and compiles both program variants with the workspace SDK. [workflow](workflow/) contains the client and compiled program declarations plus
the target adapters. The `.ts.in` files are literal TypeScript for the
target's own module tree, not standalone seatd modules. The
[fixtures](fixtures/) are materialized under the runner's test directory.
No extra package or sibling checkout is needed after applying the change,
except for the optional daemon integration test.

## Stage authority and reversal

A host-owned case grants each stage: build, independent review, PR
publication when applicable, verification and landing. The plan branches
on review and verification results. There are no workflow sessions,
escalation workers or activity programs: only the campaign host acts.
The campaign ledger owns dependencies, capacity, retry limits, wave checks
and export. Each program run is scoped to a single card attempt.

For a fresh isolated fixture, `watch` accepts these per-run options:

- `--workflow observe`: compare decisions, inputs and receipts in
  `workflow-comparisons.ndjson`. Disagreement does not grant a second actor.
- `--workflow seatd`: require a matching plan digest, host acceptances,
  granted stage and exact inputs. A missing coordinator or stale case
  cannot authorize new work. Old approvals missing checker evidence are
  not upgraded by looking up a similar tree.
- `--workflow legacy`: reverse the handoff under the same exclusive watcher
  lock, preserving work and receipts without requiring the coordinator.
  This is also the default for runs that have never opted in. Omitting
  the switch on restart retains the last selection. Reverse the handoff
  before removing the source change. Never run a second watcher in parallel.

The check receipt binds the exact candidate commit, effective parent, tree
and ordered check definitions. Local Git verifies the candidate ref, mutable
target base and previous delivery ref in the same transaction as publication.
PR publication can create a different commit: successful CI must cover the
actual published head. GitHub atomically matches only the head. The client
rechecks the base and evidence before merging and refuses a receipt if the
merged first parent or tree differs. This detects, but cannot prevent, a
server-side base race. An uncertain merge is reconciled, not blindly repeated.
