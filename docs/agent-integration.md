# Agent integration

Choose the boundary by the result you need. Seatd spans three open layers: **Layer 0** process, terminal, pipe and sandbox supervision (covered below), **Layer 1** universal reactive programs ([Program SDK](program-sdk.md)), and **Layer 2** open domain libraries for environments, evaluation and causal training credit (`@seatd/gym`, `@seatd/signals`; see [Developing on and extending Seatd](development.md)). Use the interfaces below for direct process/terminal control, such as starting a shell or sending a prompt. To coordinate multi-stage work, shared services or evaluations from verified outcomes, use the [Program SDK](program-sdk.md). To integrate a tool that speaks a custom wire protocol, see [pipe adapters](pipe-drivers.md). A successful message delivery is not an application receipt.

seatd is built to be driven by programs: AI coding agents that start and supervise other agents, orchestrators that
run fleets of seats, and scripts that need a terminal they can read. This guide covers the three ways in, from the
simplest to the lowest level:

1. [The CLI with `--json`](#1-the-cli-with---json) — works from any language that can run a process.
2. [The TypeScript client `@seatd/client`](#2-the-typescript-client) — a typed connection for Bun programs.
3. [Wire protocol 1](#3-wire-protocol-1) — the socket protocol itself, for clients in other languages.

Then: [messaging a seat](#4-messaging-a-seat), [reading screens and detecting state](#5-reading-screens-and-detecting-state),
and [teaching an agent to drive seatd](#6-teaching-an-agent-to-drive-seatd).

For seat commands see [cli-reference.md](cli-reference.md). Program-specific knowledge (how a harness shows
it is busy, how it resumes a session) lives in [harness-profiles.md](harness-profiles.md). The daemon's design is in
[architecture.md](architecture.md).

## Contents

- [Concepts in one minute](#concepts-in-one-minute)
- [1. The CLI with --json](#1-the-cli-with---json)
- [2. The TypeScript client](#2-the-typescript-client)
- [3. Wire protocol 1](#3-wire-protocol-1)
- [4. Messaging a seat](#4-messaging-a-seat)
- [5. Reading screens and detecting state](#5-reading-screens-and-detecting-state)
- [6. Teaching an agent to drive seatd](#6-teaching-an-agent-to-drive-seatd)
- [Patterns](#patterns)

## Concepts in one minute

- A **seat** is one long-lived program in its own PTY (or, for a *pipe seat*, with its caller's stdio). seatd keeps a
  live model of every PTY seat's screen.
- A **declared** seat has a durable launch record, so it can be stopped, started and recovered after a reboot.
  Resuming a conversation requires profile support and either a known session ID or a configured ID-less continuation. A **spawned** seat is a
  one-off literal launch.
- The main Unix socket is `<root>/seatd.sock`. Who can reach it is decided by filesystem permissions: the root is mode
  0700 and token files are 0600.
- By default, a separate terminal holder owns the PTYs, so seats survive daemon restarts and upgrades. With
  `SEATD_TERMINAL_HOLDER=off`, the daemon owns them itself.
- Programs are launched as **argv**, never through a shell. A message inside argv is data.
- Inside every seat, seatd sets `SEATD_SEAT` (the seat's name) and `SEATD_SEAT_TOKEN` (its credential), and the CLI
  uses that token automatically. An agent running in a seat can therefore call `seatd` and act on any seat — like
  tmux, a seat may drive other seats. Pass `--root PATH` if the daemon's root cannot be discovered from inside the seat.

## 1. The CLI with --json

Put `--json` before the command. Ordinary commands print one envelope; help stays text and `subscribe` streams. `type`, `sendMessage` and `inbox send` reject a separate `--json` word after free-form text unless it follows the literal `--` separator (where it is message text). Example: `seatd --json status worker-1`. A success or error envelope looks like:

```json
{"ok":true,"command":"readScreen","result":{"frame":"$ npm test\n...","hash":"662da74e"}}
```

```json
{"ok":false,"command":"readScreen","error":"UNKNOWN_SEAT","reason":"..."}
```

Help remains text, and `subscribe` streams event lines and can finish with an error envelope. Parse the envelope,
branch on `ok`, then on `error`. Use the exit code as a second signal:

| Exit | Meaning | Typical reaction |
|---|---|---|
| 0 | Success | Use `result`. |
| 2 | Usage error; no command verb was sent | Fix the command line. |
| 3 | Unknown seat / message id / unresolved reference | Seat is gone or misnamed. |
| 4 | Refused, or daemon unreachable | Read `error` and `reason`. `DECLARATION_EXISTS` means "name taken". |
| 5 | `wait` timed out; delivery failed, was unverifiable, or did not settle | Check status later; don't blindly resend. |
| 6 | An inbox message may not have been read (`inbox send`, `inbox status` ended on `uncertain`) | seatd does not send it again by itself. Run the command the output names (`result.resend` under `--json`) to send it again under a new id. |

Notes for robust parsing:

- `result` keys are the daemon's wire names. Some unset fields are `null`; optional fields such as `activity` in a
  `status` result, or `activity.evidence`, can be omitted.
- A refusal can still carry a `result` (for example `doctor`'s per-check list).
- `recover` can report `"ok":true` with a non-empty `failed` list and exit 4.
- Interactive commands (`attach`, `start --attach`, `workspace attach`, `top`) refuse `--json`.

Start a fresh worker, send a message, and read its latest status:

```sh
set -e
seatd --json declare worker-1 --if-absent --provider claude --work-dir /path/to/project --env "PATH=$PATH"
seatd --json start worker-1 --env "PATH=$PATH"
seatd --json wait worker-1 --until idle,waiting --timeout 5m >/dev/null
seatd --json sendMessage worker-1 --wait "Run the test suite and summarize failures."
status=$(seatd --json wait worker-1 --until idle,waiting --timeout 30m)
printf '%s\n' "$status" | jq -r '.result.matched, .result.status.lastAssistant.text'
```

From Python:

```python
import json, subprocess

def seatd(*args, stdin=None):
    p = subprocess.run(["seatd", "--json", *args], input=stdin, capture_output=True, text=True)
    envelope = json.loads(p.stdout.splitlines()[0])
    return p.returncode, envelope

code, env = seatd("status", "worker-1")
if env["ok"]:
    print((env["result"].get("activity") or {}).get("state", "unknown"))
elif code == 3:
    print("no such seat")
```

### Launching from a program

For a literal launch, send a JSON request on stdin to `spawn`. Arguments are passed as argv, not interpreted as shell
text. `workDir` must be absolute or `.`, and the request must fit the 256 KiB protocol frame.

```sh
printf '%s\n' '{"seat":"review-1","argv":["claude","--model","opus","Review the diff in HEAD"],"workDir":"/path/to/project","remainOnExit":true}' \
  | seatd --json spawn
# {"ok":true,"command":"spawn","result":{"seat":"review-1","pid":61234}}
```

For a launch record you can use after a reboot, use `declare` + `start` (or `seat --detach --json PROGRAM`).
Automatic conversation recovery is opt-in; see [Deployment](deployment.md#restart-crash-and-reboot-behavior). Use
`declare --if-absent` when generating names: it refuses with `DECLARATION_EXISTS` instead of updating somebody else's
seat, and the client checks the daemon supports it first.

### Running remotely

`seatd --remote user@host --json COMMAND ...` runs the same command on another machine over SSH and forwards stdout
and SSH's exit status. An SSH failure can exit 255 without a JSON envelope. See
[cli-reference.md#remote](cli-reference.md#remote).

## 2. The TypeScript client

`@seatd/client` is the typed Bun client used by the CLI itself. It is a workspace package in this repository (ESM,
imported by subpath, not published to a registry); use it from a Bun program inside a checkout, or vendor both
`@seatd/client` and `@seatd/protocol`.

### Selected subpaths

| Import | Provides |
|---|---|
| `@seatd/client/seatd-client` | `createSeatdClient`, `callWaiting`, the `SeatdClient` interface and request types. |
| `@seatd/client/root-finder` | `placeRoot({ rootFlag, env })` (the CLI's root discovery), `findRoot(env)`. |
| `@seatd/client/client-failure` | `describeFailure(failure)` and the `ClientFailure` type. |
| `@seatd/client/inbox` | Turn inbox helpers: `inboxSocketPathIn`, `sendInboxTurn`, `listInboxPending`, `runInboxAction`. |
| `@seatd/client/seat-naming`, `@seatd/client/seat-name` | Automatic seat naming (`seatNameAt`, see below). |
| `@seatd/client/working-directory` | `resolveWorkDir({ path, cwd })`. |
| `@seatd/client/folder-place`, `@seatd/client/git-files`, `@seatd/client/git-files-policy` | Git/folder helpers used by naming and the roster. |

`seatNameAt({ cwd, session, taken? })` uses the repository or folder name, the branch basename when present, and the
session name. Empty and duplicate parts are omitted; the `seat` CLI supplies the program basename as the session and
adds a numeric suffix on a roster collision. This is not an atomic reservation.

### Connecting

`createSeatdClient({ socketPath, token, handshakeTimeoutMs?, replyTimeoutMs? })` returns
`Promise<Result<SeatdClient, ClientFailure>>`; RPC methods likewise return promises of a `Result`. It does **no**
environment lookup of its own — you supply the socket and token. Defaults: 10 s for connect + handshake, 300 s per
reply.

The public client opens a temporary connection for each direct `submit`, native launch, `pipeControl` or timed
`deliveryStatus` wait. This keeps `stop`, `kill`, `sendMessage` and `withdrawMessage` available while a
launcher is busy. An unguarded Stop or Kill also cancels a launch still connecting under the same seat
name. Each socket preserves request order. Independent requests can finish in a different order, so
await a launch before submitting work that depends on its success.

An expired wait closes only its own socket. Closing the client or losing the main connection cancels
all its open waits. A lost reply can still mean a write took effect. Inspect the seat or use the durable
receipt described below before deciding to send again.

A `Result` is `{ ok: true, value }` or `{ ok: false, error }`, where `error.kind` is `refused`, `transport`,
`protocol` or `closed`. A refusal carries `error.error` (such as `UNKNOWN_SEAT`) and `error.reason`; it may also be
raised by the client before a request is sent (for example a missing capability). A refusal of a seat the daemon
forgot after it ended also carries `error.ended` (`exitCode`, `signal`, `end`, `endedAt`, each when recorded). Unknown
daemon codes read as `unknown`. Calls do not throw for refusals.

### Example

This mirrors the CLI's token selection (seat token, its legacy alias, then `host.token`; conflicting values refused):

```ts
import { describeFailure } from "@seatd/client/client-failure";
import { placeRoot } from "@seatd/client/root-finder";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { describeVariableConflict, readVariable } from "@seatd/protocol/variable-names";

const root = await placeRoot({ rootFlag: undefined, env: Bun.env });
if (!root.ok) throw new Error(`no seatd root: ${root.error.kind}`);

const seatToken = readVariable(Bun.env, {
  current: "SEATD_SEAT_TOKEN",
  former: ["TORAD_SEAT_TOKEN"],
});
if (!seatToken.ok) throw new Error(describeVariableConflict(seatToken.error));
const token = seatToken.value?.value ??
  (await Bun.file(pathInRoot(root.value, ROOT_FILE.hostToken)).text()).trim();

const opened = await createSeatdClient({
  socketPath: pathInRoot(root.value, ROOT_FILE.socket),
  token,
});
if (!opened.ok) throw new Error(describeFailure(opened.error));
const client = opened.value;

try {
  const status = await client.status("worker-1");
  if (!status.ok) throw new Error(describeFailure(status.error));
  console.log("activity:", status.value.activity?.state ?? "unknown");

  const screen = await client.readScreen("worker-1");
  if (screen.ok && "frame" in screen.value) console.log(screen.value.frame);

  const sent = await client.sendMessage({ seat: "worker-1", text: "Please rebase on main." });
  if (sent.ok) console.log("queued", sent.value.messageId, sent.value.state);
} finally {
  client.close();
}
```

Never log the token.

On a pipe seat, `client.submit({ seat, text })` waits for the same launcher session while connected.
Closing the connection cancels an untaken turn. After handoff, a lost acknowledgement leaves the write
uncertain. Inspect the transcript before sending anything else.

To track a turn across a daemon restart, use `client.submit({ seat: "seat_12", text, queueKey })` with
the target's episode and a unique key per turn. The client sends one verbatim `sendMessage` from the outset.
On success, use `value.queued.messageId` with `deliveryStatus` or `withdrawMessage`. The synchronous fields
are `isSubmitted: false`, `attempts: 0` and `screenHash: "0"` because acceptance leaves delivery to the outbox.
If you lose this receipt, repeat the queued request with the same episode, key and text to recover it.
A direct submit never creates a queued copy after a lost reply.

### Method overview

| Area | Methods |
|---|---|
| Connection | `hello` (`protocolVersion`, `capabilities`, `writeEncodings`), `hasCapability(name)`, `isOpen`, `failure`, `close()` |
| Events | `subscribe(seat, { isExitDetailed? })`, `attach(request)`, then `for await (const e of client.events())`; `pauseReads()` / `resumeReads()` for back-pressure |
| Launch | `spawn`, `declare`, `undeclare`, `start`, `stop(seat)`, `kill(seat, episodeLabel?)`, `resume(seat, sessionId?)`, `restart(seat, sessionId?)`, `recover()`, `quiesce()`, `bypassOnFirstLaunch(session)` |
| Terminal | `write({ seat, bytes, encoding? })`, `submit({ seat, text, queueKey? })`, `submitDraft({ seat, draft? })`, `readScreen(seat, sinceHash?)`, `resize`, `signal(seat, sig)` |
| Inspection | `list()`, `alive(seat)`, `status(seat)`, `whoami()`, `seatUsage(seats?)`, `activityHistory(request?)`, `sessionInspect`, `sessionBind`, `sessionClear` |
| Messaging | `sendMessage(request)`, `deliveryStatus(messageId)`, `withdrawMessage(messageId)` (needs `message-withdrawal-v1`), `resolveSession(ref)`, `inboxStatus(seat, id)` |
| A run's end | `done({ result, workId? })` from a seat's own token, `result({ seat, episode? })` (both need `seat-done`) |
| A seat slot | `call("waitCapacity", { args: { timeoutMs }, read: CAPACITY_WAIT_VERB.readResult })` (needs `capacity-wait`) |
| Host memory | `call("waitMemory", { args: writeMemoryWait({ level, timeoutMs }), read: MEMORY_WAIT_VERB.readResult })` (needs `memory-wait`) |
| Groups & names | `groupSet(group, caps)`, `groupStatus(group)`, `seatRename(seat, to)` (a running pipe seat too, with `pipe-seat-rename`) |
| Workspaces | `workspaceList`, `workspaceGet`, `workspaceCreate`, `workspaceEdit`, `workspaceDelete` |
| Attach tokens | `mintAttachToken(seat)`, `identify(token)` |
| Anything else | `call(verb, { args, read })` — e.g. `capture`, `readStyledScreen`, `seatInfo`, `seatProcessCheck` |

`events()` has a single consumer and ends when the socket closes. Drain it while subscribed. If more than
8,192 events or an estimated 16 MiB would accumulate, the Bun client closes that connection rather than
skipping events. Check `client.failure` after the stream ends. After overload, reconnect and read current
state before continuing. For blocking verbs such as `waitFor`, use the free
function `callWaiting({ socketPath, token, handshakeTimeoutMs? }, { verb, args?, timeoutMs, read, signal?, replySlackMs? })`.
It uses a dedicated connection and adds `timeoutMs` to the wire arguments. For `waitFor`, pass `args: { channel }` and
`read: readWaitForResult` from `@seatd/protocol/verb-channels`.

Check `client.hasCapability(name)` before relying on an additive feature; newer features are advertised as
capabilities rather than implied by the protocol number.

## 3. Wire protocol 1

Use this when writing a client in another language. The protocol is small and stable.

### Finding the socket and token

The CLI resolves the root folder in this order:

1. An explicit root (`--root`).
2. `SEATD_ROOT` (or its legacy compatibility alias `TORAD_FLEET_ROOT`). Blank values are ignored; conflicting values
   or a relative root are refused.
3. Without either, an absolute `HOME` is required. The CLI reads `root` from `client.json` under an absolute
   `XDG_CONFIG_HOME`, or `$HOME/.config`: `.../seatd/client.json`. A missing file or key falls through; an
   unreadable or invalid config is refused.
4. `$HOME/.torad`, if `$HOME/.torad/host.token` is a regular file (older installs).
5. `$XDG_STATE_HOME/seatd` if `XDG_STATE_HOME` is absolute, else `$HOME/.local/state/seatd`.

Then connect to `<root>/seatd.sock`. The CLI authenticates with `SEATD_SEAT_TOKEN` (legacy alias `TORAD_SEAT_TOKEN`)
before `host.token`; attach tries `SEATD_ATTACH_TOKEN` (legacy alias `TORAD_ATTACH_TOKEN`) first. Conflicting values
in a consulted pair are refused.

| Token | Where | Scope |
|---|---|---|
| Host | `<root>/host.token` (0600) | Every verb on every seat, except `fleetCurrent`, which answers only a seat's own token. Regenerated at each daemon start. |
| Role | `<root>/<role>.token` for each configured role | Every core verb on every seat. Regenerated at each start. |
| Seat | `SEATD_SEAT_TOKEN` inside the seat | Names the seat as the caller; every core verb on every seat. Survives daemon restarts for holder-backed seats. |
| Attach | Minted with `attach_token_mint` | One authenticated connection to one seat. Present it within 60 s of minting by default; that deadline does not end an established connection. Allowed verbs: `attach`, `readScreen`, `write`, `resize`, `watch`, `watchResize`, `activityHistory`. Give it only to someone allowed to type into and resize that seat. |

Tokens are 64 hex characters. Reaching the socket is the access boundary; keep token files private and never print
them. Unix socket paths are limited to about 107 bytes on Linux and 103 on macOS, so keep roots short.

### Framing

Each message is a **4-byte unsigned big-endian length** followed by that many bytes of UTF-8 JSON. Not newline
delimited. A frame may span reads, and one read may hold several frames.

- Frame bodies must be 1–262,144 bytes. A BOM, `null` or invalid JSON receives `MALFORMED` after authentication. A
  zero or oversized length discards the unread bytes from that decoder read.
- A malformed token frame or invalid token receives `PRINCIPAL_DENIED` followed by a close. An expired authentication
  deadline closes without a reply.

### Handshake

The first frame is the token:

```json
{"token":"<64 hex chars>"}
```

The reply:

```json
{"ok":true,"result":{"authenticated":true,"protocolVersion":1,"capabilities":["attach-event-diverged","attach-stream","viewport-attach","write-enc","..."],"writeEnc":["latin1","base64"]}}
```

**Which build answers.** The hello names no build, so every existing client reads the same four fields it always
has. A daemon that lists `builds` answers the verb `builds` (no arguments) with its own build and its terminal
holder's:

```json
{"ok":true,"result":{"daemon":{"kind":"built","version":"0.2.0","commit":"a054e54571989009bc321090412d06fc4fc51b22","dirty":false,"bun":"1.4.5","id":"3f9c2a1b04de"},"holder":null}}
```

A build names its release version, the whole commit it was compiled from (`null` without git; programs show its first
seven characters), whether the tree had changes
beyond that commit, the Bun it runs on, and an id every program of that one build shares; a daemon run from source
answers `{"kind":"source","bun":"…"}`. `holder` is `null` for a holder older than build identities and absent while the
daemon has no holder. `seatd version` and `seatd doctor` ask it, since an install replaces files, not the programs
already running.

### Requests, replies and events

```json
{"verb":"readScreen","args":{"seat":"worker-1"}}
```

```json
{"ok":true,"result":{"frame":"...","hash":"662da74e"}}
{"ok":false,"error":"UNKNOWN_SEAT","reason":"..."}
```

There are no request ids: **replies come back in request order**. Events may be interleaved and carry
`"type":"event"`:

```json
{"type":"event","event":"output","seat":"worker-1"}
```

Ignore event names you don't know. Plain `subscribe` events carry no payload. With `exitDetail: true` (capability
`exit-detail`), an exit can include `end`, `pid` and `labels`, and a retained exit can follow the acknowledgement. An
attach output frame carries `data`, a JSON string containing decoded terminal output or a viewport paint (the
TypeScript client calls it `chunk`). An attach exit carries `exitCode` and `signal`.

`write` takes `{"seat","bytes"}` as UTF-8 text, or `"enc":"latin1"` / `"enc":"base64"` for raw bytes.
Success acknowledges admission, not that the application read the bytes. An unavailable or backlogged
holder can refuse input with `BACKEND_DENIED` before it is sent. If the connection fails during a write,
the same error code can carry a warning that delivery is uncertain. A lost reply also does not prove
refusal. Inspect the seat before deciding whether to send input again. Keys admitted behind an active
submit wait their turn; if delivery later fails the daemon logs it and does not replay the keys.

Error codes: `MALFORMED`, `PRINCIPAL_DENIED`, `UNKNOWN_SEAT`, `SPAWN_FAILED`, `BACKEND_DENIED`, `DECLARATION_EXISTS`.
Treat unknown codes as a generic refusal and always keep the `reason`.

### Limits

| Limit | Value |
|---|---|
| Frame body | 1–262,144 bytes (256 KiB) |
| JSON depth / nodes | 64 / 100,000 (requests; not the token frame) |
| Unauthenticated connections | 32 at once |
| Handshake and partial-frame deadline | 5 s each; further partial reads do not extend it |
| Idle authenticated connection | 300 s; suspended while streaming or answering a verb |
| Shared inbound buffer | 2 MiB, the last 256 KiB reserved for authenticated peers |
| Inbound frames per daemon read | 1,024; more bytes after that cap close the connection |
| Outbound buffer per connection | 4 MiB |
| Observer queue | 512 KiB / 256 frames. On overflow, raw attach reports `diverged`, viewport streams repaint, and plain subscribers drop `output` and `screen-hash-change` until the queue drains. The `exit` frame is not dropped by that queue. |
| Queued requests per connection | 256 |
| `waitFor` timeout | Whole milliseconds 0–300,000; omitted or `null` means 300,000, plus up to 1 s of reply grace |

### Verbs

| Family | Verbs |
|---|---|
| Launch & lifecycle | `spawn`, `respawn`, `declare`, `undeclare`, `start`, `stop`, `resume`, `restart`, `recover`, `kill`, `quiesce`, `bypassOnFirstLaunch` |
| Terminal & streams | `write`, `submit`, `submitDraft`, `readScreen`, `readStyledScreen`, `resize`, `signal`, `signalLeader` (requires `signal-leader`), `attach`, `subscribe`, `capture`, `watch`, `watchResize`, `logOutput` |
| Inspection | `list`, `alive`, `whoami`, `identify`, `attach_token_mint`, `status`, `seatInfo`, `seatProcessCheck`, `screenState`, `seatUsage`, `activityHistory`, `sessionInspect`, `sessionBind`, `sessionClear`, `seatRename`, `harnessProfilesCheck`, `builds` |
| Messaging | `sendMessage`, `deliveryStatus`, `withdrawMessage`, `waitFor`, `signalChannel`, `resolveSession`, `inboxStatus` |
| Workspaces & groups | `workspaceList`, `workspaceGet`, `workspaceCreate`, `workspaceEdit`, `workspaceDelete`, `groupSet`, `groupStatus` |
| Pipe seats | `pipeSpawn`, `pipeReport`, `pipeInput` |
| A run's end | [`done`](#a-seats-own-done), [`result`](cli-reference.md#result) (requires `seat-done`) |
| A seat slot | [`waitCapacity`](cli-reference.md#wait) (requires `capacity-wait`) |
| Host memory | [`waitMemory`](#waiting-for-host-memory) (requires `memory-wait`) |
| Fleet management | [`fleet`](cli-reference.md#fleet), `fleetMeter` (registered launchers only; requires `fleet-v1`) |
| A seat's own assignment | [`fleetCurrent`](cli-reference.md#fleet-current) (a seat's own token only; requires `fleet-current-v1`) |
| Isolated environments | [`attemptLeases`](cli-reference.md#attempt-leases) (local host only; requires `attempt-leases-v1`) |
| Local host extension | [`taskSignals`](cli-reference.md#task-signals) (requires `task-signals-v1`) |

For `taskSignals`, use `client.call("taskSignals", { args, read: readTaskSignalReply })` with
`readTaskSignalReply` from `@seatd/protocol/task-signals`. Only the authenticated host may issue it; any other
principal hears `PRINCIPAL_DENIED` whatever its arguments.
Supply `seat` and `action` and exactly the fields for that action:

| Action | Additional fields | Result |
|---|---|---|
| `enable` | `episode_id`, `role`, optional `parent_task_id`, optional `extended: true` | observed live event with new `task_id`; for a seat still starting, the reply waits for its launch, so use a dedicated connection |
| `report` | `task_id`, `kind`, `result` only for `verifier` | reported event |
| `events` | `task_id`, optional `after` (event ID), optional `timeoutMs` (0–300,000) | `{events: [...]}`; use a dedicated connection for a waiting read |
| `disable` | none | `{"enabled":false}` |

The capability advertises support, not consent. There is no subscription or history on the general event stream.
The CLI form is `seatd task-signals SEAT enable EPISODE_ID ROLE [PARENT_TASK_ID] [--extended]`.
Omit `extended` for strict `task-signals-v1` output compatible with older clients. Only
`enable` accepts `extended: true` (`--extended`); `false` and non-booleans are malformed. This choice
applies to the entire run, not just one reader.

The CLI's [`events --jsonl`](cli-reference.md#task-signals) writes each validated event on its own line.
Adding `--json` wraps errors only. Read the last 64 events without a cursor, then long-poll with the last
processed `event_id`.
An empty batch is a timeout, not an exit. An expired cursor signals a gap. A waiting reader receives the
terminal batch before the window is erased. Disable, seat exit and daemon restart end consent.

### Task signal records

Every `task-signals-v1` record has exactly `source: "seatd"`, `event_id`, `timestamp_ms`, `episode_id`,
`task_id`, `role` (`lead`, `worker`, `reviewer` or `verifier`), `kind`, `provenance` and the fields below.
IDs are lowercase UUIDv4. Counts, exit codes and millisecond values are nonnegative safe integers.
No seat names, paths, free text, program identities, prompt bodies, diffs or terminal bytes are included.

| Kind | Provenance | Additional fields |
|---|---|---|
| `seat_live` | observed | Optional `parent_task_id`, distinct from `task_id` |
| `seat_exited` | observed | None, even for an abnormal exit |
| `intervention`, `correction`, `completion` | reported | None |
| `verifier` | reported | `result`: `pass` or `fail` |

Only extended runs add `check_exit_code`, `check_commit` (40 or 64 lowercase hex digits) and
`check_digest` (64 lowercase hex digits) to fleet `review --check` verifier records. They also add
these observations:

| Kind | Provenance | Additional fields |
|---|---|---|
| `retry` | observed | Positive `attempt`; allows a new completion |
| `permission_wait` | observed | `wait_kind`: `waiting`, `approval` or `question`; each re-arms independently |
| `stall_detected` | observed | `idle_ms` since first idle reading, once at or beyond 60 seconds until work resumes |
| `budget_exceeded` | observed | `tokens`, positive `budget_tokens`; a crossing and refusals at the same attempt and cap are deduplicated |
| `exit_status` | observed | `termination`: `nonzero`, `signaled` or `fault`; optional `exit_code` and `exit_signal` (uppercase letter then up to 15 uppercase letters, digits or underscores) |

The daemon observes `permission_wait` (`waiting`) and `stall_detected` when it samples seat status,
including the periodic activity sweep, `status`, `list`, message delivery and `fleet watch`. An unknown
sample does not re-arm a wait. Pipe meter updates supply approval and question counts and token usage.
An abnormal `exit_status` immediately precedes `seat_exited` in the same batch. A confirmed host kill or
daemon shutdown does not produce `exit_status`.

The fleet bridge uses the live owner generation, not a reusable seat name, and does not copy signal IDs
into the ledger. Report, block and manual verify/fail produce completion, intervention and verifier records
respectively; a replay does not repeat them. A successful retry allows another completion in both modes.
A passing check uses the normal verification transition. For a nonzero exit, the CLI sends the manager-only
fleet action `check-failed` only if the worktree is still clean at the reported commit. It carries `id`,
`attempt`, positive `exitCode`, `commit` and `digest` and must match an unarchived reported or verified
artifact. Each run remembers the last 64 distinct failed checks by those fields, ignoring hex case.
This changes no ledger state. An older daemon refusing this notification does not change the CLI verdict.

### A seat's own Done

A seat ends its own run with `done`, sent on a connection made with its own seat token (`SEATD_SEAT_TOKEN`). It names
no seat: the token names the seat and the run. Whoever holds the run's current token may say it, which includes the
launcher that received the token in its `start` or `spawn` reply. Capability `seat-done` advertises `done`, `result` and the `workId`
argument of `sendMessage`.

```json
{"verb":"done","args":{"result":"all tests pass","workId":"task-42"}}
{"ok":true,"result":{"seat":"worker-1","episode":"seat_12","doneAt":1760000000000,"workId":"task-42","repeated":false}}
```

- `result` is required and non-blank, up to 65,536 UTF-8 bytes after JSON escaping, excluding quotes. `workId` is
  optional, non-blank, up to 256 bytes.
- seatd records the result durably, keyed by the run's episode, then replies, then stops the run as `stop` does,
  once the connection closes or two seconds after the reply. Close the connection when you have the receipt. The
  declaration stays.
- A repeat from the same run returns the first receipt with `"repeated":true` and records nothing.
- Refusals change nothing and leave the run running. A host, role or attach connection hears `PRINCIPAL_DENIED`
  `not-a-seat`. The rest are `BACKEND_DENIED` with a reason that begins `not-running`, `pipe-seat`, `isolated-seat`,
  `work-mismatch`, `work-superseded` (the `workId` named was cleared by a later input without one; say `done` without
  it once that input is delivered) or `undelivered-work` (messages queued, typed but unconfirmed, or inbox turns not
  yet taken). A token from an earlier run fails at the handshake.
- A typed message whose arrival is not yet confirmed counts as undelivered, except one that carried the same
  `workId` as this Done: that message is the work being finished. A queued one always counts.
- If the daemon ends after the record and before the stop, the daemon that takes the run over from the terminal
  holder stops it at its start, through the same check that the run is still the seat's live run. No recovery after
  a drain or a reboot restarts a seat whose latest run recorded its Done.
- If the stop fails while the run is still live, the seat stays closing and refuses messages until it says `done`
  again, which schedules the stop again, or its owner stops it.
- The receipt's `seat` is the name the seat is called by now; with `episode` it reads the run with `result` once it
  has ended, also after a rename while it ran.
- seatd never ends a seat for idleness.

`sendMessage` with `"workId"` makes that id the running seat's current work, bound to its live run in the same step
that queues the message, and `done` must then name it. The latest input accepted for the run, from any path, defines
its current work: a message with a `workId` makes it current, and a message without one or a new turn-inbox message
clears it, so `done` must then name none. A turn-inbox id the inbox already took is a replay and clears nothing. A
message with a `workId` is pinned to that run, as a `seat_N` address is: if the run ends before it is typed, it fails
`seat gone` rather than reaching a later run that was not asked for it. Reusing a
`workId` for several messages means the same work, so `done` naming it is accepted while a later message under it is
typed but unconfirmed. A retry of an accepted message by its idempotency key answers the first receipt and moves no
work, also while the seat is closing, and a key a `workId` message was accepted under answers that message across the
seat's runs: the sender decides whether to send the work again. A `sendMessage`, a new turn-inbox message, `submit`, or `submitDraft` with a draft to a run that has recorded its Done
is refused `BACKEND_DENIED` `seat-closing` (and inbox replies with `reason` `seat-closing`). A `submitDraft` look, raw
`write` and attach input are not refused merely because the seat recorded Done.

`spawn`, `respawn`, `spawnIsolated`, `start`, `resume` and `restart` replies carry `episode`, the run the launch
began as `seat_<episode>`, when the daemon advertises `seat-done`; the TypeScript client reads it as
`result.episode`. Reconcile by that id rather than by name. The `exit` event carries no episode id: with
`exitDetail` it has `end`, `pid` and `labels` (where a caller's `episodeLabel` appears), so read a run's end with
`result` and its `episode`.

`result` reads one run without consuming anything: `{"verb":"result","args":{"seat":"worker-1","episode":"seat_12"}}`.
`episode` is optional; without it the live run, or else the latest, is read. The reply's `state` is `running`, `done`
(with `result`, `doneAt`, `workId`), `exited` (with `end`: `reason`, `at`, `exitCode`, `signal`) or `unknown` (with
`reason`); see the [CLI reference](cli-reference.md#result). The `exit` event and `wait` are unchanged: a Done run's
exit reads as the stop it is, and `result` is where its Done is read.

### Waiting for a seat slot

A launch at the seat ceiling is refused `BACKEND_DENIED` with a reason that begins `SEAT_CAPACITY_EXHAUSTED:`. Rather
than retrying on a timer, wait for a slot with `waitCapacity` (capability `capacity-wait`). It names no seat and takes
only `timeoutMs`, from 0 to `MAX_WAIT_MS` (300000, the default), counted from when the call arrives; 0 only looks, and
answers from the count seatd has:

```json
{"verb":"waitCapacity","args":{"timeoutMs":60000}}
{"ok":true,"result":{"state":"available","occupied":0,"survivors":0,"maxSeats":1,"survivorsKnown":true,"waited":true,"waiters":0}}
```

The daemon answers by its own admission test, at once when a spawn would be admitted now, otherwise when a slot
opens; `state` is `full` when the deadline came first. A host slow to list an earlier daemon's scopes does not hold the
answer past the deadline: the count is then the last known, and `survivorsKnown` is `false` when no listing has answered
yet. `waited` says whether the caller was held, and `waiters` how many other callers were held as it answered. It is a
hint, not a reservation: one opening answers every caller, and the next spawn decides. Ask again on `full`, as
`seatd wait --capacity` does in rounds; close the connection to stop waiting, and the daemon keeps nothing for the caller. A daemon without the capability does not know the verb, so check `hello`
first. At a quiesce for a restart every held caller is refused `BACKEND_DENIED`, `server is quiesced — not accepting
new frames`, as any verb after it is; ask the next daemon once it serves. See [Waiting for a seat slot](architecture.md#waiting-for-a-seat-slot) for what releases a caller.

### Waiting for host memory

`waitMemory` (capability `memory-wait`) holds the caller until the host's available memory meets one level. It names no
seat and takes exactly one of `belowBytes` and `atLeastBytes`, a whole number of bytes above 0, and `timeoutMs`, from 0
to `MAX_WAIT_MS` (300000, the default); 0 only looks:

```json
{"verb":"waitMemory","args":{"belowBytes":15032385536,"timeoutMs":60000}}
{"ok":true,"result":{"met":true,"availableBytes":14992540672,"totalBytes":68719476736,"waited":true}}
```

The answer comes at once when the level is met now, and otherwise at the first read that meets it; `met` is `false`
when the deadline came first. `availableBytes` is the figure judged, the Linux kernel's `MemAvailable`, and `totalBytes`
the host's memory, or `null` where the host does not say. `waited` says whether the caller was held. To hear each
crossing once, ask alternately for `belowBytes` and, once that is met, for a higher `atLeastBytes`, as
[`seatd subscribe --memory-below`](cli-reference.md#subscribe) does. seatd only reports the figure and acts on nothing.

A host that gives no such figure, macOS among them, refuses with `BACKEND_DENIED`; there is no substitute figure. So
does a read that failed as the answer was due, with the reason; that one is worth asking again. At a quiesce every
held caller is refused `BACKEND_DENIED`, `server is quiesced — not accepting new frames`. See
[Waiting for memory](architecture.md#waiting-for-memory).

### Attempt leases

Check `attempt-leases-v1` before calling `client.call("attemptLeases", { args, read: readAttemptLeaseReply })`.
The RPC reader lives in `@seatd/protocol/attempt-leases` and the record and stream validators in
`@seatd/protocol/attempt-evidence`. Capability is not consent.
Only the local host can opt in. No fleet assignment, task signal or general event subscription does so.

Arguments are exactly `action` plus the fields below. UUID means lowercase UUIDv4, N an integer
0–9007199254740991 and P a positive N. IDs are UUIDs except the server-issued `generation`
(`seat_` followed by a positive safe decimal integer without leading zeros).
Binding means `environmentId, leaseId, generation, fence` (fence: P).

| Action | Fields | Effect |
|---|---|---|
| reserve | seat (string), runId, episodeId, environmentId, ttlMs (1–300000) | Bind one fresh external episode to one live seat generation. Many environments may overlap on one seat; each environment has one owner. |
| renew | binding, ttlMs (1–300000), optional requestId | Before expiry only. A repeated request ID returns that renewal, not a new deadline. |
| release / revoke | binding | End authority and quarantine; observation stays authorized. |
| reset | binding | Trusted confirmation of cleanup of the exact quarantined binding, even after owner death. |
| close | episodeId | Seal an ended stream, leaving quarantine intact. |
| withdraw | episodeId | Purge retained evidence and receipts, wake readers as revoked, end any live lease without further evidence. |
| inspect | optional environmentId, episodeId | Current environments only (first 256, hasMore; query specific IDs for recovery). |
| events | optional episodeId, afterSeq (N, requires episodeId) **or** cursor (N), limit (1–256), timeoutMs (0–300000) | Read one page after the given position; use a dedicated connection for a wait. |

Lease mutations return `lease, idempotentReplay, producerEpoch`. Repeating the same live
reservation (run, episode, environment and resolved generation) never extends its expiry.
Exact release or revoke replays require the same quarantined end; reset receipts last in memory
until reuse, withdrawal or restart. Allocate a new episode for every attempt, including after restart.
A consumer must not mix producer epochs, use a receipt as current authority, or reuse a cursor across epochs.

Event pages return `events, producerEpoch, status, nextSeq, nextCursor, hasMore`. Continue with the
last delivered sequence within one episode or the feed cursor. Status is `ok`, `closed`, `lost`
(missing stream or discontinuity) or `revoked`. Loss is not zero work. Keep evidence local and
bounded; no automatic export. [Synthetic JSONL](examples/attempt-leases.synthetic.jsonl) uses
a synthetic clock (last expiry 60000 ms).

**Operational records.** Exact keys only, ≤16384 UTF-8 bytes per JSONL line including newline.
All rows have `schema: "seatd.attempts.v1"`, `run_id, episode_id, producer_epoch, event_id` (UUID),
`seq` (P, allocated before enqueue from 1 per epoch and episode) and `kind`. One run per stream;
deduplicate identical replays; reject conflicting IDs or sequences. Order by sequence, not arrival.

- In order: 0–1 `reserved`, 0–4096 `renewed`, 0–1 `ended`, 0–1 `reset`. Each adds exactly
  `lease_id, environment_id` (UUID), `generation`, `fence` (P), `expires_at_ms` (N, future Unix ms
  at admission/renewal, unchanged on end/reset), `reset_ready` (boolean, true only on reserved/reset)
  and `end_reason` (required null except on ended: released, expired, interrupted, replaced, revoked or restart).
- At most one final `terminal` adds only `last_seq` (P equal to its own seq), `lease_count, ended_count`
  (each 0 or 1, producer totals) and `coverage` (complete, interrupted, lost, revoked or unsupported).
  At most 4100 distinct records. A complete join needs a contiguous stream through terminal, matching
  totals, one reservation and one end. Expiry or interruption can have complete evidence. Any dropped
  prefix takes precedence as lost. A graceful shutdown ends active leases with `restart` and interrupted coverage; a crash grants no
  observation on restart and invents no end or terminal. Missing terminal means incomplete.
  Reset before seal emits reset then terminal. Reset after close changes only authority. Withdrawal
  fabricates no terminal. Neither coverage, seat exit nor lease state grades work or verifies saved state.

#### Consumer Environment Fence-Enforcement Contract

seatd cannot fence external browser or application writes. At the environment's write boundary,
atomically compare the whole live binding and expiry on **every** write, including queued work;
reject expired, revoked, uncertain or stale operations. Persist a per-environment fence high-water
mark and never accept a lower or recycled grant. Invalidate the old writer immediately on end,
not just on the next grant. Before cleanup and again before confirming reset, independently verify
the exact quarantined binding, block and drain old writers, and verify the initial state. Only then
may a trusted host controller send reset. A generation is not a credential. Controllers sharing
the host token are indistinguishable to seatd; serialize their cleanup decisions. Only the application's
own verifier establishes saved state.

### Fleet management

**Fleet management** (`fleet-v1`) is a separate extension. Use the [fleet commands](cli-reference.md#fleet)
or `client.call("fleet", { args, read: readFleetReply })` with the reader from `@seatd/protocol/fleet`.
Read `{action:"snapshot"}` first. On a dedicated connection send
`{action:"watch", after: cursor, timeoutMs: 25000}`. Each response includes the full current
`seats` and visible `tasks`, the next `cursor`, `isReset`, and ordered `events`. Replace the snapshot even
when there are no events. A restart or an unavailable cursor sets `isReset:true`; do not infer missed
transitions. Reconnect with the previous cursor after a disconnect. Events are hints, not an audit log.
Use live seat counts for current decisions; `interventions` is bounded history, oldest first. Task
`recovery` describes continuity, not completion. Filter verified tasks by structured `check` evidence
when counting independently checked commits. Never infer a check by matching `verifier` text.
Use the typed `FleetRequest` mutations with the id and attempt returned by the daemon. The companion
`fleetMeter` verb is for a registered pipe launcher, not a source of assignment or verification authority.

**A seat's own assignment** (`fleet-current-v1`) is read with `client.call("fleetCurrent", { args: { version: 1 }, read:
readFleetCurrentReply })`, with the reader from `@seatd/protocol/fleet-current`. Only a seat presenting its own token may
call it; the host, a role and an attach token hear `PRINCIPAL_DENIED` before the arguments are read, and `{version: 1}`
is the only accepted request. The reply is `{version: 1, current}`, `current` holding the eleven allowlisted fields of the
[CLI result](cli-reference.md#fleet-current), or `BACKEND_DENIED` when the seat has no active assignment. It is a read:
nothing is sent, written or woken, and no change is pushed, so re-read it after a compaction or a long wait. Never
cache it as proof of ownership: `id`, `seatId` and `attempt` pin the view to the claim that was read.
Compare `revision` only within those pins. It survives restart and advances even when `updatedAt` does not.
`failedCount` is the failed or cancelled subset of `pendingCount`, not an additional blocker count.

`doctor`, `wait`, `inbox` and `legacy` are CLI compositions, not verbs. For exact wire shapes, use the
`parseArguments` and `readResult` functions in `packages/protocol/src/verbs.ts`. Names can differ from CLI flags and
TypeScript fields: `readScreen` takes `sinceHash`, TypeScript `write.encoding` is wire `enc`, and
`subscribe.isExitDetailed` is `exitDetail`.

### Minimal client (Python)

```python
import json, os, socket, struct

root = os.environ.get("SEATD_ROOT") or os.path.expanduser("~/.local/state/seatd")
token = os.environ.get("SEATD_SEAT_TOKEN") or open(f"{root}/host.token").read().strip()

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(f"{root}/seatd.sock")

def send(obj):
    body = json.dumps(obj).encode()
    s.sendall(struct.pack(">I", len(body)) + body)

def recv_exact(n):
    buf = b""
    while len(buf) < n:
        chunk = s.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("closed")
        buf += chunk
    return buf

def recv():
    (n,) = struct.unpack(">I", recv_exact(4))
    return json.loads(recv_exact(n))

send({"token": token})
hello = recv()
assert hello["ok"], hello

send({"verb": "readScreen", "args": {"seat": "worker-1"}})
reply = recv()
while reply.get("type") == "event":   # skip events interleaved with replies
    reply = recv()
print(reply["result"]["frame"] if reply["ok"] else reply)
```

This example skips `client.json` and legacy discovery. Set `SEATD_ROOT` to the resolved root before running it on a
non-default installation.

## 4. Messaging a seat

There are four paths, and they mean different things:

| Path | CLI | Semantics |
|---|---|---|
| Keystrokes | `seatd type`, `sendKey`, `sendKeys`, `interrupt`, `seatd-send` | Bytes into the PTY right now, wherever the cursor is. Acknowledges the write, not that the program accepted a turn. |
| Draft submit | `seatd submit-draft` (capability `submit-draft`) | Two calls bound to the exact text. `submit-draft SEAT` looks and presses nothing: it returns the box's text, its id (first 16 hex digits of the text's SHA-256) and whether the box is scrolled past the draft's start, and is how an agent finds out what the draft is. `submit-draft SEAT --draft ID` presses Enter at most once, only if on the frame it looked at the box was drawn, held the text with that id, and no dialog had focus; other text is `draftChanged`, returned with its own id, and nothing is pressed. Types, edits and clears nothing. `submitted` means the box emptied, not that the program started a turn or whose text it was; `seatEnded` means the seat ended after the Enter. Each press with a matching id is one more Enter, so after `notCleared` look again rather than repeat. Limits: bytes another writer sent that the program has not drawn yet are not covered; the id covers the rows shown, and seatd can tell only one way a box hides text: a box scrolled past its text's start, read only as far as the rows shown, which the reply marks with `draft.scrolledPastStart: true` (false when it is not, absent from an older daemon: not known); rows a box hides below what it shows, if any, are not read either, so false never means the whole draft; a draft starting with `/` with its completion menu open runs what the menu highlights, which seatd does not treat as a dialog (not verified against live programs). |
| Fleet outbox | `seatd sendMessage`, `deliveryStatus`, `withdraw-message` | Agent-to-agent message: stored, normally stamped with the sender, delivered by the daemon, state tracked. |
| Turn inbox | `seatd inbox send/pending/status/cancel/now/stop`, `seatd-send --inbox` | A whole prompt is queued and entered only when the seat can take it (for a PTY, without clobbering a draft or dialog). |

### Fleet outbox

```sh
set -e
reply=$(seatd --json sendMessage worker-1 --idempotency-key task-42 "Rebase on main and rerun tests.")
# {"ok":true,"command":"sendMessage","result":{"messageId":"...","state":"queued"}}
message_id=$(printf '%s\n' "$reply" | jq -er '.result.messageId')
seatd --json deliveryStatus "$message_id"
```

- The outbox normally normalizes whitespace and stamps the authenticated sender (host, role or calling seat). It
  chooses the terminal or a supported native channel. `--verbatim` (needs `verbatim-turn`) preserves the body
  without a stamp: a bracketed paste on a PTY, or a turn line on a pipe seat that supports it.
- **Without `--wait`, exit 0 means accepted, not delivered.** `--wait` polls every 500 ms with a 210 s deadline and up to 500 ms for the final poll:
  0 means `confirmed`; 5 means failed, unverifiable or unsettled. If no status row could be read, the CLI reports that
  read error with the acceptance receipt.
- States, and what each tells you:

  | State | Means |
  |---|---|
  | `queued` | Accepted and waiting: for its turn at the seat, or for what `waitsFor` names. Nothing typed yet; it can still fail. |
  | `actuating` | At the seat: being typed, or waiting for a dialog to close, for its input box to be drawn, or for text in its input to clear. |
  | `actuated` | Its turn at the seat is over. On the terminal route `attempts` 1 means Enter was pressed. 0 means seatd did not see the message entered: the paste was not seen in the input, or a daemon restart cut the turn short, so the text may sit unsent in the input, may have been taken, or may never have been typed; read the seat's screen before resending. The transcript does not show it yet: a busy program keeps a turn in its own queue. |
  | `confirmed` | Delivered: the seat's transcript shows it. The only state that means delivered. |
  | `unverifiable` | Never seen in the transcript within 180 s. It may have been read, wait in the program's queue, sit unsent in the seat's input, or, when a daemon restart cut its turn short, never have been typed. Read the seat's screen before resending. A native-channel `unverifiable` can later become `confirmed` — query the existing id rather than resending. |
  | `failed` | Not delivered; `failureReason` says why in words. `failureKind` names the failures that sent the seat nothing (`screen-holds-text`, `launcher-not-asking`, and from an older daemon `draft-in-input`, `draft-in-composer`, `input-hidden`, `input-not-shown`), or a message somebody took back (`withdrawn`, which a client built before it reads as `unknown`), and is `null` for every other, which may have sent something. Read `failureKind`, never the reason's words. |
- **A terminal message is typed only into an input seatd read as empty.** seatd never sends a key that clears or
  edits it. While it holds text (a draft someone is writing, a message the program moved back to its input, or one it
  has not taken yet), a dialog is open or the input is not drawn, no key is sent, the text stays exactly as it was, and
  the message waits where it is, with the seat's later messages behind it. It goes by itself once the input is free,
  however long that takes. The row's `waitsFor` says what a message not sent yet waits for, and is `null` when it only
  waits its turn or was sent:
  - `draft-in-input`: text in the input box the program's profile names. `seatd submit-draft SEAT` shows the text and
    presses nothing, and submits it only when you then say so.
  - `draft-in-composer`: text in the composer of a program that draws no box, such as Codex. `submit-draft` does not
    serve these; `readScreen` shows the text.
  - `screen-holds-text`: a program whose profile names neither. Its whole screen is read as its input, so any text
    on it holds a message back and no draft is known to be there. This is the one input wait that ends: text still there
    after `SEATD_DRAFT_WAIT_WINDOW_MS` (20 s by default) fails the message, with the same `failureKind`. `seatd type`
    types into such a seat as it is.
  - `modal-held`: a dialog is open; `modal-probe-failed`: the screen could not be read.
  - `input-not-shown`: the input is not drawn.
  - `launcher-busy`: a pipe seat's launcher takes another line first, or its session is switching models or clearing.
  - `launcher-not-asking`: the launcher has paused input. The message waits while the same session lives.
  - `seat-reconnecting`: a launcher has yet to reconnect. When the live session record is missing,
    `SEATD_INPUT_WAIT_WINDOW_MS` (60 s by default) limits the wait for that session to return.
  - `terminal-unreachable`: seatd cannot reach the holder of the seat's terminal, or it is behind with its input.

  The waits with an end start again after a daemon restart. What seatd cannot guarantee: it reads the input as the
  program has drawn it, so a key someone typed that the program has not drawn yet is not seen, and is entered together
  with the message. The row's `route` says how the message travels:
  `terminal` (typed), `channel` (the program's own message channel) or `pipe` (a line to a pipe seat's program); it is
  `null` for a typed-route message whose seat is not running, which seatd cannot then tell from a pipe seat's. These
  messages are not in `seatd inbox pending`, which lists only the turn inbox.
- **A message nothing was sent of can be taken back.** `seatd withdraw-message ID` (verb `withdrawMessage {messageId}`,
  capability `message-withdrawal-v1`) ends it as `failed`, and the messages behind it go on. Its sender may, and the
  host. One that is being typed or handed over is waited for, and taken back if it comes back unsent. One that was sent
  is refused, so read `deliveryStatus` then.
- A valid repeat with the same recipient and `--idempotency-key` returns the original id and current state (blank
  text or a blank key is refused before deduplication). seatd keeps a keyed message for good; one without a key is
  forgotten 30 days after it is over, and `deliveryStatus` then answers that its id is unknown.
- Limits count UTF-8 bytes after JSON escaping (excluding quotes): 1,024 for the key, 65,536 for the stored text
  including any stamp.

### Turn inbox

Each eligible live seat has a local socket at `<root>/inbox/<seat>.sock` (directory 0700, socket 0600; no token, the
file permissions are the access control; when `<root>` is too long for 64-byte seat names under `sun_path`, `<root>/inbox`
stays an `0700` directory holding `<root>/inbox/.target` and per-seat `<root>/inbox/<seat>.sock` symbolic links into a
short `0700` directory under `$XDG_RUNTIME_DIR` or sticky `/tmp`, so existing `<root>/inbox/<seat>.sock` paths stay
reachable across upgrades and rollbacks while external clients starting from `<root>` can resolve `realpath <root>/inbox/.target`
for 64-byte seat names). A non-shell PTY seat needs a profile with `inputBox`; a supported pipe seat
needs `pipeInbox` and receives input through its program. Use `seatd --json resolve --seat NAME` to find the socket —
it reports the bound short path directly and handles renamed seats.

```sh
seatd inbox send worker-1 --id review-1 --from reviewer --wait - < prompt.md
seatd --json inbox pending worker-1
seatd inbox status worker-1 review-1   # how one message stands or ended, also after the seat ended
seatd inbox now worker-1 review-1      # request promotion ahead of the running turn
seatd inbox stop worker-1              # interrupt the running turn (the seat keeps running)
```

Without `--wait`, `inbox send` and `seatd-send --inbox` return once the message is `accepted`. That means seatd took
it, not that the seat's program read it, so both print the message's id and the `inbox status` command that shows how
it ended (`seatd-send --inbox` on standard error, in one line). A message that ends `uncertain` was handed over and may not have been read. seatd does not send it again by
itself. `inbox send --wait` and `inbox status` then exit 6 and name the one command that sends it again under a new
id; `inbox send --wait` also prints the message back. See [inbox](cli-reference.md#inbox).

On a pipe seat on an `agy` model with no turn running, `inbox stop` also reaches each message the person sent that the
translator holds and has not given `agy` yet: it gets one result saying it was stopped and does not run. Inbox and peer
messages still run, and so do messages the launcher holds while a model switch is in progress, which only
Desktop's Stop reaches.

The inbox socket speaks **one JSON object per line** (LF-terminated; not protocol-1 framing). The entire request,
including metadata, must fit in 65,536 UTF-8 bytes excluding the LF:

```json
{"v":1,"id":"task-1","text":"Please summarize the test output","from":"reviewer"}
{"v":1,"id":"build-7","text":"[ci] build 7 passed","from":"ci","program":true}
{"v":1,"status":"task-1"}
{"v":1,"cancel":"task-1"}
{"v":1,"now":"task-1"}
{"v":1,"stop":true}
{"v":1,"stopTask":"b1d5ag194"}
{"v":1,"pending":true}
```

A message is taken for the person's own words unless it says `"program":true` (`seatd inbox send --program`,
`isProgram` in TypeScript). Say so for everything a program or an agent writes: a notice, a result, a request of its
own. A pipe seat's program is then told that no person wrote it: Claude Code gives its agent the words as text from a
source that is not the user, and records them so in its transcript, where they would otherwise read as something the
person said and could be taken for their approval. Claude Code keeps no sender, so begin the text with who wrote it, as
`[ci]` does. A PTY seat is typed the same words either way. `from` stays a label for seatd's own answers and log.
An id sent again keeps what its first line said. A daemon older than this ignores the field and enters the message as
the person's: one that knows it answers `{"v":1,"hello":true}` with `"rev":3` or higher.

`stopTask` stops one background task by the id the program gave it, and leaves the running turn, every other task and
every queued message alone. `stop` is not that: it interrupts the turn, and Claude Code then ends its background tasks
too. The seat's program is asked as Claude Desktop asks it, and its answer is the reply:

```json
{"stopTask":"b1d5ag194","receipt":"done"}
{"stopTask":"b1d5ag194","receipt":"refused","reason":"no-task-stop","detail":"this session runs in a terminal, and one of its tasks can only be stopped there"}
```

`done` means the program said yes. Claude Code also says yes to a task it does not run, such as one that ended a moment
before. A refusal has a `reason`, and all but `seat-gone` also a `detail` sentence:

| `reason` | Meaning |
|---|---|
| `no-task-stop` | The seat has no way to ask its program: a terminal seat, a pipe seat no Claude Desktop session started, or a launcher older than this. |
| `task-refused` | The program said no, or seatd did for a task that is one of its seats; `detail` is what was said. |
| `task-stop-unsent` | The program was never asked. |
| `task-stop-unconfirmed` | The program was asked and no answer came, also when it ended or a model switch replaced it first, so the task may still stop. |
| `seat-gone` | The seat ended before the program answered. |

New reasons may be added, so show the `detail` for one you don't know. A daemon that takes `stopTask` answers
`{"v":1,"hello":true}` with `"rev":4` or higher; an older one answers `{"receipt":"refused","reason":"malformed"}` with
no `stopTask` in it.

Item receipts include `accepted` (with `ahead`), `held` (with a reason), `entering`, `entered`, `returned`, and finals
`settled`, `unconfirmed`, `uncertain`, `handled-at-desk`, `cancelled` and `refused`; not every item produces every
receipt. `entered` means the program began the message, not that it finished: a command the program runs itself with no
turn, such as `/compact`, is entered as it starts, and a message sent while it runs is `held` until it is over. A
message to a pipe seat whose launcher cannot take it yet is `held` too, with `reason` `launcher-busy` (another line goes
first, or the session is switching models or clearing) or `launcher-not-asking` (the launcher asks for no input, as
while it reconnects), and goes in by itself once the launcher takes it. One sent before a model switch goes to the
program that takes over. When the launcher hands a message back because a clear runs first, that message and all those
waiting behind it go to the new conversation, in order.

Control replies use `done` or `refused`. `send` normally returns on `accepted`; `--wait` returns on `entered`
or an earlier final receipt, not on the agent's reply. A held terminal message can be promoted with `now`; it waits for the box to clear without interrupting a later turn.
In `pending`, `count` counts non-final items while `messages` holds receipt records and can contain more entries.
Cancelling a returned PTY item leaves its words in the input box. Disconnecting does not cancel a queued item. A daemon restart does not end a pipe item whose line was already handed to the program: the next daemon reads the program's transcript from where it stood before the line went and answers `entered`, `cancelled`, or `uncertain` if the transcript never shows the line, and it never sends the line again. Over
the main socket, `inboxStatus(seat, id)` (capability `durable-inbox`) replays stored answers even after the seat has
ended. From TypeScript use `@seatd/client/inbox`. Continuing from the earlier TypeScript example, after checking
`root.ok`:

```ts
import { inboxSocketPathIn, sendInboxTurn } from "@seatd/client/inbox";

const sent = await sendInboxTurn({
  socketPath: inboxSocketPathIn(root.value, "worker-1"),
  id: crypto.randomUUID(),
  text: "Summarize the failing tests.",
  from: "orchestrator",
  isWaiting: true,
});
if (sent.ok) console.log(sent.value.receipt, sent.value.holds);
```

### Rendezvous channels

`seatd waitFor CHANNEL` and `seatd signalChannel CHANNEL` let cooperating seats synchronize without polling: a signal
wakes current waiters or is kept for the next one. Wait timeouts are at most 5 minutes. A timeout is a successful
reply (exit 0) with `"signaled":false`, so automation must check `.result.signaled`, not just the exit code:

```sh
set -e
reply=$(seatd --json waitFor task-42-done --timeout 5m)
if printf '%s\n' "$reply" | jq -e '.ok and .result.signaled' >/dev/null; then
  echo "task-42 finished"        # release the worker
else
  echo "task-42 not signalled yet"  # timed out: wait again or inspect the seat
fi
```

## 5. Reading screens and detecting state

| Need | Use |
|---|---|
| What a person would see now | `readScreen SEAT` → `{frame, hash}` |
| Cheap change detection | `readScreen SEAT --since HASH` → `{unchanged:true, hash}` when nothing changed |
| Scrollback as text | `capture SEAT --lines N` → `{text, isTruncated}` (≤ 128 KiB); still answers after the program exits, while `list` shows the seat |
| Colors and attributes | `readStyledScreen SEAT` → `{text, hash}` |
| Is it busy? | `status SEAT` → `activity.state`: `working`, `idle`, `waiting`, `dead` |
| Wait until the seat reports a target activity state | `wait SEAT --until idle,waiting --timeout 30m` |
| Know when to look | `subscribe SEAT` → content-free `output` / `screen-hash-change` / `exit` events |
| Know when the host runs low on memory | `subscribe --memory-below 14G` → one `memory-low` and one `memory-recovered` event per crossing (Linux) |
| The latest assistant text | `status SEAT` → `lastAssistant.text` (source `transcript`, `screen` or `none`) |
| Classify an arbitrary frame | `screenState --provider claude < frame.txt` |

How state detection works:

- `status` combines several sources and names each one: process facts, screen patterns from the program's profile,
  and recent output. `activity.source` says which decided, and `activity.evidence` (when present) says why, including
  any uncertainty. An unknown assessment is reported as `working` for compatibility, with `unknown` kept in
  `activity.evidence.state`. **Silence alone is never treated as idle.**
- Programs without a profile still get process and output evidence; a [harness profile](harness-profiles.md) adds
  screen patterns (busy spinners, input prompts, dialogs) and transcript locations for `lastAssistant`.
- `wait` is event-driven with a 2.5 s recheck while waiting for a live state, and returns the status at the match.
  `lastAssistant` is the latest assistant text found in the transcript, the last non-blank screen line, or a
  placeholder; it is not correlated to the message you just sent. `waiting` can simply mean the program is reading
  terminal input.

An "ask and wait" loop:

```sh
set -e
seatd --json sendMessage worker-1 --wait "Implement the TODO in src/parser.ts"
result=$(seatd --json wait worker-1 --until idle,waiting --timeout 45m)
printf '%s\n' "$result" | jq -er '.result.matched, .result.status.lastAssistant.text'
```

If `matched` is `waiting`, inspect the screen before typing an answer with `sendKeys` or `type`.

## 6. Teaching an agent to drive seatd

The following checklist summarizes how to teach an agent to drive seatd instead of tmux. (The repository's own skill
file, `skill/SKILL.md`, follows the same outline.) Cover:

- **Seeing what is running**: `list`, `status` (and how to read `activity.state` and its evidence), `readScreen`,
  `capture`, `seatInfo`, `attach --read-only`, `subscribe`. Resolve the run with `resolve` and use `wait` for activity,
  not task completion.
- **Starting seats**: `seat --name ... --detach` for any command; `declare` + `start` for agent sessions that must
  return after a restart; `spawn` JSON for programs; `resume`; groups for shared budgets.
- **Naming**: readable `<project>-<worktree>-<purpose>` names, no hashes or timestamps, `--work` labels to group
  related seats in `list`.
- **Tracking work**: `fleet current` for a worker's own assignment. A report or host-only `task-signals` event is not
  verified Fleet evidence.
- **Talking to seats**: use one route. Keep peer messages on the existing peer transport, not the turn inbox.
  Use `inbox send` for authorized app or human turns, `sendMessage` for seat messages, `type --paste --enter -` for terminal text,
  `sendKeys` / `sendKey` / `interrupt`, `submit-draft` to read text already waiting in a seat's input box and, once you decide that exact text should go,
  submit it with `--draft <id>`, and `resize`.
- **Stopping**: `stop` keeps the declaration; `undeclare` forgets it.
- **Troubleshooting**: `doctor`, the service log, and the exit codes.

## Independent episodes

For each independent job, require `isolated-seats-v1` in hello, then as the host send
`spawnIsolated` with e.g. `{"seat":"trial","mode":"ephemeral","argv":["/bin/pwd"],"detached":true}`.
Use **only trusted commands** in ephemeral mode; the user retains host filesystem and network access.
Use `"mode":"openshell","profile":"locked"` for a configured sandbox. Never retry with `spawn`.
Capture `resourceId` from the reply. Use ordinary terminal verbs for I/O, and `isolationStatus` with
`{"resourceId":"…"}` for that generation, even after rename, exit, restart or name reuse.
Wait for confirmed provider readiness if your work depends on admission. Save needed results outside
the disposable tree before exit; it may disappear immediately. Require `cleanupStatus: "reclaimed"`
for verified disposal. Ask the operator about quarantined resources. Launch the next episode explicitly
with a fresh ID. Never use `respawn` for an isolated seat. Once its exit settles, the name can be
declared again and no longer blocks `recover`. If you kept the screen, release it with `stop` first.

This is resource ownership, not episode consent, Splice authorization, grading, fencing or reset.
If a trial uses `attempt-leases-v1`, keep its lifecycle and all required evidence separate.

## Patterns

**Supervisor of a worker fleet.** When `fleet-v1` is advertised, claim a running worker with `fleet assign`,
then use `fleet dispatch ID ATTEMPT TEXT` on released assignments. Its stable outbox key and message
reference let you reconcile the same delivery across disconnects. Never re-send because a worker went
quiet. Watch with `fleet watch --follow --json` and use the new snapshot even when the cursor resets. The worker reports an artifact reference. Check it against the
criteria before recording verification. A pending review is not a completed dependency.

**Without the management extension.** Declare each worker with `--if-absent` and a shared `--work` label. Send one task
per worker with an idempotency key and keep its message ID. Use `wait` or `subscribe` to decide when to inspect the
seat. Assign the next task only after a completion signal tied to the current task, such as a dedicated channel the
worker signals: run `seatd --json waitFor task-42-done` and release the worker only when `.ok` and `.result.signaled`
are both true (a timeout exits 0 with `signaled:false`; see [Rendezvous channels](#rendezvous-channels)). Never
release on `idle` alone, since `wait` can match before the new
turn starts and `lastAssistant` is not tied to your message.

**Agent spawning a helper.** From inside a seat, `SEATD_SEAT_TOKEN` is already set, so `seatd spawn` and
`seat --detach` just work. A literal `seatd spawn` records `seat:<parent>` as `requester` in `list` and
`launch.requester` in `status`; `seat --detach` uses `start`, whose launch record says `host`.

**Giving a human a live view.** `seatd attach SEAT --read-only` on the same machine, `seatd --remote host attach SEAT
--read-only` over SSH, or a one-use browser link from `seatd-web link`. Use `watch` for a program-controlled viewer. A
minted attach token limits the credential to one seat, but does not make it read-only.

**Clean shutdown of a task.** `seatd stop SEAT` (declaration kept for later `start`), then `seatd undeclare SEAT` when
it will not come back, so the roster shows only work in progress.
