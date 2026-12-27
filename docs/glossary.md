# Seatd glossary

Seatd covers two cooperating layers — **process supervision** (keeping terminal and pipe seats alive and addressable) and **reactive program execution** (driving work from verified receipts, grading trials and attributing causal credit). Each noun below names one distinct boundary.

## Process supervision (`apps/daemon`, `apps/holder`, `apps/pipe`)

- **Seat** — The stable logical name and control address of a supervised process (`terminal` seat with a PTY and modeled `rio-vt` screen, or `pipe` seat driven over standard streams).
- **Episode** — One physical process lifetime (`seat_<id>`) launched under a seat; restarting or replacing a seat starts a new episode while keeping the seat name.
- **Holder** (`apps/holder`, `seatd-holder`) — The independent PTY owner process that holds terminal file descriptors and bounded byte replay so terminal seats survive a daemon restart or crash.
- **Pipe launch** (`apps/pipe`, `seatd-pipe`) — The wrapper process that supervises a non-PTY child over stdin/stdout/stderr, records a typed pipe stream journal and exposes an authenticated `actions.sock`.
- **Driver** (`apps/pipe/src/drivers`, `@seatd/pipe-adapter`) — The protocol reader/writer bound to one child process (`stdio`, `acp`, `agy`, `claude-stream`, `codex`, or a compiled custom adapter) that turns action requests into child input and child output into typed stream facts and receipts.
- **Translator** (`apps/pipe/src/translators`) — The consumer-facing wire adapter (such as `desktop` or `filter`) that maps between a caller's session stream and a driver's normalized stream facts across model switches and replacements.
- **Working folder** (`@seatd/client/working-folder`) — A seat's reported launch directory and Git checkout summary as shown in `seatd list` and `seatd status` (distinct from ACP permission folder grants).

## Reactive programs (`@seatd/program`, `apps/programs`)

- **Program** (`program(...)`) — A declarative TypeScript specification of initial scalar state, state reducers, reaction rules, capabilities and safety/liveness monitors, lowered at build time into pure data.
- **Program plan** (`ProgramPlan`) — The verified, data-only JSON artifact produced by `buildProgram` / `compileProgram` and checked by `verifyProgramPlan`; execution and offline replay evaluate only this plan, never user callbacks.
- **Program objective** (`ProgramObjective` / `CheckObjective`) — The caller-owned contract (allowed actions, capability bindings, resource limits, timeout and required proof event) against which a `ProgramPlan` is independently verified before admission.
- **Reaction rule** (`on(...)`, `ReactionRule`) — A pure handler triggered by one typed port or lifecycle event that inspects declared scalar state and returns one deterministic intent (`request`, `emit`, `choose`, `attach`, `awakeable` or `stop`).
- **Monitor** (`monitor(...)` / `spec(...)`, `ProgramMonitor`) — A finite-state safety and liveness automaton (`cold` vs `hot` states and `successStates`) evaluated alongside program transitions; sealed monitors enforce independent grading boundaries.
- **Run** — One admitted execution instance of a `ProgramPlan` against an immutable `subject`, persisted as an append-only journal of transitions, claimed operations and application receipts in `workflows.sqlite`.
- **Capability** (`cap.program`, `cap.agent`, `cap.service`, `cap.stream`) — A named, typed grant binding a program's abstract actions or observations to a concrete managed process, agent turn driver, shared service or event stream.
- **Cluster** (`cluster(...)`) — A supervised group of cooperating capabilities with a shared action/wall-clock budget and topological reverse-dependency drain order.
- **Keyed scope** (`scope.keyed(...)`) — Serializes turns for the same key, such as a repository and branch, while unrelated keys can proceed independently.
- **Attachment** — A dynamically attached child-program boundary (`link attach` / `prepare` / `ready` / `barrier` / `activate` / `trigger`) with explicit epoch handoff and resource-lock isolation.
- **Batch** (`BatchRunner`, `seatd batch`) — A bounded worklist of logical trial slots executed with concurrency caps, optional bounded replacements for unissued or quarantined attempts, and explicit `withdraw` / `abandon` / `reconcile` controls.
- **Tap** (`seatd tap`) — A host-granted, read-only delta projection (`subscribe`, `read`/`deltas`, `ack`, `annotate`, `revoke`) exposing approved fields from a run's journal to external observers without granting control authority.

## Gym & causal signals (`@seatd/gym`, `@seatd/signals`)

- **Environment** (`environment(...)`) — A reusable multi-role Gym setup pairing an exclusive resettable `world`, a `participant`, a sealed `examiner` and optional `builder` or shared `services`.
- **Exercise** (`exercise(...)`) — A single-task wrapper that mounts an existing participant fragment or program against a test `world` (substituting production capabilities) and a sealed `examiner`.
- **Lesson** (`lesson(...)`) — A compiled Gym `ProgramPlan` + `Batch` manifest operating in `"native"` (single-request), `"interactive"` (`reset` / `step` closed loop) or `"evaluate"` (training-view-blocked benchmark) mode.
- **Trials** (`trials(...)`) — Deterministic expansion of benchmark cases and seeds into repeatable batch slots, settled via `settleTrials` and `trialCounts`.
- **Signal & Allocation** (`SqliteSignalStore`, `observeProgram`) — Signed (`+1` award / `-1` contradiction withdrawal) label and causal-credit records derived from an authorized tap when an authenticated model decision (`select` with matching `servedCheckpoint`) produces an unassisted, clean-baseline verified outcome under `isolated@1`, `shared@1`, `weighted@1` or `transfer@1`.
- **Signal exports & Consumption ledger** (`store.exports`, `store.consumption`) — The two-stage training outbox: `exports.publish` validates active allocations and aligned native token/logprob spans (`NativeSpan`), while `consumption.plan` / `claim` / `confirm` schedules and idempotently tracks exact optimizer uses by durable operation ID.
