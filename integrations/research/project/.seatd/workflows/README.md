# Research loop: one program per run

[research.ts](research.ts) is trusted project code. It needs a seatd build with
the program runtime, the managed pipe launcher and a Codex app-server.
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
   after completion: a start that was cut short is finished, never repeated.
   The client scopes it to the checkout and trusted caller.
   `status` lists that caller's runs or shows one; `history` includes recent
   acceptances and evidence. Use the returned full id with `seatd inspect`
   for the complete record. `stop` with `execute:true` cancels, not rewinds.

A turn returns `done`, `next_step`, `evidence` and one supervisor `channel`
(empty string when none). Put them in the `fields` of a receipt whose `outcome`
is `turn.done`, with the open `request` as shown and an `application` id of your
own, and send it with `seatd workflow answer ID RECEIPT`. If work
remains, return `done:false`, then call `loop` action `resume` with
`execute:true`: it takes the snapshot and opens the next turn, whose brief
carries the handoff and the supervisor's result. While that supervisor is still
at work, the reply names its receipt in `waiting_for`; resume again once the
receipt is there. A final
`done:true` with a channel still waits for that exact supervisor; `resume` ends
the run once its receipt is there. Only a successful receipt with unchanged
framing permits completion. Failure aborts without dispatching a second turn.
For a panel or room, return its outer completion channel, not a phase. A snapshot reads the
matching atomically published result. It never takes a channel signal away from
a caller. A missing receipt leaves the run waiting until its deadline; it never
causes a second launch.
Use the handoff rather than the former engine's manual wait/unwait and handoff
commands. Three unchanged wakes open a pause, which `resume` with `execute:true`
also continues. The program also bounds returns and rechecks.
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
checkout's source. `show` returns a run's pinned digest and its earlier `plans`.
`replay` takes a run label and an embedded `case` (e.g. `approved`); changed
inputs with no matching receipt are unknown. Build and replay execute trusted
project code.

seatd can't change the plan of a run that has started. `apply` and `rollback`
therefore cancel the run and start a replacement under the same label, with a
new full id (`….2`, `….3`) that the reply returns next to `replaced`. They
require the run label and `execute:true`; without it they only say what they
would do. The framing approval, stall count and last handoff carry over. An open
request, such as a turn in progress, is withdrawn: its answer is refused and the
replacement asks again. `apply` of a source that builds the same plan changes
nothing. Both refuse changed reader modules. Restore the pinned reader before
continuing a run, or retire and reconcile it before starting a new run with
changed code. If a replacement is cut short, `loop` action `start` with the same
label and protocol finishes it.
Rollback uses the exact checked plan bytes that the run had before its last
`apply`, from the private per-checkout state directory, not current source or a
Git reset. If the old plan cannot be restored, leave the case open or
cancel, verify retirement and reconcile all effects before returning control
to the former owner. Never replay an uncertain action to see what happens.

## Rehearse on an owned worker

Use a temporary build of seatd with its CLI, daemon, pipe launcher and screen library, and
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
the registered MCP handlers, the real CLI and the daemon, answering each turn
itself instead of a live model. It checks a rejected
attempt to supply approval, replacement by apply and rollback at the framing gate,
receipt delivery, replay, idempotent start, two distinct turns and retirement.
Run again with `--failed-final` after the build directory instead of a legacy
archive to verify that a failed final receipt aborts the run.
Without the archive it runs just the new path. No live sessions or credentials
are needed. Run the Python suite with `make verify`, and the Bun cases with:

```bash
bun test tests/research_mcp.test.ts tests/research_workflow.test.ts
```
