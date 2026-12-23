# `agy` seat inbox cancellation records

UUID-scoped queue records for a seat inbox message tagged `seatdInbox`. The daemon reads them through the real
Claude-format transcript and pipe inbox; timestamps and the Desktop session ID are omitted.

- `steeredDuringTool`: enqueue, then `remove` / `absorbed_mid_turn` — written by the `agy` bridge once `agy` reads a
  mid-turn steered `seatdInbox` message.
- `cancelledInQueue`: enqueue, then confirmed withdrawal (`remove` / `cleared_on_cancel`), written by the `agy` bridge
  when a message held behind an open permission dialog or opening session is cancelled or withdrawn for Send now.

See `docs/agent-integration.md` ("Turn inbox") for how the inbox handles Cancel and Send now.
