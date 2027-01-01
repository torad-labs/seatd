---
name: seatd
description: "Author and run Seatd reactive programs (@seatd/program, @seatd/gym, @seatd/signals), orchestrate multi-stage services and evaluations, and manage terminal or pipe seats."
---

# seatd

Seatd is a **general, fractal reactive program platform and process supervisor** — **a program for any program**, where **every node in a Seatd program can itself be a full-functioning Seatd program**:

1. **Layer 0 — Process, terminal, stream & sandbox supervision:** Runs any executable (including nested `seatd` runs) as a durable PTY seat (held by `seatd-holder` across daemon restarts, with a live `rio-vt` screen model and systemd resource scope) or a structured pipe seat (`seatd-pipe` Pipe Stream v2 journal, protocol drivers `stdio`/`jsonl`/`acp`/`agy`/`claude-stream`/`codex`/custom, and `bwrap`/Seatbelt `isolate` OS confinement with single-turn `SEATD_BROKER_FD` grants).
2. **Layer 1 — Universal reactive program kernel (`@seatd/program`, `apps/programs`):** Lowers declarative TypeScript (`program`, `cluster`, `cap.program`, `cap.subprogram`, `cap.service`, `cap.stream`, `callerAction`, `programAction`, `reduce`, `on`, `spec`, `scope.keyed`, `awakeable`, `attach`, `fragments`) into pure `ProgramPlan` JSON data. Coordinates CLI tools, long-lived GPU/RPC services, coding/analyst agents, human or model policy menus, concurrent batches, multi-day `cap.subprogram` loops (`run`, `spawnLoop`, `cancelLoop`), and **dynamically synthesized open-topology child Seatd programs** (`isOpenTopology: true`) through an append-only SQLite journal (`workflows.sqlite`) with verified receipts, read-only `tap` streams, and zero-dispatch offline replay.
3. **Layer 2 — Open, extensible domain libraries (`@seatd/gym`, `@seatd/signals`, `@seatd/pipe-adapter`):** Compiles multi-role `environment`, `exercise`, `episode`, flexible multi-field `lesson` (`native`, `interactive`, `collect`, `evaluate`, with `mode: "partitioned"` isolated concurrent worlds, custom domain `schema`, and post-episode sealed `grading`), `trials`, `lessonAttachment`, read-only `trainingReview`, and **living multi-day `organism(name, config)` campaigns** down to Layer-1 plans and batches (built in natively to `seatd build`, `seatd check`, `seatd test`, and `seatd run` with zero `--modules` flags), and projects `tap` deltas into a separate `SqliteSignalStore` (`signals.sqlite`) for causal model & curriculum credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), exports (`store.exports`), and idempotent optimizer consumption (`store.consumption`).

## How to design on Seatd: living organisms, fractal program nodes & co-evolving topology

Seatd is an **orchestrator language where ordinary software execution and machine learning share one reactive model** (`@seatd/program` is the language; `@seatd/gym` and `@seatd/signals` are composable dialects, like React is for JS). Do **not** wrap Seatd in an outer Python/shell loop, and do **not** flatten Seatd into a rigid linear conveyor belt (`step1 -> step2 -> step3 -> review`).

Design long-running systems and recursive self-improvement (RSI) flows as **living, multi-day organisms** whose **computational topology co-evolves alongside model weights** — so a program running for days can spawn new Seatd sub-programs, new deterministic gates, and new loops, prune what fails, and have an evolved shape by the end of the week without ever being able to weaken its own graduation rules:

1. **Programs all the way down (every node can be a full-functioning Seatd program):**
   - **First-class `@seatd/gym` `organism(name, config)` dialect:** Compiles an entire multi-day self-improving loop (`fastGate` with declarative `retry`, fail-open `trainingReview`, open-topology `architect` expansion, `cap.subprogram` background loops, `sealedPaths` kernel masking, `isSealed: true` promotion constitution, and `graduatedPlaybook` state) directly to a verified `ProgramPlan` (`examples/programs/gym-organism.ts`).
   - **Typed sub-programs (`instantiate`) & `.ts`-authored runtime proposals (`tsProposal`):** Pass runtime state into imported child `Source` / `ProgramPlan` / `LessonPlan` templates via `instantiate(childTemplate, { era: ctx.state.era, focus: event.gap })` (zero `__source_*` stripping or JSON string concatenation), and let architect agents author idiomatic `.ts` Seatd programs at runtime via `tsProposal(pathOrCode, { initial })` — compiled inside OS confinement (`bwrap`/Seatbelt) with `root` + `sealedPaths` kernel-masked and verified by `verifyLink` against the port's `isOpenTopology: true` envelope at every depth (`maxDepth >= 2` grandchildren included).
   - **Declarative capability `retry` & unbounded long-run `seatd run` / `seatd batch`:** Declare `retry: { maxAttempts, backoffMs, multiplier, retryOutcomes }` directly on `cap.program` / `cap.service` actions (never wrap commands in `bash -c '... || sleep 300'`). `seatd run` and `seatd batch` wait cleanly across multi-day runs with zero 180-second client cutoff (use `--timeout DURATION` only when an explicit client wait cap is desired).
   - **First-class asynchronous multi-day loops (`cap.subprogram`):** `cap.subprogram("loops")` (paired with a matching `extension.ports` grant `id: "loops"` and debited from the parent's shared `extension` budget at every depth) executes natively inside the host coordinator (`run`, `spawnLoop`, `cancelLoop`) without exposing daemon credentials to a seat — spawning parallel background programs or batches that persist owed `scope.keyed` wakes across daemon crashes, and automatically retiring every nested loop, worker seat, and idle `cap.service` provider on `cancelLoop` or parent settlement. See `examples/programs/gym-organism.ts` and `examples/programs/living-organism.ts`.
   - **Inline sub-programs (`cluster` & `fragment`):** Every unit in `clusters: [...]` is a full `Source` sub-program with its own state, rules, capabilities, drain order, and action budget borrowing shared `cap.service` GPU/world pools via tickets.
2. **Small deterministic core that expands when hard and shrinks when easy:**
   - **Easy round (compresses to near-zero cost):** Cheap deterministic checks (`io: "stdio"`/`"jsonl"`, Rust/TS verifiers, WASM transforms, `spec` guards) run first. When they pass, `match` skips expansion (`0` agents spawned, `0` child programs attached).
   - **Hard / stalled round (expands organically):** When deterministic checks detect a stall or novel failure cluster, the core wakes diagnostic/architect agents (`cap.program` with `io: "agent"`/`"jsonl"`, `trainingReview`, or keyed per-category branches) that propose new specialist analysts, new deterministic gates, new practice `LessonPlan` loops, or multi-node child Seatd programs. Each rule-driven `attach` mints `continuation:sha256([port, operation])`, so the same port can expand multiple times across stalled skills or rounds within `maxProposals` and `maxChildren`.
   - **Automatic contraction:** When any attached child program or batch settles, Seatd retires all its seats, pipes, sandboxes, and `cap.service` tickets, collapsing the branch down to **one verified receipt** in the parent journal.
3. **Trainable, replaceable coordinators & automatic causal signals everywhere:**
   - **Agency is pluggable:** Any routing decision can start as deterministic rules (`match`), delegate to a frontier-model or human policy menu (`choose` / `chooseMenu` + role-authenticated `select({ id, selection, servedCheckpoint })`), train a local model from the resulting causal trajectories, or run **hybrid coordination** (deterministic core for known regimes, learned policy on uncertainty).
   - **Bidirectional composition:** Any ordinary Seatd program (autonomous Git engineering, research, operations) mounts inside `@seatd/gym` `exercise` unmodified and emits automatic causal evidence via `tap` into `@seatd/signals` (including delayed `sign: -1` credit withdrawals when a later check or regression contradicts an earlier win).
4. **Immutable constitution & independent evolutionary selection (`transfer@1`):**
   - Spawned agents and child programs can **never redefine what improvement means**: `verifyLink` enforces the parent's pinned `extension.ports[i].child` `CheckObjective` (capability/action subsets, `realmPolicy`, budgets, required proofs, and `isSealed: true` `examiner` / kernel-masked held-out splits), and separate capabilities ensure **no agent ever judges its own work**. Invalid proposals return a typed `refused` outcome instead of crashing the parent.
   - `@seatd/signals` `transfer@1` (matched multi-seed before/after learner transfer credit) and `weighted@1` / `shared@1` measure whether an agent-authored sub-program, check, or practice loop actually improved independent exam capability — graduating winners into the organism's active playbook for future days and dropping the rest.

See `docs/development.md` and `docs/program-sdk.md` in the `seatd` repository for complete runnable recipes.

Use `--json` on seat commands when a program reads the answer (`{ok, command, result}` or `{ok:false, command, error, reason}`); program commands (`seatd run|build|check|test|replay|inspect|show|batch|link|tap|events|choose|awake|keyed|review`) already emit JSON.

## Author, verify and run reactive programs

- **Compile, check and rehearse offline (no daemon needed):**
  - `seatd build PROGRAM.ts -o PLAN.json [--map MAP.json] [--modules MODULES.json]`
  - `seatd check PROGRAM.ts|PLAN.json [--objective OBJECTIVE.json]`
  - `seatd test PROGRAM.ts|PLAN.json FIXTURES.json > HISTORY.json`
  - `seatd replay PLAN.json HISTORY.json`
- **Run, inspect and replay on a daemon (`--root DIR` isolates private/high-rate training stores from the desktop daemon):**
  - `seatd run PROGRAM.ts|PLAN.json [SUBJECT] --id ID [--objective OBJECTIVE.json] [--timeout DURATION]`
  - `seatd run --id ID [--command | --] COMMAND [ARG ...]` (wraps an executable directly as a checked PTY program)
  - `seatd batch PLAN.json WORK.json --id ID [--objective OBJECTIVE.json] [--timeout DURATION]` (bounded concurrency, shared service queues, `withdraw`, `abandon`, `reconcile`; `--objective` is optional when embedded in `PLAN.json`)
  - `seatd inspect ID` · `seatd show ID [--slot SLOT]` · `seatd replay ID` · `seatd cancel ID`
  - `seatd choose ID [SELECTION.json] [--slot SLOT] [--role ROLE] [--served-checkpoint CHECKPOINT]` · `seatd decisions ID [--slot SLOT]`
  - `seatd awake ID TOKEN PAYLOAD [--awakeable-id ID]` (wakes a waiting `ctx.awakeable` callback from an external trainer or job)
  - `seatd keyed ID SCOPE KEY EVENT PAYLOAD [--event-id ID]` (delivers idempotent external events into `scope.keyed`, e.g. finished runs or metrics)
  - `seatd signal-channel TOPIC` / `cap.stream(..., { source: "channels" })` (wakes channel subscribers, including remote `rig run --notify TOPIC` jobs)
  - `seatd review [--jsonl] --cwd DIR [--sealed PATH] [--read-only-from DIR] [--verdict-option VALUE] [--instructions TEXT] [--tries PATH] [--logs PATH] [--data PATH] [--mlflow URI] [--history PATH]` (confined read-only training-audit reviewer backing `@seatd/gym`'s fail-open `trainingReview(id, config)`)
  - `seatd link attach|links|prepare|ready|barrier|activate|trigger|cancel ...` (verified child program delegation & epoch handover)
  - `seatd tap subscribe|read|ack|annotate|revoke ... [--slot SLOT]` · `seatd events ID ...` (read-only field-scoped delta streams)
- **Programmatic client (`@seatd/client`):** Use `client.programs` on `SeatdClient`, or `connectPrograms(socketPath, { token, role })` from `@seatd/client/program-client` (discover custom roots via `resolveDaemonSocket` from `@seatd/client/daemon-address`). For model-credited choices in `@seatd/signals`, call `programs.call("select", { id, slotId, selection, servedCheckpoint })` on the authenticated role connection.

## Choose a program pattern (0.5.2)

- **Take structured input.** Declare `input` and pass `--input '{"label":"ab-123"}'` or `--input @params.json` to `run`. Read those fields on `program.started`. Both `seatd check source.json` and `seatd run --program source.json` accept self-contained `--build-source` JSON. Use `--objective FILE` for independent checks and keep the compiled plan for offline replay.
- **Wait once or listen continuously.** Use `delay(250, intent)` or `delay("2s", intent)` for one journaled wake. A replacing key can set a new deadline; reuse `--event-id` only for redelivery. Non-superseding keys wait in `queuedKeyed` during active work. For repeated input bind `cap.stream("clock", { source: "timer", intervalMs: 250, events: ["Tick"] })` or `cap.stream("orders", { source: "command", cmd: ["bun", "orders.ts"], events: ["Order"] })`. Write one JSON object per line with an `event` name. Declare a matching awakeable or keyed scope. Try `examples/programs/delayed-label.ts` and `examples/programs/stream-label.ts`.
- **Compose children cleanly (`childPort`, `extensionBudget`, `instantiate`, zero-cap supervisors).** Use `childPort(id, childSourceOrPlan, options?)` and `extensionBudget([{ port, count?, maxBatchSlots? }])` instead of hand-stripping `__source_*` keys, slicing JSON strings, or computing escrow totals by hand. Pure orchestrators and supervisors need no dummy `cap.stream` — `caps: []` with `extension.ports.length > 0` runs directly on the managed host. For long-lived supervisors, pair `mode: "service"` with `limit: K` and `extensionBudget([{ port, count: K }])` so settled child and `cap.subprogram` escrow rolls cleanly across service epochs while open children stay charged and full history stays audited (no outer `run.sh` respawn loop). See `examples/programs/self-healing-supervisor.ts`.
- **Share a worker safely.** Use `lease: "request"` on a shared `cap.service` so parked runs (`choose` / `awakeable` / `delay`) hold zero RPC capacity while waiting; explicitly return logical grants when work settles (before external approval) and keep an idempotent `onExit` `lateReads` hand-back (treating `""` as a no-op because `lateReads` resolves at drain time, not as an acquisition predicate) as the crash safety net. Choose `lease: "run"` only when a ticket must survive between requests. For idempotent `cap.service` actions, declare `onProviderLost: "OutcomeName"` (optionally paired with `retry: { retryOutcomes: ["OutcomeName"] }`) so a provider restart mid-call delivers a typed outcome instead of faulting the calling run; unmarked service actions stay fail-closed. For `io: "stdio"`, set `outcomeField` to the result discriminator, bound each action with `timeoutMs` and filter retries with `retry.when`. See `examples/programs/capacity-job-coordinator.ts`.
- **Gate keyed wakes and bind identities in sealed specs.** `scope.keyed({ policy: "reject-duplicate" })` deduplicates delivery keys, not domain job or loop identities: always check `ev.workId === state.activeWorkId` or `ev.childRunId === state.activeLoopId`, keep one foreground transition owner, avoid opening duplicate `awakeable`s on duplicate/late feed events, and track exact identities (`workId` + `resultsDigest`, `pendingCheckpoint`) in `spec(..., { isSealed: true })` with a cold `violated` state on mismatch. See `examples/programs/capacity-job-coordinator.ts` and `examples/programs/multi-stage-rsi-lab.ts`.
- **Delegate and evolve.** Bind a typed prompt with `cap.agent` (providers: `claude`, `codex`, `agy`, `acp`). To hide local evaluation data while allowing network calls, set `sandbox: { network: "inherit", deniedPaths: ["/data/held-out"] }`. A cluster can supply a common sandbox. Pass `sealedPaths` to `organism()` for automatic masking. For separate `choose` rules declare `policies`; use `--signals /absolute/path/signals.sqlite` on `run` or `batch` to project declared credit, including eligible parent decisions behind child results. See `examples/programs/multi-stage-rsi-lab.ts` and `examples/programs/gym-organism.ts`.
- **Fan out and return.** Build a runtime batch with `batchFrom(ev.targets, { capacity: 2 })` and pass it as the attachment's `batch` (never wrap a single child in a 1-slot batch). Return typed fields with `stop("success", { score: ev.score })`; declare them in the parent outcome. Clean settlement refunds unused reserved actions, not child or proposal counts within an epoch. A `mode: "service"` program replenishes both its action budget and settled child/subprogram escrow at each epoch boundary while retaining state and audit rows.
- **Clean up and diagnose.** Use `reads` on an `onExit` action for values known at registration and `lateReads: { leaseId: "activeLease" }` for state needed at cleanup time. Check `seatd inspect ID` for the terminal label, returned summary, and `isSubtreeRetired` (plus `unretired` whenever any descendant attachment, batch slot, spawned loop, or `cleanupFault` is still open). Read-only `inspect`, `show`, `replay`, `cursors`, and `link links` accept daemon-minted `child:<uuid>` and `batch:<uuid>` IDs directly. An explicit failure can exit a hot monitor; unresolved hot paths still fail `HOT_TRAP`.

## See what is running (seats)

- `seatd list` (or `seatd list --by work`): live seats grouped by repository and work label.
- `seatd status <seat>`: `activity.state` (`working`, `idle`, `waiting`, `dead`) and `activity.evidence` (CPU work, terminal read, transcript). Silence alone never means idle.
- `seatd readScreen <seat>`: the parsed screen now. `seatd capture <seat> --lines 500`: plain-text scrollback.
- `seatd seatInfo <seat>`: process tree, foreground program and viewers.
- `seatd attach <seat> --read-only`: watch live (`Ctrl-A` then `d` detaches; omit `--read-only` to type).
- `seatd subscribe <seat> --json`: stream events without polling. Add `--events exited,idle` to omit output notifications.

## Follow an existing worker or fleet assignment

- After messaging a managed seat, use `seatd resolve --desktop <local_id> --json` (or `--session <id>`) to identify the live seat and run, then start one background `seatd wait <seat> --until idle,waiting,dead --json`. Check the run and dispatch on return; activity is not completion. Never poll transcripts or resend because of silence.
- Inside an assigned seat, `seatd fleet current --json` reads your own fleet task (`id`, `attempt`, `state`, `pendingCount`, `failedCount`, `budgetExhausted`); compare `revision`, not `updatedAt`. In a launcher-managed session (`managedPipe`), leave `work|block|report|fail` reporting to the launcher.
- Managers inspect outcomes with `seatd fleet attention|watch` and `seatd fleet review ID ATTEMPT --repo PATH [--check PROGRAM]`. `seatd task-signals` is opt-in host observation only, not Fleet verification.

## Start, name and stop seats

- **Quick launch:** `seat --name <name> --detach <command> [args...]` (attaches without `--detach`; auto-names `<repo>-<branch>-<program>` without `--name`).
- **Durable declaration:**
  ```sh
  seatd declare <name> --if-absent --provider claude --work-dir "$PWD" --model opus --env "PATH=$PATH"
  seatd start <name> --env "PATH=$PATH"
  ```
  Pass `--env` on every later `start` too so caller exports do not overwrite stored variables. `seatd resume <seat>` resumes a conversation (refusing if another live process holds that session ID).
- **Programmatic literal launch (argv, never shell):** send `{"seat":"x","argv":["cmd","arg"],"workDir":"/path","remainOnExit":true}` on stdin to `seatd --json spawn`.
- **Resource caps:** `--group <name>` on declare/start, `seatd groupSet <name> --memory-max 12G --cpu-quota 400%`, `seatd groupStatus <name>`.
- **Naming:** `<project>-<worktree>-<session>` in lowercase letters, digits and dashes (e.g. `seatd-dev-lead`, `api-main-pr42-review-2`), with `--work <label>` for related seats. Put no hashes, hex codes or timestamps in seat names.
- **Retire finished seats:** `seatd stop <seat>` ends the process (keeping the declaration); `seatd undeclare <seat>` removes the declaration.

## Talk to a seat

Keep linked sessions on Desktop `SendMessage` and peers on their peer transport; never duplicate across routes.

- **Turn inbox:** `seatd inbox send <seat> --id <key> --wait -` (reads stdin), `seatd inbox pending <seat>`. Reconcile an `uncertain` receipt rather than resending.
- **Daemon outbox:** `seatd sendMessage <seat> --wait "text"` or check `seatd deliveryStatus <id>`; `seatd withdraw-message <id>` withdraws an unsent queued message. Messages wait while an input box holds text (`waitsFor`).
- **Inspect drafts before pressing Enter:** `seatd submit-draft <seat>` prints the draft and its ID without pressing anything; `seatd submit-draft <seat> --draft <id>` submits only that exact text (`DRAFT_CHANGED` if modified).
- **Raw terminal input:** `seatd type <seat> --paste --enter -`, `seatd sendKeys <seat> Down Enter`, `seatd sendKey <seat> y`, `seatd interrupt <seat>`, `seatd resize <seat> 200x60`.

## Diagnostics

- `seatd doctor` checks root, token, socket, holder and launcher capabilities.
- `journalctl --user -u seatd` reads daemon logs; restarting `seatd` ends no holder-backed PTY seat.
- Exit codes: `0` ok, `2` usage error, `3` unknown seat/id, `4` refused/unreachable, `5` wait timeout or unsettled delivery.
