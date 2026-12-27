# Program I/O

The program binding selects a driver. A managed launch still owns one scoped
seat, assignment, generation and journal. Action IDs are generated from the run
and operation; the driver never accepts a replacement ID from action arguments.

- **stdio** (default): each action runs the declared argv in the managed
  workspace. The child reads one JSON object of action arguments and a newline,
  followed by EOF. Exit zero selects the action's success outcome; any other
  exit selects failure. For example, an action with argument `text` can send
  `{"text":"hello"}` to `tr a-z A-Z`, then pass its `stdout` field to a second
  binding running `grep HELLO`. No shell expansion or adapter script is involved.
  A JSON object on stdout contributes result fields. The driver's own fields
  take precedence: `stdout` (UTF-8, including newlines), `pid`, `exitCode`,
  `outputBytes`, and `outputDigest` (SHA-256 hex over the original bytes).
  Above 64 KiB the driver drains and hashes the entire stream but omits its
  contents and returns `truncated: true`. Separate start and exit facts retain
  protocol evidence even when the action projects only a subset of fields.
- **jsonl**: one persistent process reads newline-delimited requests, for
  example `{"id":"…","name":"build","arguments":{"target":"docs"},"subject":"preview"}`.
  It echoes the ID on stdout with a declared outcome and optional fields:
  `{"id":"…","outcome":"Built","fields":{"pages":8}}`. Replies can arrive out
  of order. An unknown, retired or completed ID cannot complete another request.
  Write diagnostics to stderr. This protocol is separate from the generic
  named-field JSONL adapter used by standalone pipe profiles.
- **agent**: the built-in conversational adapter uses ACP and the
  `seatd/agent-turn@1` catalog. A prompt is not a completed turn. The correlated
  application fact carries the result.
- **pty**: the terminal runs in a holder seat. The returned seat name can be
  used with `seatd attach`. Read the screen to observe output and use
  `waitExit` for the exit outcome. Replay never repeats terminal writes.

A shared client owns its request, not the provider. A ticketed JSONL request
also carries `client: { namespace, snapshot }`; ticketed stdio supplies
`PROGRAM_CLIENT` and `PROGRAM_SNAPSHOT`. The provider reports the actual
revision as `served` on the reply or stdout object. A missing or different
revision is not proof that the requested snapshot was used.

Use an explicit executable adapter and pinned catalog only for a protocol
that needs its own translation. Raw process output and a successful write
are not independent proof of a domain result.
