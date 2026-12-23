# Research loop: one seatd workflow per run

[research.ts](research.ts) is trusted project code. It needs a seatd build with
`workflow`, its coordinator, the managed pipe launcher and a Codex app-server.
Use the research MCP from a trusted host session. The worker is **not** the
calling Desktop session. Each turn goes to a managed seat in the named
checkout; the coordinator owns admission, dispatch, evidence, timeouts and
cleanup. No watcher process, inbox sender or scheduler is installed here.

## Observe before cutover

1. While the legacy owner is running, use `loop` with `{"action":"observe"}`
   (optionally set `generation`). This is a point-in-time read of **this
   checkout's** legacy SQLite journal. [observe.ts](observe.ts) runs the same
   [pure policy](research-policy.ts) as the plan over the recorded inputs.
   It compares decisions, wake reasons, message identity, whole-line receipt
   and wait IDs, acknowledged rows and stall memory. It treats framing and
   refusal as legacy pauses. No effect is dispatched or acknowledged; no
   daemon is needed. Repeat on fresh evidence. No data, differences or
   unconfirmed wakes are not a match. Inspect the reported event sequences.
2. Let the old owner finish outstanding work and stop it through its own
   controls. Do not run two owners, or restart the old one behind the new one.
   The client refuses an active or paused legacy generation, outstanding
   outbox delivery, another running research workflow or unsettled seat cleanup.
   It never imports a legacy PID, session, message, wait or approval as authority.
   The old database is left intact. Carry any outstanding handoff explicitly;
   a managed run starts fresh.
3. Preview `loop` action `start` with a stable lowercase `run_id` and the
   canonical `protocol_path` (`models/<model>/experiments/NNN-<slug>/PROTOCOL.md`).
   Set `execute:true` to start. Reuse the same label on a lost reply, even
   after completion. The client scopes it to the checkout and trusted caller.
   `status` lists that caller's runs or shows one; `history` includes recent
   acceptances and evidence. Use the returned full id with `seatd workflow show`
   for the complete record. `stop` with `execute:true` cancels, not rewinds.

A turn returns `done`, `next_step`, `evidence` and one supervisor `channel`
(empty string when none). If work remains, return `done:false`. A final
`done:true` with a channel still waits for that exact supervisor. Only a
successful receipt with unchanged framing permits completion. Failure aborts
without dispatching a second turn. For a panel
or room, return its outer completion channel, not a phase. A snapshot watches
for the matching atomically published result and reads it again after
subscribing. It never takes a channel signal away from a caller. A missing
receipt times out into a seatd intervention, **not** a second launch.
Use the handoff rather than the former engine's manual wait/unwait and handoff
commands. Three unchanged wakes open a pause; `resume` with `execute:true`
continues only that decision. The graph also bounds returns and rechecks.
Inspect an exhausted or uncertain run before starting any successor.

## Authority and rollback

The canonical readiness checker remains authoritative. An explicit refusal
on disk or HEAD wins, even with delegation. At required framing, inspect the
open case and record the owner's verdict as usual. `loop` action
`sync_approval` with `execute:true` imports the checked record; there is no
caller-supplied approval switch. A positive verdict must already be committed
for that exact experiment and immutable protocol projection. The seatd
`framing` receipt protects the versioned binding; `confirm` requires it and
rechecks the verdict digest before continuing. A rejection aborts. No approval
edits a protocol, grants delegation or satisfies separate proof or review gates.

`loop_workflow` actions `check` and `test` build, verify and simulate this
checkout's source. `show` returns a run's pinned digest and migration history.
`replay` takes a run label and an embedded `case` (e.g. `approved`); changed
inputs with no matching receipt are unknown. Build and replay execute trusted
project code. Snapshot settings survive migration. Both directions refuse
changed reader modules, checkout, protocol or state directory before migrating.
Restore the pinned reader before continuing a run, or retire and reconcile it
before starting a new run with changed code.
`apply` and `rollback` require the run label and `execute:true`. They migrate
only at a seatd-validated quiescent boundary. Rollback uses the exact checked
plan bytes from the previous migration in the private per-checkout state
directory, not current source or a Git reset. Do not migrate concurrently via
a second client. If the old plan cannot be restored, leave the case open or
cancel, verify retirement and reconcile all effects before returning control
to the former owner. Never replay an uncertain action to see what happens.

## Rehearse on an owned worker

Use a temporary build of seatd with its four applets and screen library, and
a disposable archive of the **unmerged** legacy baseline. The baseline is
only for the Linux comparison; it is not a dependency of a new run.

```bash
git archive "$LEGACY_REF" scripts tests/fixtures/loop_cases tests/fixtures/loop_workflow.py | tar -x -C "$LEGACY_ARCHIVE"
```

```bash
bun tests/research_workflow_cutover.ts "$SEATD_BUILD_DIR" "$LEGACY_ARCHIVE"
```

The rehearsal creates private HOME, seatd root, state and synthetic checkout.
It drives the legacy step and outbox with a recording inbox, then exercises
the registered MCP handlers, real CLI, daemons and managed Codex bridge with
a local deterministic protocol peer, not a live model. It checks a rejected
attempt to supply approval, migration and rollback at the frozen gate,
receipt delivery, replay, idempotent start, two distinct turns and retirement.
Run again with `--failed-final` after the build directory instead of a legacy
archive to verify that a failed final receipt aborts the run.
Without the archive it runs just the new path. No live sessions or credentials
are needed. Run the Python suite with `make verify`, and the Bun cases with:

```bash
bun test tests/research_mcp.test.ts tests/research_workflow.test.ts
```
