---
name: seatd
description: "Author and run Seatd reactive programs (@seatd/program, @seatd/gym, @seatd/signals), orchestrate multi-stage services and evaluations, and manage terminal or pipe seats."
---

# seatd

Seatd is a **general, expandable reactive program platform and process supervisor** — a program for any program:

1. **Layer 0 — Process, terminal, stream & sandbox supervision:** Runs any executable as a durable PTY seat (held by `seatd-holder` across daemon restarts, with a live `rio-vt` screen model and systemd resource scope) or a structured pipe seat (`seatd-pipe` Pipe Stream v2 journal, protocol drivers, and `bwrap`/Seatbelt `isolate` OS confinement with single-turn `SEATD_BROKER_FD` grants).
2. **Layer 1 — Universal reactive program kernel (`@seatd/program`, `apps/programs`):** Lowers declarative TypeScript (`program`, `cluster`, `cap.program`, `cap.service`, `cap.stream`, `callerAction`, `programAction`, `reduce`, `on`, `spec`, `scope.keyed`, `awakeable`, `attach`, `fragments`) into pure `ProgramPlan` JSON data. Coordinates CLI tools, long-lived GPU/RPC services, interactive agents, human policy choices, batches, and child Seatd programs through a journal (`workflows.sqlite`) with verified receipts, read-only `tap` streams, and zero-dispatch offline replay.
3. **Layer 2 — Open, extensible domain libraries (`@seatd/gym`, `@seatd/signals`, `@seatd/pipe-adapter`):** Compiles multi-role `environment`, `exercise`, `episode`, `lesson` (`native`, `interactive`, `collect`, `evaluate`), and `trials` down to Layer-1 plans and batches, and projects `tap` deltas into a separate `SqliteSignalStore` (`signals.sqlite`) for causal model credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), exports (`store.exports`), and idempotent optimizer consumption (`store.consumption`).

**Platform rule:** Never relegate stages of a pipeline (such as continuous latent/frame warmup, teacher caching, checkpoint gating, or curriculum transitions) to an untracked outer script just because one built-in Layer-2 helper (like `NativeSpan` discrete token spans) targets a specific modality. Model the whole multi-stage lifecycle in Seatd (`cap.service`, `cluster`, `spec`, `lesson`, `attach`), use `"outcome"` exports + receipt digests for non-token artifacts immediately, or extend Layer-2 schemas directly. See `docs/development.md` and `docs/program-sdk.md` in the `seatd` repository.

Use `--json` on seat commands when a program reads the answer (`{ok, command, result}` or `{ok:false, command, error, reason}`); program commands (`seatd run|build|check|test|replay|inspect|show|batch|link|tap|events|choose`) already emit JSON.

## Author, verify and run reactive programs

- **Compile, check and rehearse offline (no daemon needed):**
  - `seatd build PROGRAM.ts -o PLAN.json [--map MAP.json] [--modules MODULES.json]`
  - `seatd check PROGRAM.ts|PLAN.json [--objective OBJECTIVE.json]`
  - `seatd test PROGRAM.ts|PLAN.json FIXTURES.json > HISTORY.json`
  - `seatd replay PLAN.json HISTORY.json`
- **Run, inspect and replay on a daemon (`--root DIR` isolates private/high-rate training stores from the desktop daemon):**
  - `seatd run PROGRAM.ts|PLAN.json [SUBJECT] --id ID [--objective OBJECTIVE.json]`
  - `seatd run --id ID [--command | --] COMMAND [ARG ...]` (wraps an executable directly as a checked PTY program)
  - `seatd batch PLAN.json WORK.json --id ID [--objective OBJECTIVE.json]` (bounded concurrency, service queues, `withdraw`, `abandon`, `reconcile`)
  - `seatd inspect ID` · `seatd show ID [--slot SLOT]` · `seatd replay ID` · `seatd cancel ID`
  - `seatd choose ID [SELECTION.json] [--role ROLE]` · `seatd decisions ID`
  - `seatd link attach|links|prepare|ready|barrier|activate|trigger|cancel ...` (verified child program delegation & epoch handover)
  - `seatd tap subscribe|read|ack|annotate|revoke ...` · `seatd events ID ...` (read-only field-scoped delta streams)
- **Programmatic client (`@seatd/client`):** Use `client.programs` on `SeatdClient`, or `connectPrograms(socketPath, { token, role })` from `@seatd/client/program-client` (discover custom roots via `resolveDaemonSocket` from `@seatd/client/daemon-address`). For model-credited choices in `@seatd/signals`, call `programs.call("select", { id, selection, servedCheckpoint })` on the authenticated role connection.

## See what is running (seats)

- `seatd list` (or `seatd list --by work`): live seats grouped by repository and work label.
- `seatd status <seat>`: `activity.state` (`working`, `idle`, `waiting`, `dead`) and `activity.evidence` (CPU work, terminal read, transcript). Silence alone never means idle.
- `seatd readScreen <seat>`: the parsed screen now. `seatd capture <seat> --lines 500`: plain-text scrollback.
- `seatd seatInfo <seat>`: process tree, foreground program and viewers.
- `seatd attach <seat> --read-only`: watch live (`Ctrl-A` then `d` detaches; omit `--read-only` to type).
- `seatd subscribe <seat> --json`: streaming events (`output`, `screen-hash-change`, `exit`) without polling.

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
