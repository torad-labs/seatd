# Managed pipe actions

This is the opt-in receiver for a supervised launcher. It leaves the wire 1 relay, Desktop startup and ACP
scheduler in place. The daemon must authenticate its caller before forwarding a request. Neither a stream
subscription nor possession of a seat name is an action grant.

## Using the v2 launcher

`seatd-pipe --stream-v2 NEW_DIR -- PROGRAM ...` registers the direct child after spawn. The launcher
accepts protocol-framed requests on `actions.sock`. Read the token from `owner.token` and source from
`identity.json`. The sender is the requested seat name or `host` when no name was supplied. Keep the
directory private. An owner can send an ordinary `input` with payload `{"text":"hello"}` or an
`interrupt` control. Keep caller stdin open; you need not send a first line. Socket input waits for a
line boundary and adds a newline only if missing. An action that cannot fit a 65,536-byte journal
line including its envelope returns `invalid` before admission, without reserving the action ID.
The raw driver reports `applied` for a successful pipe write. It cannot attest to a model turn,
settlement or safe handover.
The existing daemon's relay lines and control requests share this ledger when recording is enabled.
The standalone launcher creates no daemon supervision scope. Desktop still uses its existing bridges.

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

## Transitions

| State and event | Durable result and effect |
| --- | --- |
| New sender and id | Commit admission or refusal before replying. The admission sequence is also the configuration ticket. |
| Same sender and id | Return the saved receipt. A different fingerprint returns `id_conflict` without changing the original. |
| Accepted ordinary action | Wait for readiness and any earlier unresolved write. `send_now` can pass messages within its own configuration interval. |
| Accepted control | Pass ordinary work. Drain samples all three barriers. Cancellation fences the work and abandons its queued rows atomically. |
| Eligible action | Recheck the live target and grant. Commit `uncertain` before calling the driver. A crash on either side of the call requires evidence. |
| Matching driver evidence | Record entry, application or refusal. A setting needs application or refusal. More specific failure evidence can refine the same ticket. |
| Cancellation during an unresolved write | Retire the generation and refuse its remaining queue. A late answer cannot reactivate it. |
| Generation advances | Revoke grants and refuse waiting rows. Keep earlier receipts available for lookup and reconciliation. |

The driver takes a complete frame synchronously and may await interaction evidence afterward. It must
continue accepting control while the ordinary outcome is pending. It supplies current entity evidence
and the interaction and descendant inventory. A drain reports transport, settlement and handover as
separate booleans. A false value requires fresh evidence and a new drain id before reuse. A positive
handover requires all three barriers. Keep the journal through the session's receipt retention period.
