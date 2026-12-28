# Design recipes for a group of programs

Choose the unit of work before choosing the process model. Five binaries may implement one decision. One long-lived server may support hundreds of independent decisions.

## Recipe: check a parcel, then release it

Use a subscription when the next request depends on the last result. In the [dispatch lab](Dispatch.md), normalization produces data for validation. Imagine a third operation that releases the parcel. Where should that operation go?

- If the goal is **classify**, stop at the validation result. Give a dashboard an optional, field-limited [subscription](Observers.md). A dashboard outage must not block classification.
- If the goal is **record a classification**, require independent [settlement](Evidence.md) before reporting success. Budget for that work even though the ordinary request limit is exhausted.
- If the goal is **release**, make the release itself an explicit effect with its own application evidence. A positive classification permits a request; it cannot prove release. Keep an operation ledger where the release happens.

Before enabling writes, rehearse the awkward case: the destination commits and the response is lost. The supervisor should be able to retrieve the original receipt or report uncertainty. Replay should never release a second parcel.

## Recipe: split a batch without multiplying servers

Suppose twelve manifests share a reference service. Each manifest needs one ordinary action and one audit. A worklist with twelve unique slots needs an action budget of at least 24, even at capacity two. Capacity bounds simultaneous items; it does not divide the required budget.

1. Pin the endpoint catalog and service revision. Use the same revision at the provider and check what the receipt says was served.
2. Give each manifest a slot and its own subject. Store the slot with its business key so an operator can find it after restart.
3. Withdraw a bad slot, not the whole batch. Check that its assignment retired before expecting a free slot. Let the provider release the disconnected client's ticket.
4. If capacity stays occupied, inspect quarantine and proof before abandoning anything. Buying a fresh slot does not resolve a disputed effect.

Use the [batch command patterns](Concurrency.md). If instead every step needs the same in-memory state, use [one worker for several actions](Managed-Lab.md). An in-memory draft is not a recovery ledger.

## Recipe: compose a program that needs another program

A parent is waiting for a weight. The weighing program must first verify the scale. Each box below is a separately admitted program, not an inline function call.

```text
Pack a parcel          owns the release decision
  └─ Weigh parcel      returns the weighing application
       └─ Check scale  returns the calibration application
```

The parent declares a port and an independent child objective. The child can declare another port, with a smaller time window and enough reserve to finish its own work. The outer contract accounts for both descendants, all actions and depth two. Register a plan against the waiting revision, inspect links, then trigger the obligation. Register the grandchild against the child ID returned by the service.

A child does not inherit the parent's authority to approve its own result. A handoff transfers a right to trigger an **unstarted** obligation at its receiver, not a live process. This is recursive composition of bounded programs, not automatic placement across machines. See [delegation](Delegation.md) for the budget arithmetic and handoff sequence.

If the inner step only reuses declarations and needs no independent lifetime, use a [fragment](Portability.md). It becomes part of one verified plan; there is no separate child to cancel or monitor.

## Recipe: put an interactive worker in the loop

Keep a tool that needs a terminal in a seat. Give it a named assignment, send the request and observe its progress. For a tool with a protocol, prefer a pipe adapter that can correlate the response to that request. A quiet screen, an idle prompt and a successful message delivery are three observations, none a proof of task completion.

For example, ask an agent to prepare a change and a separate checker to assess the resulting artifact. Record the artifact identity and checker's verdict together. Let the controller decide whether to request a revision within budget. Give a status monitor only the fields it needs. If the checker cannot identify the artifact, stop and reconcile rather than attributing a later result to the earlier request.

## Recipe: build a living, self-evolving organism instead of a fixed pipeline

Do not wire a multi-day research or training campaign either as an untracked outer script **or** as a fixed linear conveyor belt (`collect → grade → train → test → review`) that pays the same cost on every round and keeps the exact same shape all week:

1. **Keep a small deterministic core and immutable outer constitution.** Pin your fast mechanistic gates, action/time/descendant budgets (`extension`), shared `cap.service` GPU/world providers, and `isSealed: true` `examiner` promotion rules in the root `CheckObjective`. No spawned agent or child program can weaken a gate, enlarge a budget, read held-out `confirm` splits, or grade its own work.
2. **Compress on easy iterations; expand into full child Seatd programs on hard ones.** Run cheap deterministic checks first. When they pass, skip diagnosis and expansion (`0` agents spawned) and advance directly. When attempts stall on a hard failure cluster, wake a read-only diagnosis judge (`trainingReview` with categorical `verdictOptions`) and an architect agent that synthesizes **new Seatd structure** — a specialist sub-program, a candidate deterministic check, or a targeted `@seatd/gym` `LessonPlan` batch — and run it via `attach(Port, { proposal, batch })` (or spawn parallel long-running child loops that wake the parent via `seatd keyed` / `seatd awake`). When a branch finishes, Seatd retires all its seats, pipes, and service tickets automatically, collapsing it to one verified receipt.
3. **Co-evolve topology and weights with independent transfer credit (`transfer@1`).** Test candidate updates and checks on sealed benchmarks (`lesson(..., { mode: "evaluate" })`, which blocks training views mechanically) and attribute `@seatd/signals` `transfer@1` / `weighted@1` credit (`"outcome"` exports + receipt digests for continuous modalities, `NativeSpan` for discrete token spans). Graduate checks, exercises, and sub-programs that measurably transfer into the organism's active playbook for future days, and drop the rest. Any coordinator decision point can also expose a `choose` policy menu (`servedCheckpoint`) so a model trained on coordinator trajectories can progressively take over uncertain routing decisions.

[Extend Seatd](Extending-Seatd.md) · [Gym and evaluation](Gym-and-Evaluation.md) · [Signals and credit](Signals-and-Credit.md) · [Drive terminal workers](Agent-Fleet-Recipes.md) · [Understand pipe seats](Desktop-Pipe-Seats.md) · [Inspect a run](Operations.md) · [Home](Home.md)
