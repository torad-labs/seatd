# Developing on and Extending Seatd

[Technical reference](README.md) · [Architecture](architecture.md) · [Program SDK](program-sdk.md) · [Glossary](glossary.md) · [Contributing](../CONTRIBUTING.md)

Seatd is a **general, fractal program runtime and orchestrator language** — **a program for any program**, where **ordinary software execution and machine learning share one reactive model** and **every node in a Seatd program can itself be a full-functioning Seatd program**.

Whether you are orchestrating two Unix tools, driving an autonomous Git engineering fleet, running a 50 Hz continuous audio/latent warmup followed by closed-loop interactive evaluations on a resident GPU service, or running a **multi-day self-improving organism** that spawns new Seatd sub-programs, new deterministic gates, and new training loops until its topology at the end of the week looks completely different from Day 1, two architectural principles hold:

> 1. **Avoid the outer-loop trap:** Model the whole lifecycle in Seatd and extend Layer-2 dialects (`@seatd/gym`, `@seatd/signals`, or your own packages) when a modality needs new types — never wrap Seatd inside an untracked outer script just because one existing Layer-2 struct targets a different modality.
> 2. **Avoid the static-pipeline trap:** Never flatten Seatd into a rigid conveyor belt (`step1 → step2 → step3 → review`). Build a **small deterministic core** with immutable outer gates and budgets that **expands organically** (spawning specialist agents, candidate checks, practice batches, and nested child Seatd programs) when an iteration hits a hard problem, **contracts back to a single verified receipt** when branches close, and retains only the sub-programs and exercises that measurably improve independent performance.

This guide covers how Seatd's three layers fit together, how to design living, fractal, self-improving systems on Seatd, how to extend Layer-2 dialects (`@seatd/gym`, `@seatd/signals`, `@seatd/pipe-adapter`) or Seatd's Layer-0/Layer-1 internals, and every codebase boundary enforced by the repository's static checks.

---

## Contents

1. [The three-layer platform architecture](#1-the-three-layer-platform-architecture)
2. [Thinking in Seatd: living organisms, fractal program nodes, and co-evolving topology](#2-thinking-in-seatd-living-organisms-fractal-program-nodes-and-co-evolving-topology)
   - [2.1 Three ways people use Seatd — and why only the third unlocks it](#21-three-ways-people-use-seatd--and-why-only-the-third-unlocks-it)
   - [2.2 Programs all the way down: five ways a node is itself a full Seatd program](#22-programs-all-the-way-down-five-ways-a-node-is-itself-a-full-seatd-program)
   - [2.3 Trainable, replaceable coordinators and automatic causal signals everywhere](#23-trainable-replaceable-coordinators-and-automatic-causal-signals-everywhere)
   - [2.4 Choosing the right layer across modalities](#24-choosing-the-right-layer-across-modalities)
   - [2.5 Common anti-patterns vs native Seatd idioms](#25-common-anti-patterns-vs-native-seatd-idioms)
3. [End-to-end architecture & extension recipes](#3-end-to-end-architecture--extension-recipes)
   - [3.1 Living, multi-day RSI organism: co-evolving topology and weights](#31-living-multi-day-rsi-organism-co-evolving-topology-and-weights)
   - [3.2 Multi-stage continuous warmup + shared GPU services (`cap.service`) + replaceable policy menus](#32-multi-stage-continuous-warmup--shared-gpu-services-capservice--replaceable-policy-menus)
   - [3.3 Extending `@seatd/signals` and views beyond discrete `NativeSpan` tokens](#33-extending-seatdsignals-and-views-beyond-discrete-nativespan-tokens)
   - [3.4 Writing custom executable pipe adapters (`@seatd/pipe-adapter` & `seatd/agent-turn@1`)](#34-writing-custom-executable-pipe-adapters-seatdpipe-adapter--seatdagent-turn1)
   - [3.5 Portable fragments, static handle factories and caller-owned actions](#35-portable-fragments-static-handle-factories-and-caller-owned-actions)
   - [3.6 Untrusted execution: OS confinement (`isolate` + `SEATD_BROKER_FD`) vs Core WebAssembly](#36-untrusted-execution-os-confinement-isolate--seatd_broker_fd-vs-core-webassembly)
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

## 2. Thinking in Seatd: living organisms, fractal program nodes, and co-evolving topology

Most orchestration frameworks start with an LLM agent and bolt tools onto it, or freeze a DAG of shell commands beforehand. Seatd starts from the opposite premise: **any running program can be an actor, an environment, a verifier, or a decision-maker, and every node in a Seatd program can itself be a full-functioning Seatd program.** `@seatd/program` is the orchestrator language; `@seatd/gym` and `@seatd/signals` are open Layer-2 dialects (just as React is a library on JavaScript).

### 2.1 Three ways people use Seatd — and why only the third unlocks it

| Pattern | What it looks like | Why it falls short (or wins) |
| --- | --- | --- |
| **Anti-pattern A: Outer-loop glue** | An external Python/bash loop runs warmup, grading, and retries in ad-hoc scripts and calls Seatd only for isolated leaf commands. | Splits crash recovery across unverified files, breaks `cap.service` ticket fairness, and severs causal lineage between warmup checkpoints, benchmark gates, and interactive rollouts. |
| **Anti-pattern B: Rigid linear pipeline** | Every stage is inside Seatd, but wired as a fixed conveyor belt (`collect → grade → train → test → review`), spending the same heavy graph on every round and never growing new structure. | Underutilizes Seatd by an order of magnitude: easy iterations pay full ceremony, stalled iterations cannot invent new specialist loops or checks, and the program on Day 7 has the exact same static shape it had on Day 1. |
| **Native Seatd: Living, self-evolving organism** | A **small deterministic core** with an immutable outer constitution (`CheckObjective`, budgets, promotion rule, sealed `examiner`) reacts to evidence: **compressing** to fast deterministic steps when an iteration is clean, and **expanding** into agent-authored child Seatd programs, specialist loops, candidate deterministic gates, and targeted practice batches when stalled — keeping what measurably transfers and pruning the rest. | **Weights and computational topology co-evolve together.** Over days of execution, the organism accumulates verified checks, decomposition sub-programs, and specialized training loops tailored to real bottlenecks — while remaining mathematically unable to weaken its own gates, budgets, or held-out exams. |

```mermaid
flowchart TD
  Core["Small Deterministic Core + Immutable Constitution<br/>(CheckObjective · budgets · sealed examiner · active playbook)"]
  Gate["Fast Mechanistic Gates First<br/>(Rust/TS verifiers · WASM · spec guards · active evolved checks)"]
  Core --> Gate
  Gate -->|"Clean / easy iteration<br/>(0 agents spawned, near-zero cost)"| Promote["Independent Sealed Exam & Promotion<br/>(contracts immediately)"]
  Gate -->|"Hard / stalled failure cluster"| Expand["Organic Expansion<br/>(spawn analyst / architect agents · trainingReview · scope.keyed)"]
  Expand -->|"Agent synthesizes data-only Source / ProgramPlan<br/>+ optional LessonPlan BatchManifest"| Attach["Runtime Verified Child Program Node (attach)<br/>(checked against pinned port.child objective;<br/>can spawn grandchild Seatd programs & concurrent batches)"]
  Attach -->|"Invalid / over-budget proposal"| Refused["Typed Refusal Outcome<br/>(parent stays healthy; drops or revises)"]
  Attach -->|"Branch settles & retires all seats/pipes/tickets"| Judge["Independent Gate & Transfer Check<br/>(never self-graded by proposing agent)"]
  Judge -->|"Positive transfer (@seatd/signals transfer@1)"| Evolve["Graduate Check / Exercise / Sub-Program<br/>into Active Playbook for Future Days"]
  Judge -->|"No gain or regression (sign: -1 withdrawal)"| Prune["Drop Branch & Record Prediction History"]
  Evolve --> Promote
  Prune --> Core
  Promote -->|"Next epoch / multi-day loop"| Core
```

### 2.2 Programs all the way down: five ways a node is itself a full Seatd program

Never assume a node in a Seatd graph has to be a bash script, a Python wrapper, or a single model prompt. In Seatd, **nodes are fractal — any node can be a complete Seatd program** with its own event loop, state, reducers, `spec` safety monitors, `cluster` of tools and agents, `BatchRunner` concurrency pool, and child extension ports:

| Fractal node mechanism | How a parent program invokes it | Concurrency, budget & authority |
| --- | --- | --- |
| **1. Runtime-attached child & open-topology grandchild programs (`attach` + `isOpenTopology: true` + `tsProposal` / `instantiate`)** | A rule calls `attach(Port, { proposal, batch })` with `tsProposal(pathOrCode, { initial })` (a `.ts` Seatd program authored at runtime and compiled inside OS confinement!), `instantiate(childTemplate, { era: ctx.state.era })` (typed parameterized invocation without string concatenation), or `attach(Port, { artifactId })` (`SEATD_BROKER_FD`). Setting `isOpenTopology: true` on `extension.ports[i]` lets an agent-authored `.ts` program, `Source`, or `ProgramPlan` invent brand-new custom events (`emits`), local `spec` gates, and loops (`packages/program/src/open-topology.policy.ts`). | Spends **1 request** in the parent (out of `MAX_REQUESTS = 256`) while running an entire child `ProgramPlan` (`child:<uuid>`). `.ts` proposals are compiled in an OS-isolated (`bwrap`/Seatbelt), networkless subprocess with `root` + `deniedPaths` kernel-masked, then checked by `verifyLink` against the port's capability/confinement/action envelope, `isSealed: true` monitors, and budgets at every depth (`maxDepth >= 2` grandchildren included); invalid proposals return typed `refused` without crashing the parent (`apps/programs/e2e/gym-organism-authoring.e2e.test.ts`). |
| **2. Single-rule multi-slot batch attachment (`lessonAttachment` + `BatchRunner`)** | Pass `{ proposal, batch }` to `attach` (or `lessonAttachment(lessonPlan)` from `@seatd/gym`). Seatd routes the child directly through `BatchRunner` (`apps/programs/src/composition/batch-attachment.ts`). | Runs hundreds of concurrent trial/agent slots (`capacity`, `maxReplacements`, `stopAfterSuccesses`, shared `cap.service` ticket rotation) in **1 parent request** with zero external driver loop, returning `batchStatus`, `expected`, `success`, `loss`, and `graded` when all slots retire. |
| **3. Multi-port parallel waiting frontiers (`requires` + `extension.ports`)** | Declare multiple `requires` evidence ports (`after: []` for parallel peers, or `anyOf` alternatives) backed by distinct `extension.ports` with different child `CheckObjective` shapes; attach and trigger them concurrently (`seatd link attach` / `trigger`). | Runs **heterogeneous child Seatd programs simultaneously** while the parent waits at `cut.phase === "waiting"`, advancing only when required independent receipts settle (`apps/programs/src/adapters/sqlite/links.sqlite.integration.test.ts`). |
| **4. First-class asynchronous multi-day loops (`cap.subprogram`)** | Bind `cap.subprogram("loops")` with a matching `extension.ports` grant (`id: "loops"`) and call `loops.actions.spawnLoop({ childRunId, subject, proposal, batch, wakeScope, wakeKey, wakeEvent })`, `loops.actions.cancelLoop({ childRunId })`, or synchronous `loops.actions.run(...)` (`examples/programs/living-organism.ts`). | Verified against the port grant via `verifyLink` and debited from the parent's shared `extension` escrow at every depth. Runs inside the host coordinator with zero wrapper seat and zero host-token exposure, persists owed `scope.keyed` wakes across daemon crashes, and automatically retires every nested loop, worker seat, and now-idle `cap.service` provider on `cancelLoop` or parent settlement (`apps/programs/e2e/living-organism-evolution.e2e.test.ts`). |
| **5. Inline sub-program clusters & reusable fragments (`clusters: [unitA, unitB]`, `fragment` / `compose`)** | Pass complete `Unit` sub-programs (`Unit extends Source`, owning private `initial` state, `reducers`, `rules`, `caps`, `drainOrder`, and `budget`) into `clusters`, or compose namespaced rule banks via `fragment` and `compose`. | Modularizes complex logic into self-contained Seatd sub-programs inside a single verified `ProgramPlan`, sharing `cap.service` providers without multiplying server processes (`apps/programs/e2e/cluster-attachment.e2e.test.ts`). |

**Who writes the child's grant? (`verifyLink` invariant):**
In `attach`, **only the parent/ancestor `CheckObjective` (`extension.ports[i].child`, `actions`, `realmPolicy`, `reserveMs`) defines the authority envelope** — never the agent's runtime proposal (`packages/program/src/reactions.policy.ts`). At runtime, an agent writes arbitrary child **control flow** (`Source` state, reducers, rules, branching, clusters, and `Batch` slots) within the capabilities granted on `port.child`. Seatd never dynamically `import()`s or executes arbitrary JavaScript from a proposal, and an invalid or over-budget proposal never crashes the parent — it debits 1 proposal and commits the port's typed `refused: { status: "refused", reason }` outcome. *(When a trusted architect node needs to synthesize and rehearse a standalone `.ts` Seatd program with brand-new local tool bindings, bind a capability that runs `seatd check` + `seatd test` + `seatd run --root SUBROOT` inside an isolated sandbox.)*

### Network and filesystem masking

`cap.agent` with `sandbox: { deniedPaths: ["/datasets/confirm"] }` keeps the agent-turn translator and host networking. Set `network: "none"` to isolate the agent's network too. A sandboxed `cap.program` defaults to offline isolation; for an HTTP tool use `sandbox: { network: "inherit", deniedPaths: ["/datasets/confirm"] }` to keep its stdio or JSONL translator. The managed wrapper masks the denied paths and allows writes in the effective workspace and temporary storage. It is not the offline broker sandbox: other host files can be readable, and network services can expose data independently of filesystem masks.

`organism(name, config)` uses the organism's `sealedPaths` for its gate, architect, reviewer and granted child tools, but leaves the examiner access to the answers. A child cannot widen an offline network grant or remove the required masks.

A keyed event arriving during an operation, attachment or batch waits in the journal until the run returns to a waiting state. Only a different key on the active `replace-by-key` scope can supersede the turn. `reject-duplicate` accepts distinct keys in order. Repeating the same event identity with the same payload is idempotent.

### 2.3 Trainable, replaceable coordinators and automatic causal signals everywhere

Because Seatd represents coordination as typed events, state, and bounded choices rather than imperative glue code, **two properties emerge that static workflow engines cannot offer**:

1. **The coordinator itself is replaceable and trainable:**
   - Start with a 100% deterministic coordinator (`match` guards and pure `expr` predicates) with zero AI in the control loop.
   - Delegate uncertain routing decisions to a human or frontier model through a bounded policy menu (`choose` / `chooseMenu` / `movePort` answered via `seatd choose` or `programs.call("select", { id, selection, servedCheckpoint })`).
   - Because `@seatd/signals` records the exact causal link between every authenticated coordinator decision and its downstream verified outcome (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), you can **train a small local model on those coordinator trajectories and hot-swap it into the policy role** — or run **hybrid coordination** where deterministic rules handle known cases at zero cost and the learned policy handles ambiguity.
2. **Every Seatd program is potentially a training environment (bidirectional composition):**
   - An ordinary Seatd program doing real work (autonomous Git implementation + compiler + test + code review, scientific hypothesis testing, or incident triage) already records every proposed action, applied effect, repair trajectory, and delayed reviewer counter-report in causal order.
   - Mount that unchanged operational program inside `@seatd/gym` `exercise(...)` to swap live repositories/services for deterministic fixture worlds, **or** attach `@seatd/signals` (`observeProgram`) to live work so verified wins, repair pairs, and delayed `sign: -1` regression withdrawals flow automatically into `signals.sqlite`.

### 2.4 Choosing the right layer across modalities

Never leave a stage (such as continuous 50 Hz audio/latent warmup) in an untracked outer script just because one built-in Layer-2 struct (`NativeSpan` discrete token arrays) targets token sampling. Map each concern to its layer:

| What your workload needs | How to build it in Seatd |
| --- | --- |
| Run a single CLI, REPL, build, or persistent terminal | Layer 0: `seat`, `seatd declare` / `start`, or `seatd run --id NAME COMMAND ...` |
| Drive a resident GPU trainer, inference server, database, or RPC worker across many branches | Layer 1: `cap.service` (shared capacity/queue + `served` revision tickets) or `cap.program` with `io: "jsonl"` |
| Build a self-improving, multi-day system that grows new agents, checks, loops, and sub-programs on hard problems and shrinks on easy ones | Layer 2 + Layer 1: `@seatd/gym` `organism(name, config)` (`examples/programs/gym-organism.ts`) — compiles a fast deterministic gate (with declarative `retry`), fail-open `trainingReview`, open-topology `.ts` / `instantiate` child branches & `cap.subprogram` loops, `sealedPaths` kernel masking, and an `isSealed: true` promotion constitution (`examiner`) directly to a verified `ProgramPlan` (`seatd run organism.ts`) |
| Evaluate or train an agent/model in a resettable or concurrent isolated world without leaking answer keys | Layer 2: `@seatd/gym` (`environment`, `exercise`, `episode`, `lesson` with custom domain `schema` / `grading` and `mode: "partitioned"` isolated worlds, `trials`, `lessonAttachment`) with `isSealed: true` `examiner` monitor and `mode: "evaluate"` training-view blocking |
| Run a read-only, fail-open root-cause & hypothesis audit over tries, logs, data, and experiment history | Layer 2: `@seatd/gym` `trainingReview(id, { cwd, readOnlyFrom, sealedPaths, verdictOptions, extraInstructions })` (`seatd review`) |
| Attribute delayed, multi-agent, curriculum-transfer, or retractable credit to model checkpoints | Layer 2: `@seatd/signals` (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`) over authorized `tap` deltas |
| Export training records for a non-token modality (continuous audio/video frames, latent activation shards, SDFT teacher-student vector pairs) | Use `"outcome"` exports + typed receipt artifact digests (`shardPath`, `sha256`, `frameCount`, `loss`) today, **or** add a typed export variant alongside `NativeSpan` in `@seatd/signals` |
| Drive a custom protocol peer with mid-turn cancellation | Layer 0 + Layer 1: Custom executable `@seatd/pipe-adapter` advertising `seatd/agent-turn@1` (`prompt`, `cancelTurn`, `turn.started`, `turn.completed`, `application`) |

### 2.5 Common anti-patterns vs native Seatd idioms

Audit every Seatd program against this table before writing glue code. Each row replaces a real workaround observed in downstream projects with the built-in Layer-1/Layer-2 primitive:

| Avoid writing this | Write this instead | Reference example |
| --- | --- | --- |
| Hand-stripping `__source_*` keys, slicing `{` off JSON strings, or building `ExtensionPort` / `Extension` escrow arithmetic by hand | `childPort(id, childSourceOrPlan, options?)`, `extensionBudget([{ port, count, maxBatchSlots }])`, and `instantiate(childSource, { ...overrides })` | [`self-healing-supervisor.ts`](../examples/programs/self-healing-supervisor.ts) |
| Adding a dummy `cap.stream("clock", { source: "timer", ... })` just so a pure orchestrator/supervisor has a capability | Omit `caps` completely (`caps: []`) and declare `extension: extensionBudget([...])`: pure orchestrators run directly on the managed host | [`self-healing-supervisor.ts`](../examples/programs/self-healing-supervisor.ts) |
| Wrapping a `mode: "service"` supervisor in an outer `run.sh` or systemd restart loop because of finite `maxChildren` / `maxProposals` or 24.85-day timer limits | Use `mode: "service"` with `limit: K` and `extensionBudget([{ port, count: K }])`: settled child/subprogram escrow rolls cleanly at every service epoch (open children stay charged, full audit history stays persisted), and long timers chain safely past 24.85 days | [`self-healing-supervisor.ts`](../examples/programs/self-healing-supervisor.ts) |
| Wrapping a single attached child in a 1-slot `Batch` manifest | Attach the child directly with `attach(Port, { proposal: instantiate(...) })`; reserve `batchFrom(targets, { capacity })` for genuine multi-slot fan-out | [`capacity-job-coordinator.ts`](../examples/programs/capacity-job-coordinator.ts) |
| Using `awakeable` with an uncalled port as a sleep timer | Use `delay(ms, nextIntent)` (or `delay("5m", nextIntent)`) for journaled, replayable waits | [`self-healing-supervisor.ts`](../examples/programs/self-healing-supervisor.ts) |
| Letting a `cap.service` provider crash kill every calling run during an idempotent RPC (or wrapping calls in bash retry loops) | Declare `onProviderLost: "OutcomeName"` + `retry: { maxAttempts, backoffMs, retryOutcomes: ["OutcomeName"] }` on idempotent `cap.service` actions (non-idempotent actions stay fail-closed by default) | [`capacity-job-coordinator.ts`](../examples/programs/capacity-job-coordinator.ts) |
| Passing shared GPU or capacity leases across hours-long human approvals (`lease: "run"` or releasing logical grants only inside `onExit`) | Use `cap.service({ lease: "request" })` to free the RPC invocation slot immediately, **explicitly release logical grants** when the wave settles before entering approval, and keep an idempotent `onExit` `lateReads` hand-back (treating `""` as a harmless no-op because `lateReads` resolves at drain time, not as an acquisition predicate) as the crash safety net | [`capacity-job-coordinator.ts`](../examples/programs/capacity-job-coordinator.ts) |
| Letting keyed stream wakes (`JobEnded`/`JobResults`, `LoopSettled`) overwrite foreign job/loop IDs, mint duplicate `awakeable`s, or fire competing foreground updates | Gate keyed reducers and rules on active identity (`ev.workId === state.activeWorkId`, `ev.childRunId === state.activeLoopId`), keep one foreground transition owner, bind `awakeable` payloads to the exact `(workId, resultsDigest)` pair, and track that identity inside an `isSealed: true` `spec` monitor with a permanent cold `violated` state on mismatch | [`capacity-job-coordinator.ts`](../examples/programs/capacity-job-coordinator.ts), [`multi-stage-rsi-lab.ts`](../examples/programs/multi-stage-rsi-lab.ts) |
| Writing a standalone TypeScript state machine instead of a Seatd `spec({ isSealed: true })` | Compile invariants directly into `spec(..., { isSealed: true })` with monitor-private `state` (such as `pendingCheckpoint` or `workId` + `resultsDigest`) so the coordinator and `verifyLink` enforce exact identity bindings mechanically on every transition and across open-topology child branches | [`multi-stage-rsi-lab.ts`](../examples/programs/multi-stage-rsi-lab.ts) |

---

## 3. End-to-end architecture & extension recipes

### 3.1 Living, multi-day RSI organism: co-evolving topology and weights

This is the flagship Seatd pattern for recursive self-improvement (RSI) and autonomous research. `@seatd/gym` provides a first-class **`organism(name, config)`** dialect (`examples/programs/gym-organism.ts`, compiled and run directly via `seatd run organism.ts` with built-in `@seatd/gym` authoring support and zero 180-second client timeout!) that lowers an entire living organism down to a verified Layer-1 `ProgramPlan`:

```ts
import { cap } from "@seatd/program";
import { organism } from "@seatd/gym";

export default organism("hearing-rsi", {
  cwd: "/workspace/hearing",
  sealedPaths: ["/datasets/spoken-qa-confirm"],
  fastGate: cap.program("fastGate", {
    cmd: ["bun", "fast-gate.ts"],
    cwd: "/workspace/hearing",
    io: "jsonl",
    actions: {
      check: {
        input: { era: "number", playbookJson: "string" },
        outcomes: {
          gateClean: { score: "number", isTargetMet: "boolean" },
          gateStalled: { gap: "string", triesPath: "string", logsPath: "string" },
          gateTransientErr: { reason: "string" },
        },
        retry: { maxAttempts: 3, backoffMs: 2_000, multiplier: 2, retryOutcomes: ["gateTransientErr"] },
      },
    },
  }),
  review: {
    cwd: "/workspace/hearing",
    readOnlyFrom: ["/workspace/hearing/evidence"],
    verdictOptions: ["capability-gap", "broken-env", "noise"],
  },
  architect: cap.program("architect", {
    cmd: ["bun", "architect.ts"],
    cwd: "/workspace/hearing",
    io: "jsonl",
    actions: {
      synthesize: {
        input: { era: "number", gap: "string", reviewVerdict: "string", playbookJson: "string" },
        outcomes: {
          topologyProposed: {
            childProposal: "string", // accepts tsProposal("/path/branch.ts", { initial }), instantiate(...), or LessonPlan JSON!
            childBatch: "string",
            loopProposal: "string",
            loopId: "string",
            candidateLabel: "string",
          },
        },
      },
    },
  }),
  examiner: cap.program("examiner", {
    cmd: ["bun", "sealed-examiner.ts"],
    cwd: "/workspace/hearing",
    io: "jsonl",
    actions: {
      certify: {
        input: { era: "number", child: "string" },
        outcomes: { certified: { isPromoted: "boolean" } },
      },
    },
  }),
  childEnvelope: { caps: [/* allowed world / trainer / verifier caps */] },
  budget: { maxEras: 16, timeoutMs: 7 * 86_400_000, maxDepth: 2 },
});
```

Look closely at what stays **fixed** versus what **breathes and evolves** (whether authored via `organism(...)` or assembled directly in `@seatd/program` below):

- **Fixed outer constitution (untouchable by any agent):** The deterministic core pins the fast mechanistic gate (`gate.evaluate`), the sealed held-out benchmark (`examiner.certify` guarded by `spec(..., { isSealed: true })`), the action/time/descendant budgets (`extension`), and the kernel-masked `sealedPaths` (`confirm`).
- **Compresses on an easy iteration:** `gate.evaluate` runs cheap deterministic checks (plus any checks previously graduated into `playbookRef`). When `stalledCategory === ""` (all categories progressing), the core skips diagnosis and expansion completely — `0` LLM agents and `0` child trees are spawned — and goes straight to candidate update and sealed certification.
- **Expands organically on a hard iteration:** When `gate.evaluate` flags a stalled failure cluster (for example `"table-pagination"`), the core wakes:
  1. `trainingReview` (read-only over `readOnlyFrom` tries/logs/history, `confirm` masked by OS confinement, returning a categorical `verdict` from `verdictOptions: ["broken-env", "capability-gap", "noise"]` plus one falsifiable `proposedChange` and `predictedResult`);
  2. If `verdict === "capability-gap"`, `architect.synthesize` — an agent node that authors **a brand-new child Seatd program (`proposal` JSON) and targeted practice batch (`batch` JSON)**, potentially including a new deterministic pre-check and multi-step drill;
  3. `attach(PracticeBranch, { proposal, batch })` — Seatd compiles and verifies the agent-authored child program against `extension.ports[0].child`, executes the entire multi-slot practice wave on `BatchRunner` in **1 parent request**, and retires every worker seat and service ticket as soon as the branch settles!
- **Evolves topology over days:** An independent transfer check (`examiner.certify`, never the architect agent!) compares post-branch performance against the parent baseline. Winning checks and practice recipes are folded into `playbook.commit` (`playbookRef`) so future iterations inherit the new topology; non-transferring or refused proposals are dropped cleanly and logged to `historyPath` so future reviewers never repeat dead ends.

```ts
import { attach, cap, expr, on, port, program, reduce, spec, stop } from "@seatd/program";
import { trainingReview } from "@seatd/gym";

// 1. Fast mechanistic gate (runs active evolved checks + deterministic failure-cluster detector).
const Gate = cap.program("gate", {
  cmd: ["./bin/fast-gate"],
  io: "jsonl",
  actions: {
    evaluate: {
      input: { checkpoint: "string", playbookRef: "string", round: "number" },
      outcomes: {
        GateClean: { checkpoint: "string", passRate: "number", triesPath: "string" },
        GateStalled: {
          checkpoint: "string",
          stalledCategory: "string",
          triesPath: "string",
          logsPath: "string",
        },
      },
    },
  },
});

// 2. Read-only, OS-confined diagnosis judge (never runs on rentals, never sees confirm, fail-open).
const Reviewer = trainingReview("reviewer", {
  cwd: "/home/user/runs/current",
  readOnlyFrom: ["/home/user/runs/current/evidence"],
  sealedPaths: ["/home/user/datasets/confirm"],
  verdictOptions: ["broken-env", "capability-gap", "noise"],
  extraInstructions: "Classify the stalled category and propose one falsifiable drill or check.",
});

// 3. Architect agent: synthesizes a data-only child Seatd ProgramPlan/Source + BatchManifest for the gap.
const Architect = cap.program("architect", {
  cmd: ["./bin/synthesize-seatd-subprogram"],
  io: "jsonl",
  actions: {
    synthesize: {
      input: {
        checkpoint: "string",
        category: "string",
        proposedChange: "string",
        predictedResult: "string",
        playbookRef: "string",
      },
      outcomes: {
        BranchSynthesized: {
          proposal: "string",
          batch: "string",
          candidateCheckRef: "string",
        },
      },
    },
  },
});

// 4. Dynamic child-program extension port: runs the agent-authored Seatd program/batch in 1 parent request.
const PracticeBranch = port<{ proposal: string; batch: string }>("practiceBranch", {
  proposal: "string",
  batch: "string",
});
const BranchReturned = port<{
  child: string;
  batchStatus: string;
  expected: number;
  success: number;
  loss: number;
  graded: number;
}>("branch.returned", {
  child: "string",
  batchStatus: "string",
  expected: "number",
  success: "number",
  loss: "number",
  graded: "number",
});
const BranchRefused = port<{ reason: string }>("branch.refused", { reason: "string" });

// 5. Shared GPU trainer + evolutionary playbook ledger + sealed independent examiner.
const Trainer = cap.service("trainer", {
  cmd: ["./bin/trainer-service"],
  io: "jsonl",
  revision: "trainer-v1",
  capacity: 1,
  queue: 8,
  actions: {
    update: {
      input: { parentCheckpoint: "string", sourceRef: "string" },
      outcomes: {
        CheckpointReady: { candidateCheckpoint: "string", parentCheckpoint: "string" },
      },
    },
  },
});
const trainer = Trainer.client("learner", { use: ["update"], namespace: "rsi" });

const Playbook = cap.program("playbook", {
  cmd: ["./bin/playbook-store"],
  io: "jsonl",
  actions: {
    evolve: {
      input: {
        playbookRef: "string",
        candidateCheckRef: "string",
        promotedCheckpoint: "string",
        didTransfer: "boolean",
      },
      outcomes: {
        PlaybookUpdated: { playbookRef: "string", activeChecks: "number" },
      },
    },
  },
});

const Examiner = cap.program("examiner", {
  cmd: ["./bin/sealed-examiner"],
  io: "jsonl",
  actions: {
    certify: {
      input: { candidateCheckpoint: "string", parentCheckpoint: "string" },
      outcomes: {
        ExamPromoted: { checkpoint: "string", score: "number", delta: "number" },
        ExamDropped: { parentCheckpoint: "string", score: "number", delta: "number" },
        ExamGraduated: { checkpoint: "string", score: "number" },
      },
    },
  },
});

const Constitution = spec("immutable-promotion-gate", {
  isSealed: true,
  observes: ["CheckpointReady", "ExamPromoted", "ExamDropped", "ExamGraduated"],
  state: {},
  initial: "idle",
  successStates: ["certified"],
  states: {
    idle: { kind: "cold", on: { CheckpointReady: "judging" } },
    judging: {
      kind: "hot",
      on: { ExamPromoted: "idle", ExamDropped: "idle", ExamGraduated: "certified" },
    },
    certified: { kind: "cold" },
  },
});

const reviewFlow = Reviewer.rules({
  when: "GateStalled",
  reads: { triesPath: "lastTriesPath", logsPath: "lastLogsPath" },
  defaults: { historyPath: "/home/user/runs/current/evidence/predictions.jsonl" },
});

export default program({
  name: "living-rsi-organism",
  caps: [Gate, Reviewer.capability, Architect, Trainer, Playbook, Examiner],
  specs: [Constitution],
  limit: 128,
  timeoutMs: 86_400_000,
  effects: {
    practiceBranch: {
      input: PracticeBranch.schema,
      outcomes: {
        "branch.returned": BranchReturned.schema,
        "branch.refused": BranchRefused.schema,
      },
    },
  },
  initial: {
    checkpoint: "ckpt-0",
    candidateCheckpoint: "",
    playbookRef: "playbook-seed",
    candidateCheckRef: "",
    stalledCategory: "",
    lastTriesPath: "",
    lastLogsPath: "",
    round: 1,
    maxRounds: 24,
    ...reviewFlow.initial,
  },
  reducers: [
    reduce("GateClean", (_, ev) => ({ stalledCategory: "", lastTriesPath: ev.triesPath })),
    reduce("GateStalled", (_, ev) => ({
      stalledCategory: ev.stalledCategory,
      lastTriesPath: ev.triesPath,
      lastLogsPath: ev.logsPath,
    })),
    ...reviewFlow.reducers,
    reduce("BranchSynthesized", (_, ev) => ({ candidateCheckRef: ev.candidateCheckRef })),
    reduce("CheckpointReady", (_, ev) => ({ candidateCheckpoint: ev.candidateCheckpoint })),
    reduce("ExamPromoted", (state, ev) => ({
      checkpoint: ev.checkpoint,
      round: state.round + 1,
    })),
    reduce("ExamDropped", (state, ev) => ({
      checkpoint: ev.parentCheckpoint,
      round: state.round + 1,
    })),
    reduce("PlaybookUpdated", (_, ev) => ({
      playbookRef: ev.playbookRef,
      candidateCheckRef: "",
    })),
  ],
  rules: [
    // Start each iteration with cheap deterministic gates + currently evolved playbook checks.
    on({ when: "program.started", requests: [Gate.actions.evaluate] }, (start) =>
      Gate.actions.evaluate({ checkpoint: start.subject, playbookRef: "playbook-seed", round: 1 }),
    ),

    // FAST CONTRACTION PATH: gate passed -> train directly on clean tries (0 agents or child trees spawned).
    on({ when: "GateClean", reads: ["checkpoint"], requests: [trainer.actions.update] }, (ev, ctx) =>
      trainer.actions.update({ parentCheckpoint: ctx.state.checkpoint, sourceRef: ev.triesPath }),
    ),

    // ORGANIC EXPANSION PATH: gate stalled -> run confined read-only trainingReview, then branch on categorical verdict.
    ...reviewFlow.rules,
    on(
      {
        when: reviewFlow.settledPort,
        reads: ["checkpoint", "stalledCategory", "playbookRef", "lastTriesPath"],
        requests: [Architect.actions.synthesize, trainer.actions.update],
      },
      (rev, ctx) =>
        rev.verdict === "capability-gap" && !rev.isNoChange
          ? Architect.actions.synthesize({
              checkpoint: ctx.state.checkpoint,
              category: ctx.state.stalledCategory,
              proposedChange: rev.proposedChange,
              predictedResult: rev.predictedResult,
              playbookRef: ctx.state.playbookRef,
            })
          : trainer.actions.update({
              parentCheckpoint: ctx.state.checkpoint,
              sourceRef: ctx.state.lastTriesPath,
            }),
    ),

    // Attach & execute the agent-authored child Seatd program + multi-slot practice batch in 1 parent request.
    on({ when: "BranchSynthesized", attaches: [PracticeBranch] }, (plan) =>
      attach(PracticeBranch, { proposal: plan.proposal, batch: plan.batch }),
    ),

    // Branch settled (seats & service tickets already retired): update weights from the child receipt.
    on({ when: BranchReturned, reads: ["checkpoint"], requests: [trainer.actions.update] }, (done, ctx) =>
      trainer.actions.update({ parentCheckpoint: ctx.state.checkpoint, sourceRef: done.child }),
    ),

    // Invalid/over-budget child proposal never crashes the organism: drop candidate check and continue safely.
    on(
      { when: BranchRefused, reads: ["checkpoint", "lastTriesPath"], requests: [trainer.actions.update] },
      (_, ctx) =>
        trainer.actions.update({
          parentCheckpoint: ctx.state.checkpoint,
          sourceRef: ctx.state.lastTriesPath,
        }),
    ),

    // Independent sealed exam judges every candidate update (never the proposing architect).
    on({ when: "CheckpointReady", requests: [Examiner.actions.certify] }, (ready) =>
      Examiner.actions.certify({
        candidateCheckpoint: ready.candidateCheckpoint,
        parentCheckpoint: ready.parentCheckpoint,
      }),
    ),

    // Graduate checks/sub-programs that produced real transfer; prune ones that regressed or stalled.
    on(
      { when: "ExamPromoted", reads: ["playbookRef", "candidateCheckRef"], requests: [Playbook.actions.evolve] },
      (win, ctx) =>
        Playbook.actions.evolve({
          playbookRef: ctx.state.playbookRef,
          candidateCheckRef: ctx.state.candidateCheckRef,
          promotedCheckpoint: win.checkpoint,
          didTransfer: true,
        }),
    ),
    on(
      { when: "ExamDropped", reads: ["playbookRef", "candidateCheckRef"], requests: [Playbook.actions.evolve] },
      (loss, ctx) =>
        Playbook.actions.evolve({
          playbookRef: ctx.state.playbookRef,
          candidateCheckRef: ctx.state.candidateCheckRef,
          promotedCheckpoint: loss.parentCheckpoint,
          didTransfer: false,
        }),
    ),

    // Continue evolving across days until ExamGraduated or round ceiling.
    on(
      {
        when: "PlaybookUpdated",
        reads: ["checkpoint", "round", "maxRounds"],
        requests: [Gate.actions.evaluate],
        stops: ["exhausted"],
      },
      (pb, ctx) =>
        ctx.state.round <= ctx.state.maxRounds
          ? Gate.actions.evaluate({
              checkpoint: ctx.state.checkpoint,
              playbookRef: pb.playbookRef,
              round: ctx.state.round,
            })
          : stop("exhausted"),
    ),
    on({ when: "ExamGraduated", stops: ["graduated"] }, (grad) => stop("graduated", grad)),
  ],
});
```

See `apps/programs/e2e/curriculum.e2e.test.ts` (`_curriculum-program.ts` and `_curriculum-attachment.ts`), `apps/programs/e2e/multi-role-gym-k3.e2e.test.ts`, and `apps/programs/e2e/batch-attachment-review.e2e.test.ts` for shipped end-to-end tests proving runtime agent-authored proposals, `SEATD_BROKER_FD` confined synthesis, multi-slot batch attachments, fail-open `trainingReview`, and `transfer@1` causal curriculum credit.

---

### 3.2 Multi-stage continuous warmup + shared GPU services (`cap.service`) + replaceable policy menus

When an individual phase or child sub-program inside your organism coordinates a resident GPU engine (for example, 50 Hz continuous frame/latent warmup followed by sealed baseline evaluation and interactive waves), bind the engine as a shared `cap.service` (`revision`, `capacity`, `queue`) so parent and child programs borrow tickets fairly without duplicating GPU processes — and use `choose` / `chooseMenu` wherever you want a routing decision to be inspectable, policy-steerable, or later replaceable by a trained coordinator model (`servedCheckpoint`):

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

### 3.3 Extending `@seatd/signals` and views beyond discrete `NativeSpan` tokens

`@seatd/signals` supports three distinct patterns for turning program evidence into training updates:

1. **Modality-agnostic scalar credit & artifact pointers (`purpose: "outcome"` + receipt digests):**
   - `store.exports.publish(address, { ..., purpose: "outcome", allocation, operation, subject, version, decision, checkpoint })` requires **no token IDs and no `NativeSpan`**.
   - Your world or engine capability records content-addressed latent/audio/trajectory shard digests (`latentShardDigest`, `frameCount`, `teacherPromptDigest`) on its verified receipt fields, exposed via `tap` or `GymViewProjector` (`@seatd/gym/views`).
   - `store.exports.publish(..., { purpose: "outcome" })` + `store.consumption.plan` / `claim` / `confirm` gives you full checkpoint authentication (`servedCheckpoint`), `sign: -1` contradiction withdrawal, and crash-safe idempotent optimizer consumption for continuous SDFT, contrastive audio alignment, or diffusion/flow updates immediately.
2. **Discrete token SFT and on-policy RL (`purpose: "demonstration"` and `purpose: "on-policy"` with `NativeSpan`):**
   - Built-in `NativeSpan` (`prompt`, `generated`, `mask`, plus `behavior.sampled` token IDs and `behavior.logProbabilities` for `"on-policy"`) validates exact token-span alignment before an optimizer claim is granted.
3. **Adding first-class multimodal / continuous span schemas to Layer 2:**
   - When a continuous or multimodal trainer benefits from database-enforced span invariants (for example, checking `frameCount > 0`, `sampleRateHz`, `carrierDim`, `teacherDigest`, and `studentSlotDigest` inside `exports.publish` just as `NativeSpan` checks token arrays), **extend `@seatd/signals` directly**:
     - Add the typed span union (e.g., `ContinuousLatentSpan` alongside `NativeSpan`) in `packages/signals/src/signal-export.policy.ts`;
     - Validate its alignment invariants there and persist it in `packages/signals/src/signal-export.sqlite.ts`;
     - Bind its sample manifest in `packages/signals/src/signal-consumption.sqlite.ts`.
   - Because `@seatd/signals` is pure Layer-2 library code with its own `signals.sqlite`, extending export schemas requires **zero changes to `seatd-daemon`, `seatd-holder`, or `workflows.sqlite`**.

---

### 3.4 Writing custom executable pipe adapters (`@seatd/pipe-adapter` & `seatd/agent-turn@1`)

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

### 3.5 Portable fragments, static handle factories and caller-owned actions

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

### 3.6 Untrusted execution: OS confinement (`isolate` + `SEATD_BROKER_FD`) vs Core WebAssembly

Never rely on an ephemeral working directory for security; ephemeral seats still run as the host Unix user. Seatd provides two true confinement boundaries:

| Need | Mechanism | Key properties |
| --- | --- | --- |
| Run untrusted native binaries, Python tests, compilers, or student patches | **OS confinement (`isolate`)** on capability endpoints (`packages/host/src/`) | Linux `bwrap` (`tmpfs` root + disposable workspace) and macOS `sandbox-exec` (Seatbelt deny rules); fail-closed preflight; started through [`seatd-pipe --no-seat`](cli-reference.md#a-program-its-starter-runs-for-itself), which records it; automatic exclusion of `.claude`, `.splice`, `.ssh`, `.config`, `.gnupg`, `.aws`, `.seatd-pipes`, `Library/Keychains` plus `deniedPaths`; optional single-turn `SEATD_BROKER_FD` Unix socketpair severed on turn retirement; `attempt-leases` workspace `reset` / `quarantined` checks. |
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
- **Exports & optimizer consumption:** `packages/signals/src/{signal-export.sqlite.ts, signal-consumption.sqlite.ts}` separate **delivery** (`exports.publish` / `acknowledge` / `withdrawals`) from **scheduled optimizer execution** (`consumption.plan` / `claim` / `confirm`). A retry after an interrupted trainer call must return `"reconcile"`, never a second `"dispatch"`.

### 6.4 Extending `seatd-pipe` drivers, translators, or harness profiles

- **Declarative CLI knowledge (`default-profiles.json` / `<root>/harness-profiles.json`):** Busy patterns, dialog prompts, session-resume flags, transcript paths, and model-switch routes belong in JSON profile data (`docs/harness-profiles.md`), reloadable on `SIGHUP`, with zero code changes.
- **Built-in protocol drivers (`apps/pipe/src/`):**
  - `apps/pipe/src/drivers/agy/` runs AGY on a terminal the pipe holds. It keeps no session of its own: read [rules.md](../rules.md) before changing it, and run `bun run check:agy-use-cases` against the real `agy` after. `apps/pipe/src/acp/` is a folder name, not the protocol: it holds what the Codex bridge and the terminal share.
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
