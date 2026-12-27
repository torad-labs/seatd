# Seatd glossary

Seatd covers three cooperating layers — **Layer 0 process, terminal, stream and sandbox supervision**, **Layer 1 universal reactive program coordination** (driving work from verified receipts with zero hardcoded domain nouns), and **Layer 2 open domain libraries** (grading trials, attributing causal credit and scheduling training consumption). Each noun below names one distinct boundary. For extension patterns and codebase maps, see [Developing on and extending Seatd](development.md).

## Layer 0 — Process, stream & sandbox supervision (`apps/daemon`, `apps/holder`, `apps/pipe`, `@seatd/host`)

- **Seat** — The stable logical name and control address of a supervised process (`terminal` seat with a PTY and modeled `rio-vt` screen, or `pipe` seat driven over standard streams).
- **Episode** — One physical process lifetime (`seat_<id>`) launched under a seat; restarting or replacing a seat starts a new episode while keeping the seat name.
- **Holder** (`apps/holder`, `seatd-holder`) — The independent PTY owner process that holds terminal file descriptors and bounded byte replay so terminal seats survive a daemon restart or crash.
- **Pipe launch** (`apps/pipe`, `seatd-pipe`) — The wrapper process that supervises a non-PTY child over stdin/stdout/stderr, records a typed Pipe Stream v2 journal and exposes an authenticated `actions.sock`.
- **Driver** (`apps/pipe/src/drivers`, `@seatd/pipe-adapter`) — The protocol reader/writer bound to one child process (`stdio`, `acp`, `agy`, `claude-stream`, `codex`, or a compiled custom executable adapter) that turns action requests into child input and child output into typed stream facts and receipts. Any adapter whose verified catalog advertises `seatd/agent-turn@1` (`prompt` and `cancelTurn`) supports targeted per-turn displacement cancellation and verified replay.
- **Translator** (`apps/pipe/src/translators`) — The consumer-facing wire adapter (such as `desktop` or `filter`) that maps between a caller's session stream and a driver's normalized stream facts across model switches and replacements.
- **OS confinement (`isolate`) & `SEATD_BROKER_FD`** (`@seatd/host`, `apps/programs`) — Fail-closed Linux `bwrap` and macOS Seatbelt (`sandbox-exec`) sandboxing that excludes host credentials/paths and optionally attaches a single-turn `AF_UNIX` broker descriptor severed on retirement.
- **Working folder** (`@seatd/client/working-folder`) — A seat's reported launch directory and Git checkout summary as shown in `seatd list` and `seatd status` (distinct from ACP permission folder grants).

## Layer 1 — Universal reactive program kernel (`@seatd/program`, `apps/programs`, `@seatd/client`)

- **Program** (`program(...)`) — A declarative TypeScript specification of initial state, state reducers, reaction rules, capabilities and safety/liveness monitors, lowered at build time into pure data.
- **Program plan** (`ProgramPlan`) — The verified, data-only JSON artifact produced by `buildProgram` / `compileProgram` and checked by `verifyReactions`; execution and offline replay evaluate only this plan, never user callbacks.
- **Program objective** (`ProgramObjective` / `CheckObjective`) — The caller-owned contract (allowed actions, capability bindings, resource limits, timeout and required proof event) against which a `ProgramPlan` is independently verified before admission.
- **Reaction rule** (`on(...)`, `ReactionRule`) — A pure handler triggered by one typed port or lifecycle event that inspects declared state and returns one deterministic intent (`request`, `emit`, `choose`, `attach`, `awakeable` or `stop`).
- **Monitor** (`monitor(...)` / `spec(...)`, `ProgramMonitor`) — A finite-state safety and liveness automaton (`cold` vs `hot` states and `successStates`) evaluated alongside program transitions; `isSealed: true` monitors enforce independent grading boundaries.
- **Run** — One admitted execution instance of a `ProgramPlan` against an immutable `subject`, persisted as an append-only journal of transitions, claimed operations and application receipts in `workflows.sqlite`.
- **Capability** (`cap.program`, `cap.endpoint`, `cap.service`, `cap.stream`) — A named, typed grant binding a program's abstract actions or observations to a concrete managed process, conversational turn driver, shared ticketed service pool or event stream.
- **Caller action & Program action** (`callerAction`, `programAction`) — Typed actions whose execution is handled either directly by the submitting caller (`callerAction`) or assigned by the independent launch objective (`programAction`, supporting `.from(reads)` state projections).
- **Cluster** (`cluster(...)`) — A supervised group of owned seats and borrowed service clients with a rule-owned action/wall-clock budget and topological reverse-dependency drain order.
- **Keyed scope** (`scope.keyed(...)`) — Partitions concurrent deliveries by `keyField` under `replace-by-key` (fencing and interrupting superseded work) or `reject-duplicate`.
- **Attachment** — A dynamically attached child-program boundary (`link attach` / `prepare` / `ready` / `barrier` / `activate` / `trigger`) with explicit epoch handoff and resource-lock isolation.
- **Batch** (`BatchRunner`, `seatd batch`) — A bounded worklist of logical slots executed with concurrency caps, shared service queues, optional bounded replacements for unissued or quarantined attempts, and explicit `withdraw` / `abandon` / `reconcile` controls.
- **Tap** (`seatd tap`) — A host-granted, read-only delta projection (`subscribe`, `read`/`deltas`, `ack`, `annotate`, `revoke`) exposing approved scalar fields and causal edges from a run's journal to external observers without granting control authority.

## Layer 2 — Open domain libraries (`@seatd/gym`, `@seatd/signals`)

- **Environment** (`environment(...)`) — A reusable multi-role Gym setup pairing an exclusive resettable `world`, a `participant`, a sealed `examiner` and optional `builder` or shared `services`.
- **Exercise & Episode** (`exercise(...)`, `episode(...)`) — Compilers that mount a participant program, fragment or rule bank against a fixture `world` and sealed `examiner`, enforcing `epoch` / `observationVersion` / `goalAlreadyMet` fences and reserving request budgets (`limits.requests` up to `256`) across retries and independent grading.
- **Lesson** (`lesson(...)`) — A compiled Gym `ProgramPlan` + `BatchManifest` operating in `"native"` (single-request), `"interactive"` (`reset` / `step` closed loop), `"collect"`, or `"evaluate"` (training-view-blocked benchmark) mode.
- **Trials** (`trials(...)`) — Deterministic expansion of benchmark cases and seeds into repeatable batch slots, settled via `settleTrials` and `trialCounts`.
- **Signal & Allocation** (`SqliteSignalStore`, `observeProgram`) — Signed (`+1` award / `-1` contradiction withdrawal) label and causal-credit records in a separate `signals.sqlite`, derived from an authorized tap when an authenticated model decision (`select` with matching `servedCheckpoint`) produces an unassisted, clean-baseline verified outcome under `isolated@1`, `shared@1`, `weighted@1` or `transfer@1`.
- **Signal exports & Consumption ledger** (`store.exports`, `store.consumption`) — The two-stage training outbox: `exports.publish` validates active allocations for modality-agnostic `"outcome"` deliveries (pairing with receipt artifact/latent digests for continuous or multimodal training), `"demonstration"` / `"on-policy"` discrete token spans (`NativeSpan`), or extended Layer-2 export schemas, while `consumption.plan` / `claim` / `confirm` schedules and idempotently tracks exact optimizer uses by durable operation ID.
