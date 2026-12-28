# Delegation

A packing program needs a weight reading before it can check a parcel. It knows what a valid weighing program may do, but the host will supply the actual plan later. Use an **extension port** for that obligation. The parent fixes the contract before launch. Attaching fills the port; triggering starts the child.

## Declare the waiting parent

In this host-side TypeScript example, `packingEndpoint` and `scaleEndpoint` are already configured managed endpoint declarations. The first supports `pack` and the second supports `weigh`. The child has a single request, no settlement duties and no children.

```ts
import type { CheckObjective } from "@seatd/program/reactions";

const weighing: CheckObjective = {
  action: "weigh",
  timeoutMs: 15000,
  endpoint: { ...scaleEndpoint, cleanupMs: 3000 },
};

const packing: CheckObjective = {
  action: "pack",
  timeoutMs: 45000,
  endpoint: packingEndpoint,
  requires: [
    { id: "weight", producer: "weight", generation: 1, after: [] },
  ],
  extension: {
    maxProposals: 3,
    maxChildren: 1,
    maxActions: 1,
    maxDepth: 1,
    ports: [{
      id: "weight",
      child: weighing,
      actions: ["weigh"],
      reserveMs: 8000,
      successor: "dispatcher",
    }],
  },
};
```

Build the parent against `packing` and the candidate child against `weighing`. The parent needs a matching required evidence entry for every port: `id` and `producer` both equal the port name, `generation` is 1. Here `after: []` means no earlier sibling evidence is required.

The program service supplies the child with the original parcel subject and its own scoped endpoint. It does not hand over parent control. The action grant must contain every child endpoint action, including duties. Use distinct ordinary actions, not control verbs. Further grants can narrow this set but cannot expand it.

## Budget for time and descendants

At declaration, the child's timeout plus cleanup plus the parent's reserve must fit the parent timeout. Here that is `15 + 3 + 8 = 26` seconds. The service checks remaining time at admission too. Waiting 25 seconds before proposing the child leaves only 20 seconds, even though the declaration was valid.

All four budgets are positive. Account for the entire subtree, not just the work you expect to run:

| Limit | Count |
| --- | --- |
| `maxProposals` | At least one per direct port plus the proposal allowances of nested extensions. A refused proposal can spend a proposal. |
| `maxChildren` | Each direct child plus each child's declared descendant allowance. |
| `maxActions` | Each child's request bound plus its settlement duties and its nested action allowance. Do not count the parent's own requests here. |
| `maxDepth` | One for a direct child, plus the largest nested depth. |

For example, if weighing grows a calibration port with two proposals, one child and two actions, the outer minimum becomes three proposals, two children, three actions and depth two. Also grant the calibration action at the outer port and give the weighing program its own matching wait. A waiting child needs a bounded producer; it cannot defer the question back up the tree.

## Start a child program or batch dynamically from a rule

An **extension port** makes any node in a Seatd program a **full-functioning child Seatd program** — including one **written during the run by an agent** or formatted as a multi-slot `@seatd/gym` batch (`lessonAttachment(lessonPlan)`). Declare the port and its typed success/refusal outcomes in `effects`, then issue `attach` from a reaction rule whenever the current problem warrants expansion:

```ts
import { attach, on, port } from "@seatd/program";

const DrillBranch = port<{ proposal: string; batch: string }>("drillBranch", {
  proposal: "string",
  batch: "string",
});

// Expand dynamically on stalled iterations; skip completely on easy ones:
const expand = on({ when: "BranchSynthesized", attaches: [DrillBranch] }, (plan) =>
  attach(DrillBranch, { proposal: plan.proposal, batch: plan.batch }),
);
```

At runtime, Seatd compiles raw data-only `Source` JSON (`compileProgram(source, port.child)`) or rechecks a compiled `ProgramPlan` (`verifyLink`) — or reads `{ artifactId }` committed over `SEATD_BROKER_FD` from an OS-confined (`isolate`) builder — against the parent's immutable `port.child` `CheckObjective`, spending **1 parent request**:

- **Repeated expansion on one port:** Each rule-issued continuation mints `continuation:sha256([port, operation])`, so the parent can expand the same port zero times on an easy iteration or multiple times across stalled categories and rounds within `maxProposals` and `maxChildren`.
- **Multi-slot batches & nested subtrees (`maxDepth >= 2`):** Passing `{ proposal, batch }` routes the child directly through `BatchRunner` (returning `batchStatus`, `expected`, `success`, `loss`, `graded`, `skipped`, `invalid`, and `replacements`). When `port.child` declares nested `extension` ports, the child Seatd program can attach **grandchild Seatd programs** within its escrowed budget.
- **Open-topology evolution (`isOpenTopology: true`):** Setting `isOpenTopology: true` on an `ExtensionPort` lets an agent-authored child or grandchild (`maxDepth >= 2`) invent new custom events (`emits`), local `spec` checks, and loops at runtime while `verifyLink` strictly enforces the port's capability, OS confinement (`deniedPaths`), allowed `actions`, `isSealed: true` promotion monitors, and action/time budget envelope at every depth.
- **Asynchronous multi-day loops (`cap.subprogram`):** When a living organism needs multiple long-running background loops alongside `attach`, declare `cap.subprogram("loops")` (`run`, `spawnLoop`, `cancelLoop`) backed by a matching `extension.ports` grant (`id: "loops"`). Proposals are verified against the grant at every depth and debited from the parent's shared `extension` escrow; spawned loops run concurrently inside the host coordinator, persist owed `scope.keyed` wakes across daemon restarts, and automatically close every worker seat, nested loop, and idle `cap.service` provider on `cancelLoop` or when the parent settles (see `examples/programs/living-organism.ts`).
- **Typed refusal and automatic contraction:** A child proposal can never widen `port.actions`, escape `realmPolicy` or `deniedPaths`, alter `isSealed: true` monitors, exceed `timeoutMs + cleanupMs + reserveMs`, or bypass required proofs; invalid proposals return the port's typed `refused: { reason, status: "refused" }` outcome without crashing the parent. When a child settles, Seatd retires all its seats, pipes, sandboxes, and `cap.service` tickets automatically, collapsing the branch down to one verified receipt. Use `seatd link cancel PARENT PORT TRIGGER EPOCH` to withdraw one child without cancelling the parent.

## Register a plan without starting it

Assume `parcel7` is a waiting parent on the authenticated program service, and `ROOT` selects that service. Inspect the current parent revision first. The example uses revision zero.

```sh
seatd --root "$ROOT" show parcel7
seatd --root "$ROOT" link attach parcel7 weight reading1 0 weigh.plan
seatd --root "$ROOT" link links parcel7
```

The arguments after `attach` are parent ID, port, trigger identity, parent journal revision and compiled child plan. Choose a stable trigger such as `reading1`. Registration verifies and pins the plan and reserves its descendant budget. Expect an attached link owned by the host at epoch 1 and no child launch.

The **revision** protects the parent decision you inspected. The **epoch** identifies who may start this particular child. Do not use one as the other. After a lost response inspect `links`; retry the identical proposal rather than rebuilding it under the same identity. A different plan cannot replace the registration.

## Start directly or transfer the right to start

Choose one path from the attached state. To start under host authority:

```sh
seatd --root "$ROOT" link trigger parcel7 weight reading1 1
```

Alternatively, if `dispatcher` was declared as successor and provisioned as a role, use this sequence **instead**:

```sh
seatd --root "$ROOT" link prepare parcel7 weight reading1 1
seatd --root "$ROOT" link ready parcel7 weight reading1 1 --role dispatcher
seatd --root "$ROOT" link barrier parcel7 weight reading1 1
seatd --root "$ROOT" link activate parcel7 weight reading1 2 --role dispatcher
seatd --root "$ROOT" link trigger parcel7 weight reading1 2 --role dispatcher
```

| After | Who can trigger? |
| --- | --- |
| `prepare` | Nobody. The host has frozen its own start permission. |
| `ready` | Nobody. The successor has acknowledged readiness, not taken ownership. |
| `barrier` | Nobody. Epoch 1 is permanently fenced, including after a restart. |
| `activate` | Only the declared successor at epoch 2. |
| `trigger` | The child has been requested. This is not another transferable start permission. |

If a step is interrupted, read `links parcel7` and continue from the recorded state with the correct role. In particular, a fenced link needs activation, not another epoch-1 trigger. This protocol cannot transfer an already running process or make an external writer stop.

## Consume a result or stop the tree

After verified child settlement, the coordinator delivers the application reference to the matching parent evidence port. The parent runs its own check. A successful weighing does not establish that packing succeeded. An ordinary `observe` call cannot supply the return. Replay uses the committed reference without weighing again.

For a nested registration, take the child ID from `links` and use it as the next parent ID. To withdraw the entire tree, cancel the root:

```sh
seatd --root "$ROOT" cancel parcel7
```

Cancellation or expiry prevents further descendant starts and retires owned endpoints. If admission says the parent is no longer waiting, inspect its current evidence and deadline before spending another proposal. For an exhausted budget or an incompatible child, change the design for a new run rather than trying to enlarge an accepted grant.

See the shipped [parent and child declarations](https://github.com/torad-labs/seatd/blob/main/apps/programs/e2e/_attachment.ts) and [attachment scenarios](https://github.com/torad-labs/seatd/blob/main/apps/programs/e2e/attachment.e2e.test.ts) for a printing example.

---

[Concurrency](Concurrency.md) · [Overview](Programming.md) · [Observers and choices](Observers.md)
