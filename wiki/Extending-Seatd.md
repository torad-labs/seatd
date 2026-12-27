# Extending Seatd: a program for any program

Seatd is not limited to terminal shells, fixed Unix pipelines, or discrete-token reinforcement learning. It is an expandable, three-layer program platform where **any computation that takes inputs and produces verifiable evidence** — from two CLI commands to a multi-day GPU training and evaluation curriculum — runs under one durable, replayable control model.

For full contributor internals, workspace maps, static-analysis rules and adapter playbooks, see the [developer guide](https://github.com/torad-labs/seatd/blob/main/docs/development.md).

## Three layers, open by design

| Layer | Packages & binaries | What it owns |
| --- | --- | --- |
| **Layer 0 — Process, terminal, stream & sandbox supervision** | `seatd-daemon`, `seatd-holder`, `seatd-pipe`, `seatd-web`, `@seatd/host`, `@seatd/screen-engine`, `@seatd/pipe-adapter` | Persistent PTY seats, structured v2 pipe streams, `systemd` cgroup limits, `bwrap` and Seatbelt OS confinement (`isolate`), single-turn `SEATD_BROKER_FD` grants, and protocol drivers (`stdio`, `jsonl`, `acp`, `agy`, `codex`, or custom executables). |
| **Layer 1 — Universal reactive program kernel** | `@seatd/program`, `apps/programs`, `@seatd/client` | Domain-agnostic state, reducers, reaction rules (`on`), capabilities (`cap.program`, `cap.service`, `cap.stream`), clusters, `hot`/`cold` monitors (`spec`), keyed scopes (`replace-by-key`), dynamic child attachments (`link`), batches, and read-only `tap` projections in `workflows.sqlite`. |
| **Layer 2 — Composable domain libraries** | `@seatd/gym`, `@seatd/signals`, and your own domain packages | Multi-role environments, sealed `examiner` grading, `native` / `interactive` / `evaluate` lessons, repeatable `trials`, signed causal credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), and training export/consumption ledgers in a separate `signals.sqlite`. |

Layer 1 knows zero domain nouns: `workflows.sqlite` has no hardcoded tables for tokens, rewards, episodes, or repositories. Layer 2 has no private backdoor into the daemon: `@seatd/gym` compiles directly into ordinary `@seatd/program` plans and batch manifests, and `@seatd/signals` consumes standard read-only `tap` deltas.

## Avoid the outer-loop trap

When building a multi-stage system — for example, dense continuous 50 Hz audio or latent distillation on a GPU worker followed by sealed benchmark checks and closed-loop interactive episodes — do **not** relegate early stages to an ad-hoc outer Python script just because one existing Layer-2 helper (such as `NativeSpan` token arrays in `@seatd/signals`) targets discrete token sampling.

Keeping stages outside Seatd splits recovery, breaks service ticket accounting, and severs causal lineage between warmup checkpoints, benchmark gates, and interactive rollouts. Instead:

1. **Model the whole pipeline as a Seatd program or parent-child tree.** Bind resident GPU trainers, inference servers, dataset builders, and evaluators as `cap.service` (shared capacity, queue bounds, and `served` revision tickets) or `cap.program` (`io: "jsonl"` / `"stdio"` / `"pty"` / `"agent"`). Gate stage transitions (`warmup` → `pre-benchmark` → `interactive wave` → `post-benchmark` → `graduated`) with a `spec` monitor and typed receipts.
2. **Use modality-agnostic outcomes today, or extend Layer 2 cleanly.**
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
