# Program I/O

The program binding selects a driver. A managed launch still owns one scoped
seat, assignment, generation and journal. Action IDs are generated from the run
and operation; the driver never accepts a replacement ID from action arguments.

- **stdio** (default): each action runs the declared argv in the managed
  workspace. By default the child reads one JSON object of action arguments
  and a newline, followed by EOF. Exit zero selects the action's success
  outcome; any other exit selects failure unless the action maps the code
  explicitly. For example, declare outcomes `Found`, `Failed` and `Absent` and
  set `exitCodes: { "1": "Absent" }` to distinguish a search miss from an error. For a text filter, set the action's
  `stdio: { stdin: { field: "text" } }`. This sends just the UTF-8 bytes of
  `text`, without quoting, trimming or appending a newline. Pass the resulting
  `stdout` to the next action. No adapter script is involved.
  A JSON object on stdout contributes result fields. The driver's own fields
  take precedence: `stdout` (UTF-8, including newlines), `pid`, `exitCode`,
  `outputBytes`, and `outputDigest` (SHA-256 hex over the original bytes).
  Above 64 KiB, `stdout` contains a UTF-8 prefix and `truncated` is true.
  Otherwise `truncated` is false. Project that flag whenever completeness
  matters. The driver hashes and counts all bytes and never interprets a
  clipped prefix as a JSON result. Separate start and exit facts retain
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

## Map an action to a command

For a command declared as `cmd: ["grep", "-Fx", "--"]`, this action passes
the pattern as one argument, even if it contains spaces, and sends only
the document on stdin:

```ts
find: {
  input: { pattern: "string", document: "string", locale: "string" },
  stdio: {
    argv: ["pattern"],
    env: { LC_ALL: "locale" },
    stdin: { field: "document" },
  },
  outcomes: { Matched: { stdout: "string" }, Missing: { exitCode: "number" } },
}
```

Each argv entry names one declared string input to append after the fixed
command words. Each env key is a fixed variable name and its value names
a string input. The child receives literal values, never shell source.
Use the command's own end-of-options marker where needed. The executable,
variable names and mapping cannot be chosen by a request. Null bytes cannot
be passed in argv or env. The host rejects reserved names and denied
environment variables. The same mappings work in an isolated OS sandbox
without inheriting the host environment.

With `stdin: "none"` the child receives immediate EOF. With `stdin: "json"`
or no stdin mapping, the entire argument object is sent, including fields
also mapped to argv or env. Arguments and resulting evidence may be
recorded; do not pass credentials through action fields.

An accepted in-turn steer is recorded on that turn's completion and
application, with the most recent steering action ID and sender. Programs
can project `assisted`, `steerAction` and `steerActor` from the receipt.
The reply remains a real application, not evidence of unaided work. These
fields, model identity and checkpoint come from the driver, never from
the agent's structured answer. A refused steer does not mark the turn.
