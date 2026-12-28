# Extending Seatd: a program for any program

Seatd is not limited to terminal shells, fixed Unix pipelines, or discrete-token reinforcement learning. It is a **fractal orchestrator language and runtime** where ordinary software execution and machine learning share one reactive model, and **every node in a Seatd program can itself be a full-functioning Seatd program**.

`@seatd/program` is the general-purpose language; `@seatd/gym` and `@seatd/signals` are open Layer-2 dialects (just as React is a library on JavaScript) with full bidirectional composition: a Gym `exercise` can wrap an unchanged operational Seatd program, an ordinary Seatd program can attach a Gym `lesson` batch as one child node, and any Seatd program doing real work automatically produces causal decision-to-outcome evidence.

For full contributor internals, workspace maps, runnable recursive self-improvement (RSI) recipes, static-analysis rules and adapter playbooks, see the [developer guide](https://github.com/torad-labs/seatd/blob/main/docs/development.md).

## Three layers, open by design

| Layer | Packages & binaries | What it owns |
| --- | --- | --- |
| **Layer 0 — Process, terminal, stream & sandbox supervision** | `seatd-daemon`, `seatd-holder`, `seatd-pipe`, `seatd-web`, `@seatd/host`, `@seatd/screen-engine`, `@seatd/pipe-adapter` | Persistent PTY seats, structured v2 pipe streams, `systemd` cgroup limits, `bwrap` and Seatbelt OS confinement (`isolate`), single-turn `SEATD_BROKER_FD` grants, and protocol drivers (`stdio`, `jsonl`, `acp`, `agy`, `claude-stream`, `codex`, or custom executables). |
| **Layer 1 — Universal reactive program kernel** | `@seatd/program`, `apps/programs`, `@seatd/client` | Domain-agnostic state, reducers, reaction rules (`on`), capabilities (`cap.program`, `cap.service`, `cap.stream`), replaceable policy menus (`choose`), clusters, `hot`/`cold` monitors (`spec`), keyed scopes (`replace-by-key`), dynamic child program & batch attachments (`attach` / `link`), and read-only `tap` projections in `workflows.sqlite`. |
| **Layer 2 — Composable domain dialects** | `@seatd/gym`, `@seatd/signals`, and your own domain packages | Multi-role environments, sealed `examiner` grading, `native` / `interactive` / `evaluate` lessons, repeatable `trials`, `lessonAttachment`, read-only `trainingReview` judges, signed causal & transfer credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), and training export/consumption ledgers in a separate `signals.sqlite`. |

Layer 1 knows zero domain nouns: `workflows.sqlite` has no hardcoded tables for tokens, rewards, episodes, or repositories. Layer 2 has no private backdoor into the daemon: `@seatd/gym` compiles directly into ordinary `@seatd/program` plans and batch manifests, and `@seatd/signals` consumes standard read-only `tap` deltas.

## Build living organisms, not static pipelines (co-evolving topology and weights)

Two traps limit what teams build when they first adopt Seatd:

1. **The outer-loop trap:** Keeping stages (such as continuous 50 Hz audio/latent warmup or checkpoint promotion) in an untracked outer Python script because one built-in Layer-2 helper (`NativeSpan` discrete token arrays) targets token sampling. That splits crash recovery, breaks `cap.service` ticket fairness, and severs causal lineage.
2. **The static-pipeline trap:** Putting everything inside Seatd, but wiring it as a rigid linear conveyor belt (`collect → grade → train → test → review`) that executes the exact same fixed sequence on Day 7 as it did on Day 1.

Instead, design long-running autonomous and RSI systems as **living organisms** around a **small deterministic core**:

- **Programs all the way down:** Every node in your graph can be a full Seatd program — an inline `cluster` unit (`Unit extends Source`), a composed `fragment`, a multi-slot `@seatd/gym` `LessonPlan` (`lessonAttachment`), a parallel child loop waking its parent via `seatd keyed` / `seatd awake`, or a **runtime agent-authored child `Source` or `ProgramPlan` attached via `attach(Port, { proposal, batch })` (or `{ artifactId }` over `SEATD_BROKER_FD`)**, including nested `maxDepth >= 2` grandchild subtrees.
- **Compresses when easy, expands when hard:** Cheap mechanistic gates run first. On a clean round, deterministic `match` guards skip expansion (`0` agents spawned, near-zero cost). When attempts stall on a hard failure cluster, the core wakes analyst and architect agents (`trainingReview`, `io: "agent"`, `scope.keyed`) that synthesize new diagnostic specialists, candidate deterministic checks, targeted practice batches, and child Seatd loops. When any branch settles, Seatd retires all its seats, pipes, sandboxes, and `cap.service` tickets automatically, collapsing it back to one verified receipt.
- **Trainable, replaceable coordinators:** Any routing decision can begin as deterministic rules (`match`), delegate to a frontier model or human over a bounded `choose` menu (`servedCheckpoint`), and progressively be replaced by a local model trained on those exact coordinator trajectories — or run in hybrid mode where deterministic rules handle known cases and the model handles uncertainty.
- **Immutable outer constitution & causal evolutionary selection (`transfer@1`):** Spawned agents and child programs can never redefine what improvement means. `verifyLink` enforces the parent's pinned `extension.ports[i].child` `CheckObjective` (capability subsets, `realmPolicy`, budgets, required proofs, and `isSealed: true` `examiner` / kernel-masked held-out tasks), returning a typed `refused` outcome on invalid proposals. Independent exams and `@seatd/signals` `transfer@1` credit select only the checks, exercises, and sub-programs that measurably transfer — so over days of operation, **both the model weights and the organism's computational topology evolve together**.

## Use modality-agnostic outcomes today, or extend Layer 2 cleanly

- `store.exports.publish(..., { purpose: "outcome" })` and `store.consumption` (`plan` → `claim` → `confirm`) carry checkpoint-authenticated causal credit and crash-safe optimizer leases **without requiring `NativeSpan` tokens**. Continuous activation shards, latent digests, or teacher-student vector references travel on verified receipt fields and `GymViewProjector` / `tap` views.
- When a new modality benefits from first-class span validation in `signals.sqlite` (for example, checking frame counts, sample rates, and teacher/student latent digests before `claim`), add a new typed export variant alongside `NativeSpan` in `@seatd/signals`. Zero daemon or `workflows.sqlite` changes are required.

## Extend execution with custom pipe adapters

Any executable can participate in a Seatd program without modifying Seatd:

- **One-shot processes (`io: "stdio"`):** Read mapped stdin/argv/env, exit with a declared code map, and return bounded UTF-8 stdout (parsed as typed JSON fields when complete) plus `outputBytes` and `outputDigest`.
- **Persistent JSONL workers & shared services (`io: "jsonl"`, `cap.service`):** Exchange newline-delimited `{ id, name, arguments, subject }` requests and `{ id, outcome, fields }` (plus `served` for ticketed services) over a long-lived process shared safely across runs and batches.
- **Custom protocol & interruptible turn adapters (`@seatd/pipe-adapter`, `seatd/agent-turn@1`):** Wrap custom servers or agents with an executable adapter emitting Pipe Stream v2 frames. Any capability whose verified catalog advertises `"seatd/agent-turn@1"` with `prompt`, `cancelTurn`, `turn.started`, `turn.completed`, and `application` — whether declared as `io: "agent"` or a custom `pipe-tool` — automatically gains targeted per-turn `replace-by-key` cancellation and `turnProof`-verified replay without killing the underlying process.

## Compose reusable libraries and independent objectives

- **Fragments (`@seatd/program/fragments`):** Package reusable state machines and rule banks with `fragment` and `compose`. Private state and rule IDs are prefixed automatically while public ports and capability bindings compose cleanly.
- **Static constructor factories:** Build parameterized rule helpers (`const makeGate = (service, config) => on(...)`) using immutable configuration objects, ports, SDK capability handles (including actions named `push` or `set`), and `programAction` / `callerAction` `.from(reads)` intents. The compiler verifies purity and alias immutability across modules at build time and lowers everything to pure data.
- **Caller-owned contracts (`--objective`):** Keep execution placement, policy overrides, action redirects/prohibitions, and OS/WASM confinement in an independent caller objective so the same verified participant logic runs unmodified in production, in a fixture `exercise`, and in offline `seatd test` / `seatd replay`.

---

[Gym and evaluation](Gym-and-Evaluation.md) · [Signals and credit](Signals-and-Credit.md) · [Portable programs](Portability.md) · [Developer guide](https://github.com/torad-labs/seatd/blob/main/docs/development.md)
