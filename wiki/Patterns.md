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

## Recipe: coordinate a multi-stage training and evaluation curriculum

Suppose a model recipe needs a continuous latent warmup on a GPU service, a sealed baseline benchmark, an interactive closed-loop training wave, and a final graduation gate. Do not split the warmup into an untracked outer script and only invoke Seatd for the interactive wave:

1. Declare the resident GPU engine as a shared `cap.service` (pinning `revision`, `capacity` and `queue`) so warmup steps, policy sampling and checkpoint updates share explicit tickets and recovery records.
2. Express the phase transitions (`warmup` → `pre-benchmark` → `interactive wave` → `post-benchmark` → `graduated`) in one coordinating `cluster` or parent-child `attach` tree guarded by a `spec` monitor.
3. Run sealed benchmarks with `@seatd/gym` `lesson(..., { mode: "evaluate" })` (which blocks training views mechanically) and interactive waves with `lesson(..., { mode: "interactive" })`, projecting causal credit and optimizer leases into `@seatd/signals` (`"outcome"` exports + receipt digests for continuous artifacts, `NativeSpan` for token rollouts, or extended Layer-2 span schemas).

[Extend Seatd](Extending-Seatd.md) · [Gym and evaluation](Gym-and-Evaluation.md) · [Signals and credit](Signals-and-Credit.md) · [Drive terminal workers](Agent-Fleet-Recipes.md) · [Understand pipe seats](Desktop-Pipe-Seats.md) · [Inspect a run](Operations.md) · [Home](Home.md)
