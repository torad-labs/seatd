# Operations and recovery

## Identify the writer

Run `seatd workflow --help`. Look for the note about `workflows --programs`; the short help emphasizes graph commands and does not enumerate every subscription flag. This identifies the client, not the running service. Use a matching package set. Never select a production root just to see what happens.

| Task | Selection | What runs automatically |
| --- | --- | --- |
| Author, verify, simulate, replay files | Plan operations with `--spec FILE` | Build evaluates source. Other file commands consume data. No worker starts. |
| Offline, one writer | `--program-root DIR` | The first local run creates a missing private store. Each call holds the lease while it works. No process drives deadlines between calls. |
| Served, caller handles effects | `--root DIR` or service discovery if omitted | The coordinator resumes pending reductions and schedules deadlines. The caller still handles a new dispatch. |
| Served, endpoint handles effects | Same service, objective pins an endpoint | The host arranges launch, checks registration, routes actions, collects evidence and retires the assignment. Supply the adapter and worker. |

With a daemon on a **fresh private** root, start `seatd workflows --programs --root "$root"` from the owner's login. Use `seatd workflow inventory --root "$root"` in another shell. A program inventory reports `plans`, `archived` and `blockers`. If it fails, check credentials, socket and logs before inferring mode. The service checks current credentials on `workflows.sock`. A role name does not create a credential. Never put tokens in a plan.

Without `--programs` a missing store defaults to graphs. An existing fenced program store selects the program host. Explicit program startup refuses a graph database. Never combine the two root flags or run an offline writer beside the service.

## Read the plan version

Look at the top-level `version` in the built JSON. This is not a release or wire number. Rebuild with the independent objective rather than editing the number.

| Plan | Selected by | Execution |
| --- | --- | --- |
| 1 | Graph SDK | Graph coordinator; graph interventions and migration are separate |
| 2 | Subscriptions without endpoint or policy | Local outbox, offline or served |
| 3 | Ordinary managed endpoint | Program service; also the batch template |
| 4 | Extension objective | Managed parent with child ports |
| 5 | Governed choices or routes | Standalone service; local delivery or managed endpoint |
| 6 | Confined transform | Managed Wasm execution |

## Command desk

These forms follow `seatd workflow`. Uppercase words are placeholders, brackets optional groups. Supply JSON as files.

```text
build SOURCE --spec OBJECTIVE -o PLAN [--modules MODULES] [--map MAP]
check PLAN --spec OBJECTIVE
test PLAN CASE --spec OBJECTIVE
replay PLAN HISTORY --spec OBJECTIVE
```

Keep test output intact for file replay. For a recorded run, select one writer and use:

```text
run PLAN SUBJECT --id ID --spec OBJECTIVE
list
show ID
replay ID
answer ID RECEIPT
recover ID [RECEIPT]
observe ID FACT
cancel ID
inventory
archive ID
```

Use `init` with `--program-root` to create a missing store explicitly. Managed endpoints handle their own reports. `observe` supplies operational evidence, not a reader annotation. `cancel` withdraws intent; it cannot undo an external write. Inspect retirement separately.

## Resolve a lost reply

1. Read `show ID` on the original root. Inspect history, current `cut` (reduced state), outstanding operation, binding and proofs. Compare `replay ID`. Replay computes a decision; it cannot prove a worker told the truth.
2. If admission was interrupted, reconcile the same ID with the original inputs. Only a fresh `dispatch` authorizes action. A historical request is not a new command.
3. For an existing local claim, query the destination ledger by run and operation. Match payload and original request. With corroboration submit `recover ID RECEIPT`. Never invent an application ID from a transport acknowledgement.
4. Without corroboration use `recover ID` for a claimed local effect to record uncertainty. Distinguish an unsent expired request from work that might already have happened. Investigate before authorizing any replacement.
5. For managed work keep the daemon and original store together. Recover by lookup, not duplicate launch. Inspect settlement and quarantined capacity.

## Symptoms and remedies

| Symptom | Inspect | Next action |
| --- | --- | --- |
| Plan rejected | Objective, action names, outcome shapes, version | Rebuild with the caller's spec. Give each outcome one producer and one controller. |
| No dispatch | Earlier claim, evidence dependencies, deadline, policy menu | Supply missing inputs or reconcile the prior claim. |
| Accepted action, no proof | Adapter facts and correlation | Emit a protocol application fact with the original request and typed result. Keep diagnostics off stdout. |
| Busy root or missing socket | Writer, selected root and user | Use the served client for a running host. Never remove locks or databases to force progress. |
| Launch fails | Absolute cwd, argv, scope support, catalog revision | Check launcher stderr and expected registration. |
| Queue stalls despite closure | Retirement and quarantine | Recover cleanup first. A closed decision is not a free slot. |
| Delta gap | Reader revision, cursor and retention | Rebuild from authorized data. Missing evidence is not a negative result. |

## Rehearse a graph drain

Keep existing graph runs with their original writer. Set `snapshot` to a consistent disposable copy of a stopped graph store, never the live directory. Use an empty private destination. Do not initialize it first.

```sh
dest=$(mktemp -d)
seatd workflow drain-copy "$snapshot" --program-root "$dest"
seatd workflow inventory --program-root "$dest"
```

Read historical records with `archive ID --program-root "$dest"`. Resolve blockers on the original graph system, then take a new snapshot and use another empty destination. No pending run is silently converted. An empty blocker list does not switch services. Keep rehearsal roots separate from live services.

---

[Portability](Portability.md) · [Overview](Programming.md)
