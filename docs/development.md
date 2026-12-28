# Developing on and Extending Seatd

[Technical reference](README.md) · [Architecture](architecture.md) · [Program SDK](program-sdk.md) · [Glossary](glossary.md) · [Contributing](../CONTRIBUTING.md)

Seatd is a **general, expandable program runtime** — a program for any program. It supervises processes, terminals, streams and sandboxes, and coordinates arbitrarily rich multi-stage computations over them from verified evidence.

Whether you are orchestrating two Unix tools, driving a fleet of coding agents, running a 50 Hz continuous audio/latent distillation warmup followed by closed-loop interactive evaluations on a resident GPU service, or building a new domain DSL on top of Seatd, the same architectural rule holds:

> **Model the whole lifecycle as a Seatd program, and extend Layer-2 libraries when a new domain or modality needs new types — never wrap Seatd inside an ad-hoc, untracked outer script just because one existing Layer-2 struct was designed for a different modality.**

This guide covers how Seatd's three layers fit together, how to build complex multi-stage systems on Seatd, how to extend Layer-2 libraries (`@seatd/gym`, `@seatd/signals`, `@seatd/pipe-adapter`) or Seatd's Layer-0/Layer-1 internals, and every codebase boundary enforced by the repository's static checks.

---

## Contents

1. [The three-layer platform architecture](#1-the-three-layer-platform-architecture)
2. [Choosing the right abstraction (and avoiding the outer-loop trap)](#2-choosing-the-right-abstraction-and-avoiding-the-outer-loop-trap)
3. [End-to-end extension recipes](#3-end-to-end-extension-recipes)
   - [3.1 Multi-stage continuous warmup + sealed evaluation + interactive curriculum](#31-multi-stage-continuous-warmup--sealed-evaluation--interactive-curriculum)
   - [3.2 Extending `@seatd/signals` and views beyond discrete `NativeSpan` tokens](#32-extending-seatdsignals-and-views-beyond-discrete-nativespan-tokens)
   - [3.3 Writing custom executable pipe adapters (`@seatd/pipe-adapter` & `seatd/agent-turn@1`)](#33-writing-custom-executable-pipe-adapters-seatdpipe-adapter--seatdagent-turn1)
   - [3.4 Portable fragments, static handle factories and caller-owned actions](#34-portable-fragments-static-handle-factories-and-caller-owned-actions)
   - [3.5 Untrusted execution: OS confinement (`isolate` + `SEATD_BROKER_FD`) vs Core WebAssembly](#35-untrusted-execution-os-confinement-isolate--seatd_broker_fd-vs-core-webassembly)
4. [Workspace & module map (`apps/*` and `packages/*`)](#4-workspace--module-map-apps-and-packages)
5. [Codebase rules enforced by tooling](#5-codebase-rules-enforced-by-tooling)
   - [5.1 File role suffixes (`ast-grep`)](#51-file-role-suffixes-ast-grep)
   - [5.2 Layer and runtime import boundaries (`dependency-cruiser`)](#52-layer-and-runtime-import-boundaries-dependency-cruiser)
   - [5.3 Plain-code and user-agency invariants (`Biome`, `ast-grep`, `worth-check`)](#53-plain-code-and-user-agency-invariants-biome-ast-grep-worth-check)
6. [Playbooks for extending Seatd internals](#6-playbooks-for-extending-seatd-internals)
   - [6.1 Extending `@seatd/program` (expressions, constructors, capabilities, compiler)](#61-extending-seatdprogram-expressions-constructors-capabilities-compiler)
   - [6.2 Extending `@seatd/gym` (environments, episode fences, request budgets, views)](#62-extending-seatdgym-environments-episode-fences-request-budgets-views)
   - [6.3 Extending `@seatd/signals` (credit policies, export schemas, consumption ledger)](#63-extending-seatdsignals-credit-policies-export-schemas-consumption-ledger)
   - [6.4 Extending `seatd-pipe` drivers, translators, or harness profiles](#64-extending-seatd-pipe-drivers-translators-or-harness-profiles)
   - [6.5 Adding a daemon verb and CLI command on wire protocol 1](#65-adding-a-daemon-verb-and-cli-command-on-wire-protocol-1)
7. [Testing, verification and debugging workflow](#7-testing-verification-and-debugging-workflow)

---

## 1. The three-layer platform architecture

Seatd separates **process supervision**, **reactive decision coordination**, and **domain semantics** into three strict layers:

```mermaid
flowchart TB
  subgraph L2["Layer 2 — Open Domain Libraries (pure data compilers & tap subscribers)"]
    Gym["@seatd/gym<br/>environment · lesson · exercise · episode · trials · GymViewProjector"]
    Signals["@seatd/signals<br/>SqliteSignalStore · observeProgram · causal credit · exports · consumption"]
    CustomDSL["Your Domain Libraries<br/>continuous distillation · dataset pipelines · release governance · custom views"]
  end

  subgraph L1["Layer 1 — Universal Reactive Program Kernel (domain-agnostic)"]
    ProgramSDK["@seatd/program<br/>program · cluster · cap · port · reduce · on · spec · scope · fragments"]
    Coordinator["apps/programs<br/>ProgramPlan verifier · workflows.sqlite journal · BatchRunner · tap · links"]
    Client["@seatd/client<br/>SeatdClient · connectPrograms · resolveDaemonSocket"]
  end

  subgraph L0["Layer 0 — Process, Terminal, Stream & Sandbox Supervision"]
    Daemon["apps/daemon (seatd-daemon)<br/>seatd.sock · seat lifecycle · groups · messaging · rio-vt screen state"]
    Holder["apps/holder (seatd-holder)<br/>independent PTY ownership & byte replay across daemon restarts"]
    Pipe["apps/pipe (seatd-pipe) + @seatd/pipe-adapter<br/>v2 durable pipe stream · stdio/jsonl/acp/agy/codex/custom drivers"]
    Host["@seatd/host + @seatd/screen-engine<br/>Linux systemd & bwrap · macOS launchd & Seatbelt · SEATD_BROKER_FD · Rust rio-vt"]
  end

  Gym -->|compiles to ProgramPlan + BatchManifest| ProgramSDK
  CustomDSL -->|compiles to ProgramPlan + Tap profiles| ProgramSDK
  ProgramSDK -->|verified JSON data| Coordinator
  Coordinator -->|read-only tap deltas| Signals
  Coordinator -->|read-only tap deltas| Gym
  Client <-->|wire protocol 1| Daemon
  Client <-->|program frames| Coordinator
  Coordinator <-->|managedPipe / leases / broker FD| Daemon
  Daemon <-->|holder.sock| Holder
  Daemon <-->|wire protocol 1| Pipe
  Daemon --> Host
  Pipe --> Host
```

### Why this separation matters

1. **Layer 0 supervises any executable without opinion.** A process can run in a persistent PTY (`seatd-holder`), over structured pipes (`seatd-pipe`), inside a Linux `systemd` resource slice, or inside a fail-closed OS sandbox (`bwrap` / `sandbox-exec` with single-turn `SEATD_BROKER_FD` grants). New CLI flags, model names, UI prompts, or protocols require configuration (`harness-profiles.json`) or a pipe adapter — never a daemon redesign.
2. **Layer 1 (`@seatd/program`, `apps/programs`) knows zero domain nouns.** `workflows.sqlite` has no tables for tokens, rewards, episodes, gyms, Git branches, or ML checkpoints. It knows only **state**, **reducers**, **reaction rules**, **capabilities**, **clusters**, **monitors**, **scopes**, **extension links**, **batches**, and **read-only taps**. Any computation whose steps take typed inputs and emit verified application receipts can be expressed, recovered after a crash, and deterministically replayed from pure JSON data without executing user code.
3. **Layer 2 (`@seatd/gym`, `@seatd/signals`, and domain packages) is open library code.** `@seatd/gym` does not have a private runtime inside the daemon; it compiles `environment`, `exercise`, `episode`, `lesson`, and `trials` directly into ordinary `@seatd/program` plans and `BatchManifest`s. `@seatd/signals` does not mutate `workflows.sqlite`; it subscribes to authorized read-only `tap` deltas and projects labels, causal credit, exports, and consumption leases into its own external `SqliteSignalStore` (`signals.sqlite`).

Because Layer 2 has no privileged backdoor into Layer 1, **nothing in Layer 2 is a ceiling**. Anything `@seatd/gym` or `@seatd/signals` does can be composed with custom `@seatd/program` rules, and any new modality or domain requirement can extend `@seatd/gym` / `@seatd/signals` (or sit alongside them as a peer Layer-2 module) cleanly.

---

## 2. Choosing the right abstraction (and avoiding the outer-loop trap)

A common mistake when adopting Seatd from an existing Python or shell codebase is looking at one built-in Layer-2 helper — for example, `NativeSpan` (`prompt`, `generated`, `mask`, `behavior.sampled` token IDs and logprobs) in `@seatd/signals` — and concluding: *"Phase A of our pipeline trains continuous 50 Hz latent vectors rather than discrete tokens, so Phase A must stay in an outside Python script and only call Seatd in Phase B."*

That framing treats one Layer-2 struct as the boundary of Seatd. When an outer script coordinates Phase A and Phase B outside Seatd:
- Crash recovery between phases, service ticket accounting, and workspace quarantine fall back to unverified ad-hoc files;
- Pre-phase and post-phase evaluations are no longer causally tied to the exact admitted service revision and seed manifest in one replayable journal;
- Downstream observers (`tap`, `GymViewProjector`, `@seatd/signals`) lose unified lineage across warmup, benchmark gating, interactive training, and graduation.

Instead, map each part of your system to the layer designed for it:

| What your workload needs | How to build it in Seatd |
| --- | --- |
| Run a single CLI, REPL, build, or persistent terminal | Layer 0: `seat`, `seatd declare` / `start`, or `seatd run --id NAME COMMAND ...` |
| Drive a resident GPU trainer, inference server, database, or RPC worker across many steps | Layer 1: `cap.service` (shared capacity/queue + `served` revision tickets) or `cap.program` with `io: "jsonl"` |
| Coordinate multi-stage pipelines (data/teacher prep → dense continuous warmup → pre-gym benchmark → interactive rollout loop → graduation) | Layer 1 + Layer 2: A parent `program` / `cluster` (or dynamically attached child `LessonPlan`s via `attach` / `link`) driving each stage as a verified capability or child batch |
| Evaluate or train an agent/model in a resettable world without leaking answer keys | Layer 2: `@seatd/gym` (`environment`, `exercise`, `episode`, `lesson`, `trials`) with `isSealed: true` `examiner` monitor and `mode: "evaluate"` training-view blocking |
| Attribute delayed, multi-agent, or retractable credit to specific model checkpoints | Layer 2: `@seatd/signals` (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`) over authorized `tap` deltas |
| Export training records for a non-token modality (continuous audio/video frames, latent activation shards, SDFT teacher-student vector pairs, preference pairs) | Use `"outcome"` exports + typed receipt artifact digests (`shardPath`, `sha256`, `frameCount`, `loss`) today, **or** add a typed export variant alongside `NativeSpan` in `@seatd/signals` |
| Drive a custom protocol peer with mid-turn cancellation | Layer 0 + Layer 1: Custom executable `@seatd/pipe-adapter` advertising `seatd/agent-turn@1` (`prompt`, `cancelTurn`, `turn.started`, `turn.completed`, `application`) |

---

## 3. End-to-end extension recipes

### 3.1 Multi-stage continuous warmup + sealed evaluation + interactive curriculum

Suppose you have a resident GPU training/inference engine (serving forward/backward continuous latent updates and model checkpoints) and a two-stage training recipe:
1. **Stage A (Dense continuous warmup):** Align a continuous adapter over batches of 50 Hz frame latents and teacher targets, returning a verified checkpoint digest (`checkpoint: "step-24650"`, `valCosine`, `shardDigest`).
2. **Stage B (Baseline sealed benchmark):** Evaluate `step-24650` on a sealed benchmark manifest (`mode: "evaluate"`, zero training taps permitted) to pin the pre-interactive score.
3. **Stage C (Reactive closed-loop Gym curriculum):** Run multi-chunk interactive episodes (`wait` vs `respond`, turn gates, tool delegation) under `@seatd/gym` + `@seatd/signals`, followed by post-curriculum sealed evaluation and graduation.

Instead of gluing Stages A, B, and C together in an external Python driver, express the **coordinator** as a `@seatd/program` cluster (or parent program with child `LessonPlan` attachments) and expose the GPU engine as a `cap.service` / `io: "jsonl"` worker:

```ts
import { cap, cluster, expr, on, port, reduce, spec, stop } from "@seatd/program";

// Shared resident GPU engine: serves dense latent warmup blocks, checkpoint snapshots, and policy updates.
const Engine = cap.service("gpu-engine", {
  cmd: ["python3", "-m", "trainer.engine_peer"],
  io: "jsonl",
  revision: "engine-v1",
  capacity: 1,
  queue: 8,
  actions: {
    warmupEpoch: {
      input: { manifest: "string", targetStep: "number" },
      outcomes: {
        WarmupReady: { checkpoint: "string", carrierCosine: "number", digest: "string" },
        WarmupFailed: { reason: "string" },
      },
    },
    runBenchmark: {
      input: { checkpoint: "string", suite: "string" },
      outcomes: {
        BenchGraded: { checkpoint: "string", accuracy: "number", evidence: "string" },
        BenchFailed: { reason: "string" },
      },
    },
    runInteractiveWave: {
      input: { checkpoint: "string", wave: "number" },
      outcomes: {
        WaveSettled: { nextCheckpoint: "string", verifiedWins: "number", exclusions: "number" },
        WaveFailed: { reason: "string" },
      },
    },
  },
});

const engine = Engine.client("trainer", {
  use: ["warmupEpoch", "runBenchmark", "runInteractiveWave"],
  namespace: "curriculum",
});

const CurriculumMonitor = spec("curriculum-gate", {
  isSealed: true,
  observes: ["WarmupReady", "BenchGraded", "WaveSettled"],
  state: { baselinePinned: false, finalEvaluated: false },
  initial: "warming",
  successStates: ["graduated"],
  states: {
    warming: {
      kind: "hot",
      on: { WarmupReady: "pre_eval" },
    },
    pre_eval: {
      kind: "hot",
      on: {
        BenchGraded: {
          target: "interactive",
          patch: { baselinePinned: expr.lit(true) },
        },
      },
    },
    interactive: {
      kind: "hot",
      on: { WaveSettled: "post_eval" },
    },
    post_eval: {
      kind: "hot",
      on: {
        BenchGraded: {
          target: "graduated",
          guard: expr.ge(expr.event("accuracy"), expr.lit(0.85)),
          patch: { finalEvaluated: expr.lit(true) },
        },
      },
    },
    graduated: { kind: "cold" },
  },
});

export default cluster("full-curriculum", {
  seats: {},
  clients: { engine },
  wires: [],
  specs: [CurriculumMonitor],
  budget: { maxActions: 16, maxWallMs: 86_400_000 },
  initial: {
    activeCheckpoint: "",
    preGymAccuracy: 0,
    postGymAccuracy: 0,
    phase: "warmup",
  },
  rules: [
    on({ when: "program.started", requests: [engine.actions.warmupEpoch] }, (start) =>
      engine.actions.warmupEpoch({ manifest: start.subject, targetStep: 24_650 }),
    ),
    reduce("WarmupReady", (_, ev) => ({ activeCheckpoint: ev.checkpoint, phase: "pre_eval" })),
    on({ when: "WarmupReady", requests: [engine.actions.runBenchmark] }, (ev) =>
      engine.actions.runBenchmark({ checkpoint: ev.checkpoint, suite: "sealed-eval-v1" }),
    ),
    reduce("BenchGraded", (state, ev) => ({
      preGymAccuracy: state.phase === "pre_eval" ? ev.accuracy : state.preGymAccuracy,
      postGymAccuracy: state.phase === "post_eval" ? ev.accuracy : state.postGymAccuracy,
    })),
    on(
      {
        when: "BenchGraded",
        reads: ["phase", "activeCheckpoint"],
        requests: [engine.actions.runInteractiveWave],
        stops: ["success", "failure"],
      },
      (ev, ctx) =>
        ctx.state.phase === "pre_eval"
          ? engine.actions.runInteractiveWave({ checkpoint: ctx.state.activeCheckpoint, wave: 1 })
          : ev.accuracy >= 0.85
            ? stop("success")
            : stop("failure"),
    ),
    reduce("WaveSettled", (_, ev) => ({ activeCheckpoint: ev.nextCheckpoint, phase: "post_eval" })),
    on({ when: "WaveSettled", requests: [engine.actions.runBenchmark] }, (ev) =>
      engine.actions.runBenchmark({ checkpoint: ev.nextCheckpoint, suite: "sealed-eval-v1" }),
    ),
    on({ when: "WarmupFailed", stops: ["failure"] }, () => stop("failure")),
    on({ when: "BenchFailed", stops: ["failure"] }, () => stop("failure")),
    on({ when: "WaveFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});
```

And when each wave itself is an entire multi-slot `@seatd/gym` batch (`lesson("wave-1", { mode: "interactive", ... })` and `lesson("eval-1", { mode: "evaluate", ... })`), you can either submit each wave's compiled `LessonPlan` through `connectPrograms` (`programs.call("batch", ...)`), or dynamically register child `ProgramPlan`s on parent extension ports (`attach` / `link attach` → `trigger`), exactly as `apps/programs/e2e/multi-role-gym-k3.e2e.test.ts` graduates checkpoints `w2 → w3 → w4` with real OS confinement and zero Layer-2 tables in `workflows.sqlite`.

---

### 3.2 Extending `@seatd/signals` and views beyond discrete `NativeSpan` tokens

`@seatd/signals` supports three distinct patterns for turning program evidence into training updates:

1. **Modality-agnostic scalar credit & artifact pointers (`purpose: "outcome"` + receipt digests):**
   - `store.exports.publish(address, { ..., purpose: "outcome", allocation, operation, subject, version, decision, checkpoint })` requires **no token IDs and no `NativeSpan`**.
   - Your world or engine capability records content-addressed latent/audio/trajectory shard digests (`latentShardDigest`, `frameCount`, `teacherPromptDigest`) on its verified receipt fields, exposed via `tap` or `GymViewProjector` (`@seatd/gym/views`).
   - `store.exports.publish(..., { purpose: "outcome" })` + `store.consumption.plan` / `claim` / `confirm` gives you full checkpoint authentication (`servedCheckpoint`), `sign: -1` contradiction withdrawal, and crash-safe idempotent optimizer consumption for continuous SDFT, contrastive audio alignment, or diffusion/flow updates immediately.
2. **Discrete token SFT and on-policy RL (`purpose: "demonstration"` and `purpose: "on-policy"` with `NativeSpan`):**
   - Built-in `NativeSpan` (`prompt`, `generated`, `mask`, plus `behavior.sampled` token IDs and `behavior.logProbabilities` for `"on-policy"`) validates exact token-span alignment before an optimizer claim is granted.
3. **Adding first-class multimodal / continuous span schemas to Layer 2:**
   - When a continuous or multimodal trainer benefits from database-enforced span invariants (for example, checking `frameCount > 0`, `sampleRateHz`, `carrierDim`, `teacherDigest`, and `studentSlotDigest` inside `exports.publish` just as `NativeSpan` checks token arrays), **extend `@seatd/signals` directly**:
     - Add the typed span union (e.g., `ContinuousLatentSpan` alongside `NativeSpan`) in `packages/signals/src/signal-exports.types.ts` (or `packages/signals/src/signals.types.ts`);
     - Validate its alignment invariants in `packages/signals/src/signal-exports.policy.ts` and persist it in `packages/signals/src/signal-exports.sqlite.ts`;
     - Bind its sample manifest in `packages/signals/src/signal-consumption.sqlite.ts`.
   - Because `@seatd/signals` is pure Layer-2 library code with its own `signals.sqlite`, extending export schemas requires **zero changes to `seatd-daemon`, `seatd-holder`, or `workflows.sqlite`**.

---

### 3.3 Writing custom executable pipe adapters (`@seatd/pipe-adapter` & `seatd/agent-turn@1`)

When an external process speaks a custom wire protocol (a GPU training worker, a custom model server, a language server, or an internal agent CLI), wrap it with `@seatd/pipe-adapter` instead of scraping stdout:

1. **Standard request/application tool adapter (`io: "jsonl"` or custom executable adapter):**
   - Emit a initial `catalog` v2 frame naming `adapter`, `revision`, `evidenceKinds: ["protocol"]`, `actions` (JSON Schema requiring `{ id, request }`), and `facts.application` (JSON Schema requiring `{ id, receipt }`).
   - For each admitted `action` frame, record an `outcome` transport frame (`"applied"`) and a `fact` frame (`fact: "application"`, `evidence: "protocol"`, `payload: { id, receipt }`).
2. **Interruptible turn-based adapter (`seatd/agent-turn@1`):**
   - Any endpoint — whether declared with `io: "agent"` (`pipe-agent`) or as an ordinary `cap.program` tool (`pipe-tool`) with a custom executable `adapter` — gets **targeted per-turn cancellation and verified replay** automatically when its `catalog` frame includes `"seatd/agent-turn@1"` in `interfaces`, provides `prompt` and `cancelTurn` in `actions`, and declares `turn.started`, `turn.completed`, and `application` in `facts` (`apps/programs/src/run/endpoint-catalog.policy.ts`).
   - When a `replace-by-key` scope supersedes an active key:
     - The coordinator pins a cryptographic `turnClaim` digest (`[adapter, revision, source, catalogRev, binding, run, operation, action]`) on the `dispatch` journal entry before sending;
     - `cluster-interrupt.service.ts` waits until `turn.started` is recorded (so queued prompts are never cancelled prematurely) and dispatches `cancelTurn` with `{ turnActionId }` targeting **only** the displaced operation — never killing the shared process or session;
     - The cancelled turn's `application` fact is archived as a `lateReceipt` (`outcome: "check.unknown"`, `turnOutcome: "cancelled"`) verified by `turnProof`, while the replacement turn runs cleanly to completion (`apps/programs/e2e/agent-turn-replacement.e2e.test.ts`).

---

### 3.4 Portable fragments, static handle factories and caller-owned actions

`@seatd/program` lowers inline TypeScript into a pure JSON `ProgramPlan` at build time (`buildProgram` / `seatd build`). No user JavaScript ever runs inside the daemon.

To build large, modular program libraries cleanly:

- **Reusable fragments (`@seatd/program/fragments`):** Wrap sub-programs with `fragment(prefix, source)` and merge them with `compose(name, parts, { terminals })`. Private state keys and rule IDs are namespaced (`prefix.key`), while public events, actions, and capabilities merge deterministically.
- **Constructor declarations & static handle factories:** Synchronous constructor rules (`on({ id, when }, ({ request, emit, stop }) => ...)`) may live inside helper factories (`const makeStep = (tool, config) => on(...)`) provided every call site passes statically resolvable, immutable values (SDK capability handles, `port` handles, `programAction` / `callerAction` handles, or unmutated `const` objects/literals).
  - SDK actions named `push`, `set`, `delete`, etc. (`tool.actions.push({})`) on `cap.program`, `cap.endpoint`, or `cap.service` bindings are recognized statically as action requests rather than collection mutations.
  - Mutations to captured objects — including through container literals (`const holder = { box }; holder.box.x = 1`), destructuring, spreads, or helper return aliases — are rejected at build time with exact `file:line:col` diagnostics (`packages/program/src/constructor-arguments.adapter.ts`).
- **Caller-owned vs objective-bound actions:**
  - Use `callerAction(name, inputShape)` when the submitting host owns the side effect locally (never spawns a seat; cannot collide with bare or qualified capability action names).
  - Use `programAction(name, inputShape)` (and `action.from({ field: "stateKey" })`) when a portable declaration leaves execution ownership to the independent launch `--objective` (`caller: true` vs a managed `endpoint`).

---

### 3.5 Untrusted execution: OS confinement (`isolate` + `SEATD_BROKER_FD`) vs Core WebAssembly

Never rely on an ephemeral working directory for security; ephemeral seats still run as the host Unix user. Seatd provides two true confinement boundaries:

| Need | Mechanism | Key properties |
| --- | --- | --- |
| Run untrusted native binaries, Python tests, compilers, or student patches | **OS confinement (`isolate`)** on capability endpoints (`packages/host/src/`) | Linux `bwrap` (`tmpfs` root + disposable workspace) and macOS `sandbox-exec` (Seatbelt deny rules); fail-closed preflight; automatic exclusion of `.claude`, `.splice`, `.ssh`, `.config`, `.gnupg`, `.aws`, `Library/Keychains` plus `deniedPaths`; optional single-turn `SEATD_BROKER_FD` Unix socketpair severed on turn retirement; `attempt-leases` workspace `reset` / `quarantined` checks. |
| Ship a tiny, portable, deterministic byte transform inside the plan itself | **Core WebAssembly (`confinedEndpoint`)** (`apps/programs/src/`) | Pinned 1–32 KiB WASM module by digest; single 64 KiB page (`seatd.memory`), exports only `transform(i32) -> i32`, ≤ 4096 UTF-8 bytes in/out, single-use VM with zero WASI/filesystem/network imports. |

---

## 4. Workspace & module map (`apps/*` and `packages/*`)

### Applications (`apps/*`)

| Workspace | Binary / Entrypoint | Responsibility |
| --- | --- | --- |
| `apps/daemon` | `seatd-daemon` (`seatd daemon`) | Owns `<root>/seatd.sock`, token auth (`host`, `role`, `seat`, `attach`), PTY/pipe seat registry, `rio-vt` screen state, turn inbox, outbox messaging, `systemd` cgroup slices/scopes, fleet tasks, and `managedPipe` launches. |
| `apps/holder` | `seatd-holder` (`seatd holder`) | Independent process owning PTY master FDs and bounded byte replay over `holder.sock` so terminal seats survive `seatd-daemon` restarts, upgrades, and crashes. |
| `apps/pipe` | `seatd-pipe` (`seatd pipe`) | Non-PTY process supervisor, durable Pipe Stream v2 recorder, `actions.sock` server, built-in drivers (`stdio`, `acp`, `agy`, `claude-stream`, `codex`, custom executable adapters), and Desktop/filter translators. |
| `apps/programs` | `seatd` program coordinator (`seatd-workflows`) | Layer-1 reactive program runtime: `ProgramPlan` admission, `workflows.sqlite` append-only reaction journal, cluster runtime, `replace-by-key` turn/process interruption, `BatchRunner`, child `links` epoch handover, confined WASM runner, `SEATD_BROKER_FD` broker, and read-only `tap` delta projection. |
| `apps/cli` | `seatd`, `seat`, `seatd-attach`, `seatd-send` | Unified CLI parser, `--json` envelope emitter, interactive terminal attach/copy-mode client, workspace TUI, `--remote` SSH relay, `doctor` diagnostics, `upgrade` / `--rollback`, and program command forwarding (`program-cli.adapter.ts`). |
| `apps/web` | `seatd-web` (`seatd web`) | Optional loopback HTTP/WebSocket browser gateway (`web.sock` one-time links, role-scoped daemon proxy, static `xterm` canvas frontend). |

### Shared packages (`packages/*`)

| Package | Layer | Key exports & internals |
| --- | --- | --- |
| `@seatd/protocol` | Layer 0/1 | Pure wire protocol 1 frames, verb schemas, error codes, `SEATD_VARIABLE` environment contract, paste-end-marker detector, Pipe Stream v2 & catalog schemas (`pipe-stream.types.ts`, `pipe-interfaces-catalog.ts`). Zero I/O. |
| `@seatd/host` | Layer 0 | Cross-platform OS abstractions (`linux/`, `darwin/`, `posix/`): `systemd-run` / `launchd`, `sd_notify`, process-tree tracking, `bwrap` & Seatbelt confinement, atomic `private-file.ts` writes. |
| `@seatd/screen-engine` | Layer 0 | Rust `rio-vt` terminal parser (`packages/screen-engine/native/`, Rust `1.94.1`) behind a C ABI loaded via `bun:ffi`, plus pure SGR style policies. |
| `@seatd/holder-protocol` | Layer 0 | Framing and message definitions between `seatd-daemon` and `seatd-holder`. |
| `@seatd/pipe-plan` | Layer 0 | Pure model-switch and harness-profile routing policy shared between daemon harness features and `seatd-pipe`. |
| `@seatd/pipe-adapter` | Layer 0/2 | SDK and compiler (`@seatd/pipe-adapter`, `@seatd/pipe-adapter/compiler`) for authoring custom typed pipe drivers and observers. |
| `@seatd/client` | Layer 0/1 | `createSeatdClient` (`@seatd/client/seatd-client`), `connectPrograms` (`@seatd/client/program-client`), `resolveDaemonSocket` (`@seatd/client/daemon-address`), framing (`@seatd/client/program-frames`), inbox client. |
| `@seatd/program` | Layer 1 | Reactive language DSL (`@seatd/program`), TypeScript-to-JSON compiler (`@seatd/program/compiler`), pure expression AST & evaluator (`./expr`, `./expr-eval`), plan & objective verifier (`./reactions`, `./authority`, `./monitor`, `./schema`), `cluster` (`./cluster`), portable `fragment`/`compose` (`./fragments`). |
| `@seatd/gym` | Layer 2 | Multi-role environments & evaluation compiler (`@seatd/gym`, `@seatd/gym/views`): `environment`, `exercise`, `episode`, `lesson` (`native` / `interactive` / `collect` / `evaluate`), `trials`, `settleTrials`, `trialCounts`, `GymViewProjector`, interactive `epoch`/`observationVersion`/`goalAlreadyMet` fences, and flow-graph request budgeting (`exercise-budget.ts`). |
| `@seatd/signals` | Layer 2 | Post-commit tap consumer & training ledger (`@seatd/signals`, `./sqlite`, `./memory`, `./subscriber`, `./types`): `observeProgram`, `SignalSubscriber`, `SqliteSignalStore`, causal credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), `store.exports` (`publish`, `publishNative`, `withdrawals`), and `store.consumption` (`plan`, `claim`, `confirm`). |

---

## 5. Codebase rules enforced by tooling

Seatd uses **Bun 1.4.5** exclusively (never `node` or `npx`) and enforces architectural invariants mechanically via **Biome**, **ast-grep**, **dependency-cruiser**, **knip**, **TypeScript (`tsc --noEmit`)**, and **`scripts/worth-check.ts`**. No rule is ever suppressed with inline ignore comments.

### 5.1 File role suffixes (`ast-grep`)

Every source file under `apps/*/src/` and structured feature directories names its architectural role in its filename (`ast-grep/rules/file-role-suffix.yml`):

| Suffix | Allowed contents & dependencies |
| --- | --- |
| `*.types.ts` | Pure TypeScript types, interfaces, and compile-time constants. |
| `*.policy.ts` | Pure deterministic domain logic and validation. **Zero I/O**, zero Node/Bun runtime modules, zero imports of services/adapters/handlers. |
| `*.machine.ts` | Pure finite-state machines. Every transition row is tested in a companion `*.machine.test.ts`. |
| `*.port.ts` / `*.repository.ts` | Interface contracts between features and adapters. **Type-only imports** (`ports-are-type-only`). |
| `*.service.ts` | Stateful orchestration and use-case coordination over injected ports. |
| `*.handler.ts` | Transport/CLI request handlers delegating to services and policies. |
| `*.adapter.ts` / `*.sqlite.ts` | Concrete edge implementations (sockets, filesystem, SQLite, child processes, FFI). |
| `*.memory.ts` | Real, full-strength in-memory implementations of ports/repositories used by unit tests (never mocks). |
| `*.contract.ts` | Shared behavioral contract test suites run against both `.memory.ts` and real `.adapter.ts` / `.sqlite.ts` implementations. |
| `_*.ts` | Test-only fixtures, stand-in peers, and world builders (may only be imported by `*.test.ts` and other `_*.ts` helpers). |

### 5.2 Layer and runtime import boundaries (`dependency-cruiser`)

`.dependency-cruiser.mjs` enforces strict one-way dependencies:

- **No cross-app imports (`no-cross-app-imports`):** `apps/daemon`, `apps/holder`, `apps/pipe`, `apps/programs`, `apps/cli`, and `apps/web` never import one another in production code. Shared contracts live in `packages/*`.
- **`apps/pipe` is standalone (`pipe-app-standalone`):** Never imports `screen-engine`, `holder-protocol`, `scripts/`, or other apps.
- **Features and extensions are isolated (`feature-to-other-feature`, `inner-to-outer`):** Features meet only in `composition/` through `*.port.ts` interfaces. Domain files (`*.types.ts`, `*.policy.ts`, `*.machine.ts`) stay pure.
- **Runtime APIs are confined to dedicated adapters:**
  - `node:fs` → only `apps/*/src/adapters/(host-files|transcripts)/`, `packages/host/src/(linux|darwin)/`, and `packages/host/src/files/private-file.ts`.
  - `bun:sqlite` → only `apps/*/src/adapters/sqlite/`, `apps/pipe/src/adapters/agy-state/`, and `packages/signals/src/*.sqlite.ts` (every SQLite connection must configure `PRAGMA busy_timeout`, enforced by `ast-grep/rules/sqlite-requires-busy-timeout.yml`).
  - `bun:ffi` → only `packages/screen-engine/`, `packages/host/src/(linux|darwin)/`, and `apps/holder/src/adapters/procfs-terminal/terminal-peer.adapter.ts`.
  - Platform folders (`packages/host/src/{linux,darwin,posix}/`) → imported only in an app's `composition/` root (`host-adapters-from-composition-only`).

### 5.3 Plain-code and user-agency invariants (`Biome`, `ast-grep`, `worth-check`)

- **Boolean names (`boolean-prefix.yml`):** Boolean variables, properties, and parameters use prefixes like `is`, `has`, `can`, `should` (unless fixed by an external wire schema).
- **Positional parameters (`positional-parameters.yml`):** Functions take clear inputs (at most 3–4 positional parameters; pass an options object for broader context).
- **No swallowed errors or floating promises (`no-swallowed-errors.yml`, `no-uncaught-void-promise.yml`):** Handle errors at external boundaries; never silently catch and discard failures.
- **No dynamic runtime code loading (`no-runtime-load.yml`):** Daemon and program execution never dynamically evaluate arbitrary user scripts or plugins.
- **Atomic whole-file replacement (`one-atomic-replace.yml`):** Whole-file writes go through `packages/host/src/files/private-file.ts` (temp file + sync + rename + dir sync).
- **User agency (`scripts/worth-check.ts` & `scripts/dead-ends.ts`):** Software never refuses a user or agent with a dead-end message like *"nothing was done, stop your work first"*. When an action has a side effect, name what will happen and provide the explicit flag or choice that performs it anyway. Tests must enter the product through real behavior and assert real outcomes — never count mock calls.

---

## 6. Playbooks for extending Seatd internals

### 6.1 Extending `@seatd/program` (expressions, constructors, capabilities, compiler)

1. **Pure expression operators (`expr.*`):**
   - Add the AST variant in `packages/program/src/program-data.types.ts` and constructor helper in `packages/program/src/expr.policy.ts`.
   - Enforce depth (`≤ 32`), array length (`≤ 256`), and shared 65,536-op evaluation budget in `packages/program/src/expr-eval.policy.ts` and schema/type validation in `packages/program/src/verify-expr.policy.ts`.
   - If TypeScript arrow lowering should emit the operator (e.g., array methods or operators inside `reduce` / `on` / `spec`), update `packages/program/src/lower-expression.adapter.ts`.
2. **Constructor capture & purity analysis:**
   - Static AST checks for `on({ id, when }, ({ ... }) => ...)` live in `packages/program/src/{constructors.adapter.ts, constructor-bindings.adapter.ts, constructor-arguments.adapter.ts, constructor-scope.adapter.ts, constructor-sdk.adapter.ts}`.
   - Always trace aliases across modules (`ConstructorScope.references`) and verify both positive lowering cases and fail-closed mutation rejections in `constructor-bindings.adapter.integration.test.ts` / `constructor-factory.adapter.integration.test.ts`.
3. **New capability or endpoint option:**
   - Update `packages/program/src/{capabilities.types.ts, bindings.ts, native-outcomes.policy.ts}`, verifier checks in `packages/program/src/reactions.policy.ts`, and runtime dispatch/interruption/replay in `apps/programs/src/run/{cluster-runtime.service.ts, cluster-interrupt.service.ts, endpoint-catalog.policy.ts, endpoint-evidence.policy.ts, late-receipt.policy.ts}`.

### 6.2 Extending `@seatd/gym` (environments, episode fences, request budgets, views)

- **Role boundaries & sealing:** `packages/gym/src/roles.ts` and `exercise-contract.ts` enforce `assertParticipantBoundary` so participants never read `sealedFields` or invoke `sealedActions` on `examiner`.
- **Interactive observation fences:** `packages/gym/src/{episode.ts, episode-rules.ts, episode-controls.ts, lesson.ts}` generate the `epoch`, `observationVersion` (paged history without eviction), and `goalAlreadyMet: false` reducers and guards. Remember the single-writer-per-event invariant: merge participant reducers with fence reducers in `addReducers` (`episode-rules.ts`) rather than emitting two reducers on the same `when` port.
- **Request budgeting:** `packages/gym/src/{exercise-flow.ts, exercise-budget.ts}` walks the event-to-action flow graph (`segments`) to compute `required` (`reset` + per-turn auxiliary/apply work + terminal summary + `examiner.grade`) and `retry` (typed `apply` rejection recovery and service replan loops up to `MAX_REQUESTS = 256`). Any new control transition in `@seatd/gym` must be reflected in `flow()` so `budget()` reserves exact capacity through grading.
- **Read-only views:** `packages/gym/src/views.ts` (`GymViewProjector`) projects tap deltas into `@seatd/signals` stores; `lesson(..., { mode: "evaluate" })` mechanically rejects any view with `purpose: "training"`.
- **Batch-mode child attachments & non-blocking training review (`packages/gym/src/review.ts`):**
  - `lessonAttachment(lessonPlan)` packages a compiled `LessonPlan` (`{ proposal, batch }`) so a parent campaign rule attaches a multi-slot batch directly to `BatchRunner` in 1 parent request with zero external loop.
  - `trainingReview(id, { cwd, sealedPaths, readOnlyFrom, extraInstructions, verdictOptions, ... })` (backed by `seatd review` / `@seatd/gym/review-worker`) runs Claude Code through Splice on owned hosts only (`detectRentalHost` refuses rentals), with `--restricted --setting-sources "" --strict-mcp-config --tools Read,Grep,Glob` (confining file reads to `readOnlyFrom` / `cwd` + explicit input paths with zero `Bash` or MCP servers) inside an OS-enforced read-only filesystem mount (`bwrap --ro-bind / /` on Linux, `sandbox-exec (deny file-write*)` on macOS) that kernel-masks all `sealedPaths` (`confirm` splits). It unwraps both single-object and verbose array JSON envelopes from `claude --output-format json`, validates one checked finding (`validateReviewFinding`: `evidence`, `cause`, `strongestOtherCause`, `proposedChange`, `predictedResult`, plus optional categorical `verdict` from `verdictOptions`), and wires both `ReviewCompleted` and `ReviewSkipped` to `ReviewSettled` so a failed or empty review never halts training.

### 6.3 Extending `@seatd/signals` (credit policies, export schemas, consumption ledger)

- **Causal credit policies:** `packages/signals/src/{signal-credit.policy.ts, signal-recipients.policy.ts, signal-transfer.policy.ts}` evaluate tap deltas (`ReactionTapDelta` and `AnnotationTapDelta`). Preserve the core invariants:
  - Contradiction (`sign: -1` withdrawal + `exclusion("disputed")`) always takes precedence over eligibility, even when the contradicting report carries no causal decision edges;
  - Restricted splits (`split !== "train" && split !== "training"`) and permission restrictions redact `operation`/`subject`/`version` before recording exclusions so held-out exam identities never leak into `signals.sqlite`;
  - Multi-recipient allocations (`shared@1` / `weighted@1`) pin the full group in `claimValue` atomically.
- **Exports & optimizer consumption:** `packages/signals/src/{signal-exports.sqlite.ts, signal-consumption.sqlite.ts}` separate **delivery** (`exports.publish` / `acknowledge` / `withdrawals`) from **scheduled optimizer execution** (`consumption.plan` / `claim` / `confirm`). A retry after an interrupted trainer call must return `"reconcile"`, never a second `"dispatch"`.

### 6.4 Extending `seatd-pipe` drivers, translators, or harness profiles

- **Declarative CLI knowledge (`default-profiles.json` / `<root>/harness-profiles.json`):** Busy patterns, dialog prompts, session-resume flags, transcript paths, and model-switch routes belong in JSON profile data (`docs/harness-profiles.md`), reloadable on `SIGHUP`, with zero code changes.
- **Built-in protocol drivers (`apps/pipe/src/`):**
  - `apps/pipe/src/acp/` (`agy` and general ACP translators) is verified by the 5,000-case `fast-check` state-space property suite (`acp-session-model.service.test.ts`, `acp-turn-background-model.service.test.ts`, `acp-agent-surface.service.test.ts`). Use the injected `turnTimer` port (never raw `setTimeout` / `Bun.sleep`) for session waits, and record trace events before sending across edges.
  - `apps/pipe/src/codex/` routes events and ends turns through its single-owner tables (`codex-events-by-table`, `codex-turn-ends-in-one-place`).

### 6.5 Adding a daemon verb and CLI command on wire protocol 1

Wire protocol 1 stays backward-compatible (`packages/protocol/`):
1. Define request/response types and capability flags in `packages/protocol/src/` (pure data, zero I/O).
2. Add the access-table row in `apps/daemon/src/server/` (`verb-access-from-table.yml`, `verb-access-decided-by-row.yml` — deciding `host`, `role`, `seat`, and `attach` token permissions plus `launchesSeat` / `endsHandedWork` flags).
3. Implement pure domain transitions (`*.policy.ts` / `*.machine.ts`), port interfaces (`*.port.ts`), `.memory.ts` + real adapters, and service/handler wiring in `apps/daemon/src/composition/`.
4. Expose the typed method on `SeatdClient` (`packages/client/src/`) and add kebab-case + camelCase alias routing and `--json` help metadata in `apps/cli/src/`.

---

## 7. Testing, verification and debugging workflow

1. **Work in a Git worktree, never in the main checkout.** Keep the main checkout clean on `main`.
2. **Write all code, tests, and docs first.** Do not run partial checks after every file edit, and instruct subagents not to run checks (`scripts/agent-checks.ts` enforces this).
3. **Write behavioral tests with real `.memory.ts` ports:**
   - `*.test.ts` — fast unit tests over pure policies, state-machine transition tables, and `.memory.ts` ports (no real filesystem/sockets/processes; enforced by `ast-grep/rules/unit-test-real-io.yml`).
   - `*.integration.test.ts` — tests a real edge (SQLite, Unix socket, compiler bundle, OS confinement).
   - `*.e2e.test.ts` — boots an isolated private daemon (`plainPlace("private")` / `isolated(resources)`) and exercises full CLI/socket/restart/replay flows.
   - Cover late, duplicate, and out-of-order events on every state change, and rejection cases on every verifier.
4. **If you edited `wiki/*.md`, regenerate the offline handbook:**
   ```sh
   sh docs/render-handbook.sh
   ```
   This validates every `wiki/_Sidebar.md` entry, cross-chapter link, and intra-chapter `#anchor`, and updates `docs/handbook.html` (and `examples/workflows/dispatch.sh`).
5. **Run the single changed-file check once:**
   ```sh
   bun run check:changed
   ```
   `check:changed` runs Biome, ast-grep, dependency-cruiser, incremental workspace + isolated-declaration TypeScript checks, `worth-check.ts`, and only the test files matching changed sources (caching passed digests so fixes re-run only what failed). Leave the full cross-platform shard matrix to PR CI.
6. **Debug runs and journals directly:**
   - `seatd build FILE.ts -o plan.json --map map.json` and `seatd check plan.json --objective obj.json` to inspect lowered rules, schemas, and budgets offline.
   - `seatd test plan.json fixture.json > history.json` and `seatd replay plan.json history.json` to simulate and verify determinism without a daemon.
   - `seatd --root "$ROOT" inspect RUN_ID`, `seatd --root "$ROOT" show RUN_ID`, and `seatd --root "$ROOT" replay RUN_ID` to trace live or post-crash causal history.
   - `seatd doctor` to verify daemon socket, root permissions, holder connectivity, and launcher capabilities.
