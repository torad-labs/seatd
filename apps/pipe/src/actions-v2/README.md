# Managed pipe actions

The launcher opens this receiver with each [v2 stream](../../../../docs/pipe-stream-v2.md).
The existing wire 1 relay, Desktop startup and the `agy` session's scheduler stay in place. The daemon must authenticate its caller before forwarding a request. Neither a stream
subscription nor possession of a seat name is an action grant.

## Using the v2 launcher

`seatd-pipe --stream-v2 NEW_DIR -- PROGRAM ...` registers the direct child after spawn. The launcher
accepts protocol-framed requests on `actions.sock`. Read the token from `owner.token` and source from
`identity.json`. The sender is the requested seat name or `host` when no name was supplied. Keep the
directory private. An owner can send an ordinary `input` with payload `{"text":"hello"}` or an
`interrupt` control. Keep caller stdin open; you need not send a first line. Socket input waits for a
line boundary and adds a newline only if missing. An action over 256 KiB as JSON
returns `invalid` before admission, without reserving the action ID.
The raw driver reports `applied` for a successful pipe write. It cannot attest to a model turn,
settlement or safe handover.
The daemon's relay lines, control requests and native Desktop messages share the ledger.
A line already at the writer uses the in-process `atBoundary` entry. It cannot wait in the queue
behind a second caller of that writer, so while another action holds the lane it is answered `busy` without
reserving its ID. The launcher hands the line back with that reason, and the daemon offers it again. The launcher
never sends a native frame through the relay twice.
The standalone launcher creates no daemon supervision scope.

The daemon's [managed API](../../../../docs/managed-pipes.md) starts `--managed-v2` in its
own scope. Only the action socket drives a managed child. The first input need not wait for
launcher stdin. Use `identity.json`'s positive child number for registration and wait until
the healthy driver's generation matches it for readiness. See [driver selection and action
payloads](../../../../docs/pipe-adapters-v2.md).

To delegate delivery of an exact question or permission decision, send
`{token, grant: action}` to the owner socket. The action names the **delegate** as sender
and includes the expected child, generation, ID, prompt target and entire answer. The
owner receives `{granted: token}` privately. The delegate uses that token with this same
action or its own lookup for that ID; changing the target, arguments, ID or generation
is refused. The action records the delivering sender. The answer delivered to the program
is the owner's decision. No bearer token is copied into a fact or receipt.

## Wiring

Use a private, persistent directory per managed session under the launcher's trusted root. Give
`managedLaunch` its `launchJournal` and a supervisor that starts in a dedicated scope and can recover by
launch key. The supervisor owns containment, the workspace and output capture. It must report a failed
launch only when it knows nothing started. An ambiguous start leaves the reservation intact. Recovery
looks for that launch and never calls start again.

After registration, call `connectManagedActions` with the directory, the host folder lease, the driver,
a receipt publisher for the action stream, and a fault sink. Dispose the connection when the launcher
stops. Give the owner its token privately. Reconnecting the daemon uses the running receiver's
`daemon.pipeInput` and `daemon.pipeControl` methods. A replacement launcher gets new tokens. A driver
reports readiness independently of launcher stdin. Only call `replaced` with proven continuity from the
previous registration. It records the successor before retiring old queue entries, so recovery can finish
the transition. Report exit for the exact registration.

Each owner socket connection exchanges one protocol-framed JSON request and reply. Use
`{token, action}` to submit and `{token, lookup: {sender, id}}` to look up the latest receipt. The same
objects work on the bridge. The receiver binds each grant to its sender. Permission answers additionally
require the current generation, an open permission target and the displayed call fingerprint in the
payload. A payload digest is SHA-256 over its UTF-8 JSON encoding. Object order and string whitespace
are significant. The journal stores grant constraints and exact payloads, never bearer tokens.

An answer is stored whole only when it names, as its target and in its payload, a prompt the program is
known to have asked for nothing secret. For any other `[secret]` stands for each thing it answers, no
grant is stored with it and its fingerprint leaves the answer out, so that nothing stored can be tested
against a guess (`action-record.service.ts`). A retry still matches, also after the launcher restarts. One
with another answer matches too: it gets the first receipt and is not given to the program. If the launcher
stops after admitting such an answer and before giving it, the next one refuses it, and it takes a new ID.

## Transitions

| State and event | Durable result and effect |
| --- | --- |
| Held or withdrawn line | No admission until it can reach the physical writer. A previous receipt remains available even when capture has closed. |
| New sender and id | Commit admission or refusal before replying. The admission sequence is also the configuration ticket. |
| Same sender and id | Return the saved receipt. A different fingerprint returns `id_conflict` without changing the original. The fingerprint of an answer stored as `[secret]` leaves out what it answers. |
| Accepted ordinary action | Wait for readiness and for any earlier unresolved write the driver still holds the lane for (`holdsLane`). `send_now` can pass messages within its own configuration interval. |
| Accepted control | Pass ordinary work. Drain samples all three barriers. Cancellation fences the work and abandons its queued rows atomically. |
| Eligible action | Recheck the live target and grant. Commit `uncertain` before calling the driver. A crash on either side of the call requires evidence. |
| Native message and early echo | Wait for the write to complete as well. A failed write stays uncertain even after an echo. |
| Matching driver evidence | Record entry, application or refusal. A setting needs application or refusal. More specific failure evidence can refine the same ticket. |
| Cancellation during an unresolved write or after entry but before interaction settlement | Retire the generation and refuse its remaining queue. A late answer cannot reactivate it. |
| Candidate starts | Capture its descriptors, but do not transfer grants or readiness before the replacement is accepted. |
| Recovered ledger | Only the same source, owner and launch may resume. Refuse an older generation or a different child within one generation. |
| Generation advances | Revoke grants. Keep the owner's waiting settings that name no target and no child, for the new program once it is ready, and refuse every other waiting row with the reason. A new receiver keeps none. Keep earlier receipts available for lookup and reconciliation. |

The driver takes a complete frame synchronously and may await interaction evidence afterward. It must
continue accepting control while the ordinary outcome is pending. It supplies current entity evidence
and the interaction and descendant inventory. A drain reports transport, settlement and handover as
separate booleans. A false value requires fresh evidence and a new drain id before reuse. A positive
handover requires all three barriers. Keep the journal through the session's receipt retention period.
