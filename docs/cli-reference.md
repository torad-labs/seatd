# CLI reference

Use [the command desk](../wiki/Operations.md) for subscription programs, [the cheat sheet](../wiki/CLI-Cheat-Sheet.md) for common tasks, or [Dispatch](../wiki/Dispatch.md) for a complete session.

This reference covers Seatd’s command-line programs. For a guided first run, start with
[getting-started.md](getting-started.md). For programs that drive seatd, see
[agent-integration.md](agent-integration.md).

## Contents

- [Executables](#executables)
- [Programs](#programs)
- [Conventions](#conventions)
  - [Global options](#global-options)
  - [Argument rules](#argument-rules)
  - [Finding the daemon](#finding-the-daemon)
  - [Exit codes](#exit-codes)
  - [JSON output](#json-output)
- [Lifecycle](#lifecycle)
  - [seat: launch any command](#seat-launch-any-command)
  - [declare](#declare) · [undeclare](#undeclare) · [start](#start) · [stop](#stop) · [done](#done)
  - [resume and restart](#resume-and-restart) · [recover](#recover)
  - [rename](#rename) · [resize](#resize)
  - [spawn and respawn (JSON)](#spawn-and-respawn-json)
  - [bypassOnFirstLaunch](#bypassonfirstlaunch)
- [Inspection](#inspection)
  - [list](#list) · [top](#top) · [status](#status) · [seatInfo](#seatinfo)
  - [readScreen and readStyledScreen](#readscreen-and-readstyledscreen) · [capture](#capture)
  - [screenState](#screenstate) · [subscribe](#subscribe) · [wait](#wait)
  - [seatProcessCheck](#seatprocesscheck) · [seatUsage and activityHistory](#seatusage-and-activityhistory)
  - [fleet](#fleet) · [task-signals](#task-signals) · [attempt-leases](#attempt-leases)
  - [sessionInspect, sessionBind, sessionClear](#sessioninspect-sessionbind-sessionclear)
  - [resolve](#resolve) · [whoami](#whoami) · [result](#result)
- [Input and messaging](#input-and-messaging)
  - [Direct keystrokes: type, sendKey, sendKeys, interrupt, signal](#direct-keystrokes)
  - [submit-draft](#submit-draft)
  - [seatd-send](#seatd-send)
  - [sendMessage and deliveryStatus (outbox)](#sendmessage-and-deliverystatus)
  - [withdraw-message](#withdraw-message)
  - [inbox (turn inbox)](#inbox)
  - [waitFor and signalChannel](#waitfor-and-signalchannel)
- [Attach](#attach)
  - [seatd attach](#seatd-attach)
  - [seatd-attach](#seatd-attach-1)
  - [Prefix key, detach and copy mode](#prefix-key-detach-and-copy-mode)
  - [Workspaces](#workspaces)
- [Groups and resources](#groups-and-resources)
- [Remote](#remote)
  - [--remote over SSH](#--remote-over-ssh)
  - [seatd-web](#seatd-web)
- [Pipe seats: seatd-pipe](#pipe-seats-seatd-pipe)
  - [set-model, set-effort and answer](#set-model-set-effort-and-answer)
  - [managed: a managed-session request on stdin](#managed)
  - [Agent checks: seatd-pipe --check](#agent-checks-seatd-pipe---check)
- [Maintenance](#maintenance)
  - [doctor](#doctor) · [version](#version) · [upgrade](#upgrade) · [logOutput](#logoutput) · [legacy](#legacy)
  - [seatd-daemon and seatd-holder](#seatd-daemon-and-seatd-holder)
- [Environment variables read by the CLI](#environment-variables-read-by-the-cli)

## Executables

| Program | Purpose |
|---|---|
| `seatd` | The general client: every command in this document unless noted otherwise. |
| `seat` | Launch any command in a durable seat, attaching by default on a terminal. |
| `seatd-attach` | A minimal standalone attach program (same attach runtime as `seatd attach`, narrower options). |
| `seatd-send` | Type a line into a seat, or post it to the seat's turn inbox. |
| `seatd-pipe` | Run a program as a *pipe seat*: on the roster, but with its caller's stdin/stdout instead of a PTY. |
| `seatd-web` | Optional loopback browser gateway. |
| `seatd-daemon` | The daemon (a service, configured by environment). |
| `seatd-holder` | The terminal holder that keeps PTYs alive across daemon restarts (a service). |

In a compiled multi-call build, `seat`, `seatd-attach`, `seatd-send`, `seatd-pipe`, `seatd-web`,
`seatd-daemon` and `seatd-holder` are symlinks to `seatd`. The subcommands `seatd daemon`, `seatd holder`,
`seatd pipe` and `seatd web` run the corresponding programs directly. Installation and services
are covered in [deployment.md](deployment.md).

## Conventions

### Global options

These apply to `seatd` (and, where noted, `seat`):

| Option | Default | Meaning |
|---|---|---|
| `--json` | off | Machine-readable output. Put `--json` before the command; a `--json` that ends the command line also counts, even after free-form text. Ordinary commands and help print one envelope; `subscribe` streams. `type`, `sendMessage` and `inbox send` reject a separate `--json` word in the middle of free-form text unless it follows the literal `--` separator (where it is message text). Not accepted with `attach`, `start --attach`, `workspace attach` or `top`. |
| `--root DIR`, `--root=DIR` | discovered | Use this daemon root for this invocation. Pass an absolute path. Repeated, the last value wins. |
| `--color auto\|always\|never` | `auto` | Human styling. `auto` colors only a TTY and honors `NO_COLOR` and `TERM=dumb`. `--no-color` is the same as `--color never`. Not available on `seat`. |
| `--remote DEST` | none | Run the same command on another host over SSH. Also on `seat`. See [Remote](#remote). |
| `-h`, `--help` | | Human help; exit 0. Once a command's message text can start, `-h` is a word of it; `done -h` is still help. |

`seatd help`, `seatd help COMMAND`, `seatd COMMAND --help` all print help, and so does a bare `seatd` (exit 0).
`seatd help --json` prints the whole command index as one envelope, and `seatd help COMMAND --json` one command's
entry: its names, synopsis, flags, exit codes and examples.

### Argument rules

- Every command has a kebab-case canonical name, the one help lists: `read-screen`, `send-message`, `seat-info`. The
  legacy camelCase names (`readScreen`, `sendMessage`, `seatInfo`) keep working as aliases, `--json` envelopes and
  error lines still name the legacy command, and `seatd help --json` lists both spellings. Names are
  case-sensitive. An unknown command exits 2 with a did-you-mean suggestion (`suggestion` under `--json`). `ps`
  and `send` are short names for `list` and `send-message`. There is no top-level `kill`, `turn` or `--version` (use
  `version`).
- Most command-specific value flags accept `--flag VALUE` or `--flag=VALUE`; `workspace` action flags require a
  separate value. Long flags are never abbreviated. The common parser rejects a repeated command flag, except `--env`,
  which accumulates; repeated global `--root` and `--color` use the last value.
- A lone `-` is an operand (it means "read standard input" where a command accepts text).
- A bare `--` can introduce program argv (`declare`, `start`, `seat`, `workspace window-launch`,
  `workspace pane-launch`) or literal text (`type`, `sendMessage`, `inbox send`). See each command's synopsis.
- Put options — including `--json` — before free text.
- Seat programs are launched as argv, not shell source. The SSH relay (`--remote`) quotes each argument for the
  remote POSIX shell.

### Finding the daemon

The CLI finds the root folder in this order; the first rule that applies wins:

1. `--root DIR`.
2. `SEATD_ROOT` (or its legacy compatibility alias `TORAD_FLEET_ROOT`). Blank values are ignored; conflicting values
   or a relative root are refused.
3. Without either, an absolute `HOME` is required. `root` in `client.json` under an absolute `XDG_CONFIG_HOME`, or
   `$HOME/.config` (`.../seatd/client.json`). A missing file or key falls through; an unreadable or invalid config is
   refused.
4. `$HOME/.torad`, when `$HOME/.torad/host.token` is a regular file (compatibility with older installs).
5. `$XDG_STATE_HOME/seatd` when `XDG_STATE_HOME` is absolute, else `$HOME/.local/state/seatd`.

The socket is `<root>/seatd.sock`. A command authenticates with `SEATD_SEAT_TOKEN` (legacy alias `TORAD_SEAT_TOKEN`)
when set — it is set inside every seat — otherwise with `<root>/host.token`. A seat's token belongs to its own
daemon: when `--root` names another root, whose daemon does not know it, a live seat's command connects with that
root's `host.token` instead.
Attach tries `SEATD_ATTACH_TOKEN`
(legacy alias `TORAD_ATTACH_TOKEN`) first. Conflicting values in a consulted pair are refused. Run `seatd doctor` to
see which socket was chosen.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success; help; attach ended by detach or seat exit; `subscribe` ended because its reader went away; `version` (even when the daemon is unreachable). |
| `1` | Attach setup failed or the connection was lost while attached; uncaught program error. |
| `2` | Usage: invalid command, flags or standard input. No command verb was sent (a connection may already have been attempted). |
| `3` | Unknown seat (`UNKNOWN_SEAT`), unknown message id, or a `resolve` reference that names no seat. |
| `4` | Any other refusal; no root, no token, unreachable daemon, protocol failure; failed `doctor`; any failed row in `recover`; lost `wait`/`subscribe` connection; `wait --capacity` against a daemon that went away (`DAEMON_LOST`), quiesced for a restart (`QUIESCED`) or does not offer it (`UNSUPPORTED`); missing inbox. |
| `5` | `wait` timed out (`WAIT_TIMEOUT`), on a seat or for a slot; delivery failed, was unverifiable, or did not settle (`sendMessage --wait`, `fleet dispatch`). |
| `6` | An inbox message may not have been read: `inbox send` or `inbox status` ended on `uncertain`. The output names the command that sends it again under a new id. |
| `255` / other | With `--remote`: SSH could not be started (255, with no JSON envelope), otherwise the remote command's exit status as SSH reports it. |

Some programs keep their own conventions; they are listed in their sections (`seatd-attach`, `seatd-send`,
`seatd-pipe`, `seatd-web`).

### JSON output

Both program and literal command runs print their run ID to stderr before submission. If the connection closes or times out, use `seatd inspect ID` and `seatd reconcile ID` before starting another run. A timeout does not cancel work. If the run was never admitted, those commands answer `No run ID in this store`, and `seatd run` with `--id ID` starts it.

A run that closes by itself keeps its result when Seatd then cannot stop its tools. `run` and `reconcile` return the result with a `cleanupFault` field, which gives the reason and each tool that may still be running, and say the same on stderr. The exit status still says that the command completed. `seatd inspect ID` shows the field too. `seatd take ID` on that run stops those tools and frees what they hold; the record then carries `cleanupFault.recoveredAt`. Nobody has to ask once the daemon has seen the tools end: the program service looks every 30 seconds and finishes that cleanup itself. An end the daemon only stamped on a run it lost sight of in a crash or a stop does not count. A run whose own tools are stopped lists under `heldBelow` the runs it started that closed the same way, and `seatd take ID` on a settled parent stops any remaining descendant tools, cancels leftover `queued` slots, and closes verified-retired `quarantined` (uncertain) slots on its attached `child:` batches so `isSubtreeRetired` can reach `true`.

`seatd inspect ID`, `seatd show ID`, `seatd reconcile ID`, and batch views all include `isSubtreeRetired`: a single authoritative boolean that is `true` only when `ID` and every reachable descendant (attachments, batches, slots, superseded replacements, spawned loops, and `heldBelow` cleanup faults) is proven closed and retired. Whenever `isSubtreeRetired` is `false`, `unretired` lists each remaining `{ id, kind, reason }` entry. Read-only inspection commands (`seatd inspect`, `seatd show`, `seatd replay`, `seatd cursors`, and `seatd link links`) also accept daemon-minted `child:<uuid>` and `batch:<uuid>` run IDs, while mutating and admission commands continue to require a top-level run ID.

A later run that needs a workspace such a tool still holds does not fail. If the daemon reports that the tool has ended, the run finishes that cleanup, takes the workspace and says in one line which run left it and why. If the tool is alive, or the daemon cannot say, the run starts nothing and answers `waitingOn` with what holds it. The command says so on stderr with the ways on, then waits, and the run goes on by itself as soon as the workspace is free. `seatd take ID` stops those tools and takes the workspace now, as does `--take` on `run`, `batch`, `reconcile` and `recover`. `seatd cancel ID` gives up. An entry with `isAnswerNeeded` never comes free by itself, such as a lock whose run is no longer in the store; when nothing else is in the way the command does not wait, and returns the answer with exit status 0. A `take` that cannot stop a tool exits non-zero and names what is left: `seatd kill SEAT`, then `seatd reset-workspace ABSOLUTE_PATH`. `seatd inspect ID` shows `waitingOn` for a run that has not started.

A caller of `ProgramClient` that sends no `onHeld` gets the `waitingOn` answer and nothing starts. It sends `onHeld: "wait"` to wait or `onHeld: "take"` to take, or calls `take`. A run that another run, a batch or a spawned program starts has nobody to ask, so it waits.

A batch slot whose cleanup failed takes the result of its work, and its place stays charged until its tools are stopped. A batch that cannot start its next slot answers under `waitingOn` with what is in its way: a slot whose tools were not stopped, a slot that ended uncertain (`isAnswerNeeded`), or a slot that has not started because an earlier run holds its `workspace`. `seatd take BATCH` stops the tools, closes the uncertain slots as uncertain and frees the places, also while other slots work; given as `--take`, it is applied again each time the batch cannot go on, until the batch has no slot left. It is kept with the batch, so the program service applies it after a restart too, without anyone asking again. `seatd abandon BATCH SLOT RUN` closes one uncertain slot; when it cannot, it says whether the slot is not uncertain, is held by another run (with the command for that run), or has tools that are not confirmed stopped (`seatd take BATCH` stops them). A batch that has reached its target finishes, and lists the slots that still hold a place under `held`. `seatd inspect BATCH` shows `held` and `waitingOn`.

A service's `capacity` limits concurrent work. Its `queue` does not limit batch size. Seatd stores every slot and gives free places to waiting batches in turn, even after a restart. A service must have capacity, and open batches must agree on its revision, capacity and queue.

When all places are taken, `seatd show BATCH` and `seatd inspect BATCH` report `waitsFor` on each waiting slot: the `service` and the number of slots `ahead` of it across all batches. The batch reports the same for its next slot, plus the number of its own waiting `slots`.

After verifying cleanup of a quarantined workspace by hand, the host can run `seatd reset-workspace ABSOLUTE_PATH`. This clears the quarantine, not the files. Active locks cannot be reset.

Program commands such as `run`, `show` and `reconcile` print the result directly as JSON, not an envelope. They use the selected root’s program socket, normally `<root>/seatd.sock`. Use `seatd reconcile ID RECEIPT` to supply a program receipt; `seatd answer` answers a seat’s tool question. The `seatd workflow` compatibility commands and `--spec` spelling still work.

With `--json` placed before the command, an ordinary invocation prints one envelope line:

```json
{"ok":true,"command":"declare","result":{"seat":"worker-1","updated":false}}
```

```json
{"ok":false,"command":"declare","error":"DECLARATION_EXISTS","reason":"declaration already exists: worker-1"}
```

- `command` is the known command name, or `null` if none could be identified. `seat` launches report
  `"command":"start"`.
- `error` is the daemon's error code (`UNKNOWN_SEAT`, `SPAWN_FAILED`, `BACKEND_DENIED`, `PRINCIPAL_DENIED`,
  `MALFORMED`, `DECLARATION_EXISTS`) or a CLI code. Examples: `USAGE`, `NO_ROOT`, `NO_TOKEN`, `TOKEN_UNREADABLE`,
  `NAME_CONFLICT`, `UNREACHABLE`, `DAEMON_LOST`, `QUIESCED`, `UNSUPPORTED`, `PROTOCOL`, `REFUSED`, `UNCERTAIN`, `WAIT_TIMEOUT`, `DELIVERY_FAILED`, `DELIVERY_UNVERIFIABLE`,
  `DELIVERY_UNSETTLED`, `DOCTOR_FAILED`, `LEGACY_START_FAILED`, `LEGACY_FAILED`, and the named `resolve` and inbox
  refusals. The list is not exhaustive: read the code first and the `reason` for detail.
- An `UNKNOWN_SEAT` refusal of a seat the daemon has forgotten after it ended says how in its `reason` sentence and in
  optional fields beside it: `exitCode` (the program's exit code), `signal` (the signal that ended it), `end` (`natural`,
  `signaled`, `killed`, `spawnFailed`, `daemonShutdown` or `faultTruncated`) and `endedAt` (milliseconds since the
  epoch). Each is present only when the daemon recorded it, so a killed seat has `end` and no `exitCode`. A program
  that does not read them sees the refusal as before. `spawnFailed` means the program ended inside the launch window:
  it may have run and printed, so do not read it as "never started", and read `exitCode` for its code. In the CLI's
  `--json` refusal, `exitCode` is the seat program's exit code, while the CLI's own exit status is 3 or 4.
- A refusal can still carry `result` (for example `doctor`'s checks, the row of a failed delivery, or the detail of a
  `resolve` refusal).
- A refusal with a known next step adds `"hint"`: `NO_TOKEN` and `UNREACHABLE` name the start order (`seatd-holder`,
  then `seatd-daemon`) and `seatd doctor`. On a Mac whose launch agents are not in `~/Library/LaunchAgents`, the hint
  says the service is not installed and points at the install steps instead of naming them. A `USAGE` refusal for an unknown command adds `"suggestion"`.
- Parsed `workspace` and `inbox` actions add `"action"` (for example `"action":"send"`); family-level usage errors may
  omit it.
- `result` keys are the daemon's wire names. Some unset fields are `null`; others are omitted.
- `subscribe` is a stream: one envelope, then one bare event line per event, and it can end with
  an error envelope.
- `recover` can print `"ok":true` and still exit 4 when any seat failed.

## Lifecycle

seatd has two ways to start a program:

- **Declared seats** (`seat`, `declare` + `start`): the launch is stored durably, so the seat can be restarted and
  recovered after a reboot. Resuming a conversation requires profile support and either a known session ID or a configured ID-less continuation.
- **Literal launches** (`spawn`): one-off launches from a JSON request, for programs that start seats themselves.

### seat: launch any command

```
seat [OPTIONS] [--] PROGRAM [ARGS...]
```

| Option | Default | Meaning |
|---|---|---|
| `--name`, `-n`, `-s NAME` | generated | Seat name. |
| `--work-dir`, `-C DIR` | current directory | Working directory. |
| `--group`, `-g GROUP` | keep stored, otherwise none | Resource group. |
| `--work`, `-w LABEL` | keep stored, otherwise none | Work label shown in `list`. |
| `--model`, `-m MODEL` | keep for the same provider, otherwise none | Model, for programs whose profile uses one. |
| `--effort EFFORT` | keep stored, otherwise `high` | Thinking effort, passed to a program whose profile [takes one](harness-profiles.md#launch-and-protocol-fields). `claude` does, so a Claude seat runs at `high` unless told otherwise. |
| `--env`, `-e KEY=VALUE` | caller's environment | Repeatable; see [Environment for declared seats](#environment-for-declared-seats). |
| `--detach`, `-d` | attach on a TTY | Start without attaching. |
| `--read-only` | off | Attach as a watcher (requires attaching). |
| `--json` | off | Print the launch envelope; implies detach. |
| `--root PATH` | discovered | Daemon root. |
| `--remote DEST` | none | Launch on another host over SSH. |
| `-h`, `--help` | | Help. |

Put `seat` options before `PROGRAM`; everything after `PROGRAM` is its own argv. Local long value options accept
`=`. For SSH, put `--remote DEST` first and give the other option values as separate words.

```sh
seat htop                                   # attach to a new seat running htop
seat --name api-server --detach bun run dev # start detached under a chosen name
seat -C /path/to/project claude             # agent session in a project folder
seat ./scripts/build.sh --release           # relative paths resolve against the work dir
```

- `seat` is a durable launch: it runs `seatd start NAME --provider PROGRAM --work-dir DIR ... -- ARGS...`, so the seat
  can later be `stop`ped, `start`ed, `restart`ed and `recover`ed.
- **Naming.** Without `--name`, the name is built from the repository (or folder) name, the branch basename when
  there is one, and the program basename; empty and duplicate parts are omitted. A numeric suffix (`-2`, `-3`, ...)
  is added when the name is in use on the roster. This reads the roster; it is not an atomic reservation.
- **Attach.** On a TTY `seat` attaches after starting; with non-TTY stdin, `--detach` or `--json` it does not.
- Programs on `PATH`, absolute paths and paths relative to the working directory all work without any profile
  (with the default execution policy; `SEATD_EXEC_POLICY=profiles` restricts lookup).
- The `seat` parser prints text usage and exits 2; argument errors reported by `seatd start` can also emit a JSON
  envelope.

### declare

```
seatd declare SEAT --provider PROGRAM [--work-dir DIR] [--model MODEL] [--effort EFFORT]
              [--harness-session ID] [--endpoint URL] [--group GROUP] [--work LABEL | --clear-work]
              [--env KEY=VALUE]... [--if-absent] [-- ARGS...]
```

Stores or updates a durable declaration. It does **not** launch anything.

| Option | Default | Meaning |
|---|---|---|
| `--provider PROGRAM` | required | The program: a name on `PATH`, an absolute path, a path relative to the seat's working directory, or a profiled harness such as `claude` or `codex`. `SEATD_EXEC_POLICY=profiles` restricts lookup. |
| `--work-dir DIR` | current directory | Working directory; relative paths resolve against the current directory. |
| `--model MODEL` | keep for the same provider, otherwise none | Stored model. The program's profile decides whether and how it reaches argv. |
| `--effort EFFORT` | keep stored, otherwise `high` | Stored thinking effort. Each launch passes it to a program whose profile [takes one](harness-profiles.md#launch-and-protocol-fields), as `claude --effort high`; an `--effort` in `ARGS` before a `--` wins. Other programs never receive it. |
| `--harness-session ID` | keep for the same provider, otherwise none | The conversation identity to store for later `resume`. Not a launch request. |
| `--endpoint URL` | keep for the same provider, otherwise none | Only for profiles that support an endpoint: a loopback `http(s)://localhost\|127.0.0.1\|[::1]:PORT` URL with an explicit port, or `unix:/absolute/path`. |
| `--group GROUP` | keep stored | Resource group. |
| `--work LABEL` | keep stored | Work label: 1–64 characters of lowercase letters, digits and `._/-`, starting with a letter or digit. |
| `--clear-work` | | Remove the work label. Not with `--work`. |
| `--env KEY=VALUE` | caller's environment | Repeatable. |
| `--if-absent` | off | Create only; see below. |
| `-- ARGS...` | keep stored | Program arguments, stored as argv. |

Changing `--provider` drops the old provider-specific fields (model, argv, session, endpoint) and keeps shared ones
(effort, env, group, work label).

**Create without touching an existing seat.** `--if-absent` creates the declaration only when no stored declaration,
live seat or in-flight launch already holds the name. On conflict nothing is updated or started, and the command
refuses with `DECLARATION_EXISTS` (exit 4) — including for stopped or never-started declarations that do not appear in
`seatd list`. A tool generating names can retry with another name on exactly that error; an explicit user-chosen name
should be reported, not silently renamed. The client checks the daemon's `declare-if-absent` capability before sending,
so an older daemon can never treat the request as an update. The declaration persists if a later `start` fails.

JSON result: `{"seat":"worker-1","updated":false}` (`updated` is `true` if a declaration already existed, even if its fields were unchanged).

#### Environment for declared seats

`declare`, `start` and `seat` accept repeated `--env KEY=VALUE`:

- Names match `[A-Za-z_][A-Za-z0-9_]*`. The value is everything after the first `=` — spaces, more `=` signs and empty
  strings are kept literally; there is no shell expansion. A repeated name keeps its last value.
- **With at least one `--env`, only those assignments are forwarded.** Without any, the CLI forwards your current
  exports.
- Supplied names merge into the stored environment; omitted names keep their stored value (they are not unset).

```sh
seatd declare worker-1 --provider claude --work-dir "$PWD" \
  --env "CLAUDE_CONFIG_DIR=$HOME/.claude-work" --env "PATH=$PATH"
seatd start worker-1 --env "PATH=$PATH" --attach
```

Pass `--env` on every later `declare` or `start` when a seat must keep specific settings: a command without it
forwards that command's exports again and can overwrite stored `HOME`, `PATH` or configuration-directory variables,
including the values used by later recovery. In explicit mode your shell's `PATH` is not copied: an omitted `PATH`
keeps the stored value or falls back to the daemon's search path. `SEATD_SEAT_PATH`, when set on the daemon, overrides
both executable lookup and the child's `PATH`. The daemon still applies its own environment policy (it strips `LD_*`, `DYLD_*` and
`BASH_FUNC_*` by default) and always controls seat identity variables. Don't put secrets in command-line values on a
shared machine: argv can be visible to other processes.

### undeclare

```
seatd undeclare SEAT
```

Removes the stored declaration (also forgets a retained exited row). A running process keeps running.
JSON result: `{"seat":"worker-1","removed":true}`.

### start

```
seatd start SEAT [--provider PROGRAM] [--work-dir DIR] [--model MODEL] [--effort EFFORT]
            [--group GROUP] [--work LABEL | --clear-work] [--session ID] [--env KEY=VALUE]...
            [--attach [--raw] [--safe] [--read-only]] [-- ARGS...]
```

Starts a seat fresh from its declaration, applying any fields given here first. `start` does not add resume
arguments.

- A new name needs **both** `--provider` and `--work-dir` (there is no default working directory for `start`).
- If the previous seat is already stopping, the next start waits for it to exit. Supplied fields are
  saved before the launch, so they persist even if the launch fails. A `stop` or `kill` sent while the start waits
  ends it: nothing is started, and its caller hears that the seat was stopped. Disconnecting ends the wait too.
- A non-blank `--session` is validated and then ignored, with a warning on success; use
  [`resume`](#resume-and-restart). Program session flags you pass after `--` still apply.
- `--attach` attaches after a successful start; `--raw`, `--safe` and `--read-only` are only valid with it (see
  [seatd attach](#seatd-attach)). `--json` cannot be combined with `--attach`.

JSON result (also for `resume` and `restart`):

```json
{"ok":true,"command":"start","result":{"seat":"worker-1","pid":48213,"wakeSent":false,"warnings":[],"episode":"seat_12"}}
```

The seat's own token is never included. `episode` names the run this start began, the id
[`result --episode`](#result) reads; a daemon without the `seat-done` capability sends none.

### stop

```
seatd stop SEAT [--episode-label LABEL]
```

Terminates the seat's process. The declaration survives, so `seatd start SEAT` brings it back. `stop` can return
before the process has exited; a `start`, `resume`, `restart`, `respawn` or `spawn` of the same name
waits for that exit. A slow exit alone does not expire the launch. If the process group is stuck after
seatd's cleanup attempts, ordinary starts can still end with `NOT_ENDED` after 20 seconds.
A later `stop` also cancels a waiting launch.

- `--episode-label` returns `{"killed":false}` if the current generation differs or the seat is absent. A daemon that
  cannot honor the guard refuses.
- A seat whose program is the daemon itself is refused: stop the daemon instead.
- When no seat has the name, `stop` cancels the program run that has it. If the runs cannot be read, it says so and
  exits 4.
- If the daemon restarts mid-command, `stop` reconnects and retries for up to 60 seconds. If an unguarded stop loses
  its reply and the retry finds the seat unknown, the result is `{"killed":true,"confirmed":false}`.

JSON result: `{"killed":true}`.

### done

```
seatd done (TEXT... | - | --result-file PATH) [--work-id ID]
```

Run inside a seat: records the seat's final result and ends its own run. It names no seat; the seat's own
`SEATD_SEAT_TOKEN` does, so it acts only on the run that token was minted for. Whoever holds that token may say it:
the launcher that received the token from `start` or `spawn` can end the run as the seat can. The declaration stays, so
`seatd start` and `seatd resume` still work, and the run's capacity slot (`SEATD_MAX_SEATS`) is free once it has
stopped, with no owner cleanup.

- The result is the words joined with spaces, standard input with a lone `-`, or the file `--result-file` names.
  Standard input is read only for `-`, so a bare `done` run from a tool call whose input is an open pipe does not
  wait on it: no words, no `-` and no `--result-file` is a usage error. Words and `--result-file` together are a usage
  error. Blank text is a usage error, as is a result over 65,536 UTF-8 bytes after JSON escaping, excluding quotes
  (exit 2, nothing sent).
- Order: seatd records the result durably first, replies, then stops the run as `stop` does, once the caller hangs up
  or two seconds after the reply, whichever comes first. The seat's children end with it. Printing the receipt is the
  command's last act. If the daemon ends after the record and before the stop, the daemon that takes the run over
  from the terminal holder stops it at its start, and no recovery after a drain or a reboot restarts a seat whose
  latest run recorded its Done. If the stop fails while the run is still live, the seat stays closing: it refuses
  messages until it says `done` again, which schedules the stop again, or its owner stops it.
- A second `done` from the same run returns the first receipt with `"repeated":true` and records nothing new.
- `--work-id ID` names the work this result answers. When the run's current work was set by
  [`sendMessage --work-id`](#sendmessage-and-deliverystatus), `done` must name the same id; the id is stored with the
  result. The latest input accepted for the run, from any path, defines its current work: a `sendMessage` without a
  work id, an inbox turn, a `submit`, or a `submit-draft` that presses Enter clears it, and `done` must then name
  none. A `done` that still names the cleared work is refused `work-superseded`; once that later input is delivered,
  a plain `done` is accepted. Up to 256 bytes, counted like the result.
- seatd never ends a seat for being idle; only the seat's own `done`, `stop` or its program's exit does.

Refusals change nothing, the run keeps running, and the reason is the start of the message:

| Reason | Exit | When |
|---|---|---|
| no seat identity | 4 | The environment has no `SEATD_SEAT_TOKEN` (an isolated seat has none). The CLI says so without connecting. |
| `not-a-seat` | 4 | The connection is the host, a role or an attach token. |
| `not-running` | 4 | The token's run is no longer the seat's live run (a token from before a restart is refused earlier, at the handshake). |
| `pipe-seat` | 4 | A [pipe seat](#pipe-seats-seatd-pipe): its input passes through its caller, which seatd cannot see. |
| `isolated-seat` | 4 | An isolated seat. |
| `work-mismatch` | 4 | The run's current work id differs from `--work-id`, or one is set and `--work-id` is missing. |
| `work-superseded` | 4 | `--work-id` names the work the run had until a later input without a work id (a message, an inbox turn or a turn submitted at the terminal) was accepted and cleared it. Say `done` without `--work-id` once that input is delivered. |
| `undelivered-work` | 4 | Messages to the run are queued, typed but not yet confirmed, or inbox turns are not yet taken; the reason counts each. A typed message that carried the same work id as this `done --work-id` is the work being finished and does not count; one still queued always does. |

The latest refusal shows on [`result`](#result) as `lastRefusal`, and the daemon's journal records each `done` as
`seat_done` and each refusal as `seat_done_refused`.

JSON result: `{"seat":"worker-1","episode":"seat_12","doneAt":1760000000000,"workId":"task-42","repeated":false}`
(`workId` only when one was given). `seat` is the name the seat is called by now, which reads the run with
[`result`](#result) once it has ended, also when the seat was renamed while it ran.

```sh
seatd done "all tests pass; the fix is on branch fix-login"
seatd done --result-file report.md --work-id task-42
```

### resume and restart

```
seatd resume SEAT [--session ID]
seatd restart SEAT [--session ID]
```

Both need a declaration. An explicit `--session` takes precedence. Otherwise, `restart` may first refresh the stored
session from the running process if the profile requests it. Both then use the stored session, falling back to the
session named in the declared arguments. The program's profile removes old session arguments and adds its own
resume arguments after the declared options, before any `--`, without rewriting the stored argv.

- **`resume`** refuses a live seat. **It does not duplicate a live conversation:** when a concrete session is selected
  and the program's profile describes a session registry, `resume` checks it before launching. A live holder of that
  conversation is refused with `SPAWN_FAILED` and a reason naming its PID; the holder and the declaration are left
  alone. A record for a dead process does not block. The shipped Claude profile searches `~/.claude*/sessions`; other
  programs describe theirs through the reloadable `sessionRegistry` profile field (see
  [harness-profiles.md](harness-profiles.md)). This is an admission-time check, not a global lock.
- **`restart`** plans the launch, stops a live seat, then starts it with resume arguments. It does not perform
  `resume`'s registry check. For a program without resume support, `restart` without `--session` is a fresh launch.

### recover

```
seatd recover
```

Tries fresh launches for declarations that aren't live. JSON result:

```json
{"ok":true,"command":"recover","result":{"recovered":[{"seat":"build","pid":5120,"wakeSent":false}],"failed":[{"seat":"worker-2","reason":"..."}]}}
```

Exit 4 when `failed` is non-empty, even though `ok` is `true`. A recovered row carries `warnings`, as `start`'s
result does, only when its start warned: `sessionNotRecordedWarning` means the seat runs but its declaration still
names the session it ran before, so a later `resume` continues that one.

### rename

```
seatd rename SEAT TO
```

Changes the display name. A running process keeps its launch identity (`launchedAs` in `list`), and that name still
reaches the seat while the process runs. On exit, the daemon
moves the declaration to the new name unless another declaration already holds that name; in that case it keeps the
old declaration and logs a warning. A declaration with no tracked seat moves immediately, and so does that of a seat that ended and is
still listed, whose old row then goes from `list`. A seat that is still starting is renamed once it runs. `sessionNamed` is `true` only if naming the
program's session succeeded. JSON result: `{"seat":"...","from":"...","launchedAs":"...","sessionNamed":true}`.

A running [pipe seat](#pipe-seats-seatd-pipe) is renamed the same way (daemons whose `hello` lists
`pipe-seat-rename`). Its launcher keeps registering under its launch name, and the seat keeps the new name when the
launcher connects again, including while seatd is stopping, or registers the same process with a restarted daemon;
launchers of every version do. Its session belongs to its caller, so `sessionNamed` is `false`, and a name the caller
gives that session does not rename the seat. A new process launched under the old name starts without the new name,
and a daemon that starts after the process ended forgets the rename.

A name another seat holds or answers to, or a declaration holds, is refused `DECLARATION_EXISTS`; a name no seat may
have, `MALFORMED`; an unknown seat, `UNKNOWN_SEAT` (exit 3). Every other refusal exits 4, and a refused rename changes
nothing. A daemon without `pipe-seat-rename` refuses a pipe seat with `BACKEND_DENIED`.

### resize

```
seatd resize SEAT COLSxROWS
```

Resizes the seat's real PTY and screen (every viewer sees it, and the program redraws). Separate decimal dimensions
with lowercase `x`: 2–1000 columns, 1–500 rows, and at most 200,000 cells. Example: `seatd resize worker-1 200x60`. JSON result: `{"seat":"worker-1","cols":200,"rows":60}`.

### spawn and respawn (JSON)

```
seatd spawn [--kind interactive|worker] [--ephemeral] [--tag KEY=VALUE]... < request.json
seatd respawn < request.json
```

Both read exactly one JSON object from standard input. `respawn` takes no other arguments; `spawn` accepts optional
classification flags that overlay the JSON object (`--kind` overrides `kind`, `--ephemeral` sets `ephemeral: true`,
and repeated `--tag` entries merge over `tags`, with later values winning). Invalid JSON, a non-object, or invalid
classification flags exit 2; fields the daemon refuses as malformed exit 4.

**spawn** fields:

| Field | Meaning |
|---|---|
| `seat` | Seat name (required). |
| `argv` | Non-empty literal argv; takes precedence over `provider` / `extraArgs`. |
| `provider`, `extraArgs` | Older form: program plus arguments. |
| `workDir` | Working directory (default `.` on the daemon side; pass an absolute path). |
| `env`, `unsetEnv` | Environment to set; up to 64 names to remove. |
| `model`, `episodeLabel`, `labels` | Metadata. |
| `kind`, `ephemeral`, `tags` | Classification metadata (requires `seat-classification`): `kind` is `"interactive"` (default) or `"worker"`; `ephemeral` is a boolean (default `false`); `tags` is up to 16 string entries with keys matching `[A-Za-z0-9._:/-]{1,64}`, values of 1–128 Unicode code points with no control characters or lone surrogates, and at most 256 UTF-8 bytes after `JSON.stringify(tags)` (including escaping) so a full `list` roster stays within the 256 KiB wire frame limit. |
| `group`, `limits`, `work` | Group placement, per-seat caps (for example `{"memoryMax":"2G"}`), work label. |
| `cols`, `rows` | Initial grid size; supply both or neither. |
| `remainOnExit` | Keep the ended seat and its final screen. |
| `outputLog`, `outputLogMaxBytes` | Absolute append-only log file, outside the daemon's root folder; optional byte bound (non-negative, requires `outputLog`). |
| `detached` | Accepted for compatibility; it changes nothing. A seat never depends on the connection that spawned it: it ends when its program ends or someone stops it. After that connection closes the seat stays listed and its episode open, and the next daemon takes it over where a terminal holder keeps the seats; without one a daemon restart ends them, as it ends every terminal seat. The CLI sends `true` unless you set it. |

**respawn** takes `seat` and optionally a replacement `argv`, `workDir`, `env` (replaces, not merges) and the shared
options (`cols`, `rows`, `unsetEnv`, `remainOnExit`, `outputLog`, `outputLogMaxBytes`, `detached`). When the prior
launch request is available, omitted settings keep their prior values, except that the old episode label is dropped
and the CLI defaults `detached`, which changes nothing, to `true`. If it is unavailable, supply `argv` and the settings you need. Pipe seats
cannot be respawned.

After a restart seatd may not know yet how many seats of the last daemon still run. A launch waits for that count
until the caller goes, a `stop` of that seat, or the daemon stops.

A launch at the seat ceiling (`SEATD_MAX_SEATS`) is refused, exit 4, with `BACKEND_DENIED` and a reason that begins
`SEAT_CAPACITY_EXHAUSTED:` and counts the slots taken. A program reads that prefix to tell the ceiling from any other
refusal, then waits for a slot with [`wait --capacity`](#wait) rather than retrying on a timer:

```json
{"ok":false,"command":"spawn","error":"BACKEND_DENIED","reason":"SEAT_CAPACITY_EXHAUSTED: 1/1 seats occupied (1 live, 0 exited-with-pending-scope)"}
```

```sh
printf '%s\n' '{"seat":"job-1","argv":["/usr/bin/printf","%s\\n","literal; text"],"remainOnExit":true}' | seatd --json spawn
printf '%s\n' '{"seat":"job-1","argv":["/usr/bin/printf","replacement\\n"]}' | seatd --json respawn
printf '%s\n' '{"seat":"batch-1","argv":["sleep","600"],"group":"batch-nightly","limits":{"memoryMax":"2G"}}' | seatd --json spawn
```

JSON result: `{"seat":"job-1","pid":51234,"episode":"seat_12"}` — never the seat's token. `episode` names the run
the launch began (absent from a daemon without `seat-done`). The `;` in the first example is plain data:
there is no shell.

### bypassOnFirstLaunch

```
seatd bypassOnFirstLaunch SESSION_ID
```

Records a one-shot request for the next matching [pipe-seat](#pipe-seats-seatd-pipe) launch of that session. The
matching pipe launcher appends the profile's `bypassArgs` or, if absent, its built-in
`--permission-mode bypassPermissions` fallback. The request expires after 10 minutes or on daemon restart.

### isolate

```text
seatd isolate launch NAME --mode ephemeral [--env KEY=VALUE]... [OPTIONS] -- PROGRAM ARG...
seatd isolate launch NAME --mode openshell --profile NAME [OPTIONS] -- PROGRAM ARG...
seatd isolate status [NAME | --resource ID] [--json]
seatd isolate reconcile [--resource ID] [--json]
```

Local host only, no SSH or seat/role/attach credentials. An older daemon without `isolated-seats-v1`
is refused (exit 4). Launch is detached and accepts `--cols N --rows N`, `--remain-on-exit`, `--label TEXT`
and `--json`. Arguments after the separator are literal. Use ordinary attach, write, resize, rename and
stop. No persistent declaration, automatic restart or native fallback. The reply names the PID and
immutable resource ID. Status shows up to 64 recent generations, including old uses of a name;
query by ID for an exact answer. Reconcile retries verified cleanup of non-live resources. Check the
returned states: pending, failed or quarantined does **not** mean deleted.

Use a fresh launch for each episode. An isolated seat blocks `declare`, `start`, `resume` and `restart`
on its name and blocks daemon-wide `recover` while starting, running, stopping, awaiting scope
confirmation, stuck or retaining its screen. After a natural exit settles, the name is immediately
reusable unless you requested `--remain-on-exit`. Use `stop NAME` to release a retained screen.
`respawn` refuses isolated seats, including retained screens. Name reuse does not prove cleanup:
check the original resource ID. Disposal never resets or satisfies an `attempt-leases-v1` lease.

Ephemeral is for trusted programs only. Home and work directories start empty under
`<root>/isolated/ephemeral/<resourceId>`. PATH is the configured seat path or
`/usr/local/bin:/usr/bin:/bin`. No inherited login exports, agent sockets, project copy or seat token.
Do not use it as a sandbox: same-UID filesystem and network access remain.

#### OpenShell operator configuration

Disabled by default. Provision the NVIDIA OpenShell v0.1.12 CLI, authenticated gateway, dedicated
workspace and image separately. Protect `<root>/isolation.json` (or absolute `SEATD_ISOLATION_CONFIG`)
and all files it names. For `image`, use an OCI reference with an explicit `:tag` or `@sha256:`
followed by 64 lowercase hexadecimal digits. Untagged names, local paths and rootfs archives
are not accepted. Example (replace paths and selectors):

```json
{
  "version": 1,
  "openshell": {
    "isEnabled": true,
    "executable": "/opt/openshell/bin/openshell",
    "configDir": "/var/lib/isolated/xdg",
    "supportedPlatforms": ["linux-x64"],
    "profiles": {
      "locked": {
        "gateway": "private",
        "workspace": "trials",
        "image": "registry.example.org/team/workload:fixed",
        "policy": "/etc/isolated/locked.yaml",
        "provisionTimeoutSeconds": 90,
        "teardownTimeoutSeconds": 30
      }
    }
  }
}
```

`configDir` is optional and sets XDG_CONFIG_HOME, not a gateway endpoint. Supported host selectors
are linux-x64, linux-arm64 and darwin-arm64. Use regular operator files, not symlinks or files writable
by group/others. Timeouts are integer seconds (1–3600). Supply a version 1 policy with
`landlock.compatibility: hard_requirement`, explicit `filesystem_policy.include_workdir: false`,
only required absolute read-only and read-write paths (no writable root), empty `network_policies: {}`
and no network middleware. Lint it against your image and gateway. No host mounts, providers, uploads,
caller environment, control flags or shell hooks are accepted. Use SIGHUP to reload for future launches;
an invalid snapshot is rejected, not substituted for the previous one. Preserve old gateway contexts
for teardown. See [the ownership assumptions](../SECURITY.md#disposable-seats-and-trust).

A successful delete request is not proof of removal. During `Deleting`, seatd polls even if
`driver_operation_pending` is true, up to `teardownTimeoutSeconds`. Only authenticated confirmation
that the sandbox is absent completes deletion. A timeout, cleanup error or pending operation in
another phase leaves the resource quarantined.

#### Opt-in real OpenShell v0.1.12 smoke test

Only with explicit operator approval, use a disposable daemon root and a dedicated test gateway and
workspace, never production. Check the exact binary version, authenticated `status -o json`, healthy
`gateway info -o json` and `policy lint` first. Confirm no other writer can use the managed namespace.

1. Run `seatd isolate launch trial --mode openshell --profile locked --remain-on-exit -- /bin/sh`.
   Record the ID. Check `seatd isolate status trial --json` for Ready and confirmed admission, and
   independently compare the gateway's object ID, workspace and both seatd labels.
2. Attach and exercise literal input and resize. Verify policy denials and no host credentials inside.
   With an independent holder, restart only the test daemon and check the same process and object survive.
3. Exit with a distinctive code, verify it through seatInfo, then wait for reclaimed and confirm
   `sandbox get` returns authenticated NotFound. Repeat with stop during creation. Investigate any
   quarantine before retrying by ID. Do not bulk-delete. Stop the test daemon and holder when finished.

The automated suite uses a control-binary double. It cannot certify real gateway enforcement or
the installed CLI's diagnostics; ambiguous responses deliberately fail closed.

## Inspection

### list

```
seatd list [--by LEVELS] [--kind interactive|worker] [--exclude-ephemeral]
```

The roster: live seats, plus exited seats the daemon still tracks. Human output groups seats by `--by` (default
`repo,work`): one or two of `repo`, `work`, `group`, outer first, comma-separated, or `none` for a flat list. "work"
is the seat's work label, otherwise the git branch or short detached commit when known.

`--kind interactive|worker` and `--exclude-ephemeral` filter the roster on the client side so `list` stays Wire
Protocol 1 compatible (rows from older daemons that omit classification fields default to `"interactive"` and `false`,
and unknown fields from newer daemons pass through untouched in `--json`).

`--json` prints the daemon's list reply (filtered when `--kind` or `--exclude-ephemeral` is given):

```json
{"ok":true,"command":"list","result":{"seats":[{"seat":"api-server","pid":40211,"exited":false,"workDir":"/path/to/project","activity":"working","assessedActivity":"working","work":"checkout","kind":"interactive","ephemeral":false,"tags":{}}]}}
```

The reply also carries `programs`, the ids of the program runs, when there are any, or `programsUnavailable` with the
reason when the daemon would not list them, as it does not for a seat launched into a realm. Human output prints that
reason on stderr.

Row fields include `seat`, `pid`, `episodeLabel`, `exited`, `exitCode`, `signal`, `workDir`, `group`, `activity`,
`assessedActivity`, `work`, `io` (`"pipe"` for pipe seats), `launchedAs`, `inbox`, `hostSession`, `requester`, `id`,
`kind`, `ephemeral`, `tags` and `changedScope`; absent fields were not reported by the daemon. Oversized `list`
rosters may omit default classification fields (`kind: "interactive"`, `ephemeral: false`, empty `tags`) on the wire
to stay within `MAX_FRAME_BYTES` (256 KiB).

`changedScope` is only ever `true`, and `status` and `seatInfo` carry it too: the seat's program moved out of the
seat's own scope into another one, as `systemd-run --user --scope` moves the program it becomes. The seat runs on, and
human output and the browser page of [`seatd-web`](#seatd-web) add "changed scope" to its state. The seat's caps no longer hold the program, and `seatUsage` has no
figures for it. `seatd stop` still ends the program, unless it has become another user's, as one `pkexec` starts: the
seat then keeps its name and its slot until the program ends.

### top

```
seatd top [--by LEVELS] [--interval SECONDS]
```

A full-screen live roster (needs a TTY; no `--json`). Refresh every 2 s by default (minimum 0.5).

| Key | Action |
|---|---|
| `↑`/`↓`, `j`/`k` | Move selection |
| `Enter` | View the selected seat read-only |
| `s` | Status panel |
| `/` | Filter (Enter applies the filter; Escape clears it) |
| `g` | Cycle grouping: repo/work, repo, work, group, flat |
| `?` | Key help |
| `Escape` | Clear filter or close panel |
| `q` | Quit (outside filter editing) |
| `Ctrl-C` | Quit (also while editing a filter) |

### status

In `--json`, both a `status` result and each live `list` row can include `lastOutputAt` (epoch milliseconds)
and `silenceMs` (elapsed milliseconds). Before the first output, only `silenceMs` is available, measured from
screen opening or process start. These top-level fields are absent after exit and on older daemons.
Silence measures output, not progress: a working process can be quiet.

```
seatd status SEAT
```

Seat status summary, each part naming its source:

```json
{"ok":true,"command":"status","result":{
  "seat":"worker-1",
  "process":{"pid":48213,"hasExited":false,"exitCode":null,"signal":null},"processSource":"process",
  "screen":{"hash":"9f2c"},"screenSource":"screen",
  "episode":null,"episodeSource":"none",
  "declaration":{"provider":"claude","workDir":"/path/to/project","model":null,"effort":"high"},"declarationSource":"declaration",
  "lastAssistant":{"text":"All tests pass.","source":"transcript"},
  "activity":{"state":"idle","source":"profile","observedAt":1795500000000,"lastOutputAt":1795499999000,"evidence":{"state":"idle","reason":"The configured transcript records a completed or waiting turn.","coverage":"scope","sampledAt":1795500000000,"processCount":1,"cpuDeltaTicks":0,"terminalInputCount":1,"uncertainties":[]}},
  "work":null,
  "launch":{"argv":["claude"],"isArgvCut":false,"workDir":"/path/to/project","requester":"host","startedAt":1795499900000}}}
```

(Shown wrapped; the real output is one line.) `activity.state` is `working`, `idle`, `waiting` or `dead`, with its
source (`process`, `profile` or `output`) and, when available, `evidence`. An unknown assessment is reported as
`working` for compatibility, with `unknown` retained in `activity.evidence.state`. Timestamps are milliseconds since
the epoch. `lastAssistant` is the latest assistant text from the transcript, the last non-blank screen line, or a
placeholder; its `source` is `transcript`, `screen` or `none`. Program profiles improve activity detection; see [harness-profiles.md](harness-profiles.md).
`screen` gains `"isIncomplete":true` while output the terminal produced is missing from the screen (a flood the holder
dropped, a replay that was cut or failed, or a screen reset because its parser rejected a chunk): the hash,
`readScreen` and the last screen line may not match what the program drew until a whole replay rebuilds it. A daemon
restart does that when the holder still holds the missed output. After a rejected chunk it usually does not: the
holder's replay still holds that chunk, the parser rejects it again, and the screen comes back blank and incomplete
until the program redraws, and stays marked incomplete after that. `capture` sets its `isTruncated` for this condition
too, as well as when it clips the requested output.

`pressure` follows `launch` only when something in it is set, so a quiet seat's reply is unchanged. It says whether
the seat is under pressure now and whether its run lost input or output, without reading the terminal or the log:

```json
"pressure":{"inputBlocked":"holderBacklogged","inputRefused":{"holderBacklogged":3,"holderLost":1},"outputGaps":1}
```

- `inputBlocked`: a keystroke written now would be refused, and why. It answers for a keystroke only: while the
  holder's queue is near its limit, larger input can be refused when this is absent. `holderBacklogged` (the holder
  is not reading the input already queued for it) and `holderUnreachable` (no connection to the holder) clear by
  themselves: wait, then send again. `holderDetached` (this daemon's connection to the holder is ending, as it stops
  or hands over) clears only once the next daemon takes the seat over. Nothing refused this way was typed.
- `inputRefused`: input written to the seat (keys, submits, messages, attach input) that its terminal refused during
  this run, counted by reason. Every reason but `holderLost` means none of that write's bytes were typed;
  `holderLost` means the connection failed while they were being handed over, so part may be typed: read the screen
  before sending again. A request that writes more than once, such as a submit, says in its own refusal whether its
  earlier writes were taken. The count includes keys queued behind a submit whose caller was told they were taken.
  The terminal's replies to the program's own queries are not counted.
- `outputGaps`: how often output never reached the daemon, for either of two reasons:
  - the holder dropped this seat's unread output because the daemon fell behind a flooding terminal (at most once per
    connection to the holder). Observers and attach clients never saw those bytes. The screen is missing them too
    while `screen.isIncomplete` is set, and a daemon restart rebuilds it from the holder's replay if that replay still
    holds them;
  - a daemon taking the seat over, after a restart, found the holder's replay cut: more output arrived since the last
    checkpoint than the holder keeps, as when a seat floods while the daemon is down. The dropped output is gone, so
    no restart rebuilds it, and the screen reads `isIncomplete`.

Each member is left out when it is zero or empty. The counts start from zero with each new run of the seat, and are
kept in the daemon's memory, so a daemon that takes over a running seat after a restart starts them from zero
too, except `outputGaps`, which starts at 1 when that takeover finds the replay cut.
`seatd status` shows the section as a `pressure` row, as a warning, only when the daemon sent it; `--json` prints it
as sent. Classification fields (`kind`, `ephemeral`, `tags`) follow `launch` (and precede `pressure` when `pressure`
is set) in `--json`; human output displays them only when non-default (`kind` other than `interactive`, `ephemeral:
true`, or non-empty `tags`).

### seatInfo

```
seatd seatInfo SEAT
```

The process, the foreground program, current viewers, whether the final screen is retained, and the seat's
classification (`kind`, `ephemeral`, `tags` in `--json`; shown in human output only when non-default).

### readScreen and readStyledScreen

```
seatd readScreen SEAT [--since HASH]
seatd readStyledScreen SEAT
```

`readScreen` returns the visible screen as plain text: `{"frame":"...","hash":"..."}`. With `--since HASH` and an
unchanged screen it returns `{"unchanged":true,"hash":"..."}` — cheap polling. `readStyledScreen` returns
`{"text":"...","hash":"..."}` with styling escapes in `text`; the hash is for the plain frame. Hashes are short hex
strings. Human output escapes terminal control characters.

### capture

```
seatd capture SEAT [--lines COUNT]
```

Plain text of scrollback plus screen, the latest 1000 rows by default (`--lines` 1–10000), bounded to 128 KiB. A seat
whose program has exited keeps what it printed for `capture` for as long as `list` still shows the seat, so a program
that refuses at once and exits can be read afterwards. Its other screen reads end with its exit, except for a seat started with `remainOnExit`, which keeps its screen. A seat that was killed
keeps nothing, and a seat is dropped from `list` when its name is started again, when it is undeclared, or when
64 newer seats have exited.
JSON result: `{"text":"...","isTruncated":false}`. The flag is true when the requested output was clipped or
the daemon knows the screen is missing terminal output. A complete replay can restore the missing bytes
if the holder still has them. Live gap detection requires a holder and daemon supporting `output-gap-v1`.

### screenState

```
seatd screenState --seat SEAT
seatd screenState --provider PROGRAM < frame.txt
```

Classifies a screen with the program's profile. Exactly one source: an available seat frame (including a retained
final screen), or with `--provider`, raw UTF-8 text (plain or ANSI, not JSON) on non-TTY stdin. JSON result:
`{"state":"..."}` (possibly `unknown`). Without JSON, a non-TTY stdout prints only the state.

### subscribe

```
seatd subscribe SEAT [--events KINDS] [--silent-for DURATION] [--until-stdin-closes]
seatd subscribe --group GROUP [--events KINDS] [--requester PRINCIPAL] [--until-stdin-closes]
seatd subscribe --all [--events KINDS] [--requester PRINCIPAL] [--until-stdin-closes]
seatd subscribe --memory-below SIZE [--memory-recovered SIZE] [--until-stdin-closes]
```

Follows seat events, or the host's available memory, so a program need not poll. Exactly one of `SEAT`,
`--group GROUP`, `--all` or `--memory-below SIZE` is required; conflicting combinations exit 2. It prints an acknowledgement, then one line per event:

```
$ seatd --json subscribe worker-1
{"ok":true,"command":"subscribe","result":{"seat":"worker-1","subscribed":true}}
{"event":"output","seat":"worker-1"}
{"event":"screen-hash-change","seat":"worker-1"}
{"event":"exit","seat":"worker-1"}
```

For one seat, `seatd --json subscribe worker-1 --events exited,idle` asks the daemon to send only
`exit` and `activity` with `"activity":"idle"`. The acknowledgement echoes `"events":["exited","idle"]`.
The daemon filters before queueing frames, so output cannot fill this subscriber's queue.

Choose comma-separated names: `output`, `screen-hash-change`, `exit` (also `exited` or `dead`), `activity`
(all states), or just the states `idle`, `waiting`, `working`. With `--silent-for`, select `silent` and/or
`resumed` to receive those notifications. A dropped-events notice (`diverged`) is never filtered.
An older daemon without `subscribe-filter` cannot apply the filter; the CLI exits 4 before sending the request.
Omit `--events` for the original stream.

Group-scoped (`--group GROUP`) and daemon-wide (`--all`) subscriptions negotiate the `subscribe-events` capability
(older daemons are refused with `BACKEND_DENIED`, exit 4) and stream newline-delimited JSON events carrying seat
metadata across both PTY and pipe seats, including seats spawned after subscribing:

```
$ seatd --json subscribe --group workers --until-stdin-closes
{"ok":true,"command":"subscribe","result":{"subscribed":true,"scope":"group","group":"workers"}}
{"event":"spawned","seat":"worker-1","group":"workers","pid":12345,"io":"pty","activity":"working","seq":1}
{"event":"output","seat":"worker-1","group":"workers","pid":12345,"io":"pty","activity":"working","seq":2}
{"event":"activity","seat":"worker-1","group":"workers","pid":12345,"io":"pty","activity":"idle","seq":3}
{"event":"exit","seat":"worker-1","group":"workers","pid":12345,"io":"pty","activity":"dead","exitCode":0,"signal":null,"seq":4}
```

- Single-seat `subscribe SEAT` sends `output`, `screen-hash-change` and `exit`; the CLI passes through any other event
  name it receives.
- `--group GROUP` and `--all` send `spawned`, `activity`, `output`, `exit` and `diverged`, each with `seat`, `group`
  (`string` or `null`), `pid` (`number` or `null`), `io` (`"pty"` or `"pipe"`), `activity` (`"working"`, `"idle"`,
  `"waiting"` or `"dead"`), `exitCode`/`signal` on `exit`, and a monotonic daemon sequence number (`seq`). `seq` rises
  but may skip numbers, because every connection's events are numbered from one daemon counter and a stream is sent only
  the events it asked for. A gap is not a lost event; only `diverged` says events were dropped.
- Attach tokens remain scoped to their single seat and are refused `--group` and `--all` with `PRINCIPAL_DENIED`.
- Lines carry no terminal or PTY content — read `readScreen`, `capture` or `status` when one arrives. Each line is
  flushed immediately. When a slow consumer overflows its outbound queue, queued notifications are dropped and a
  `diverged` event is emitted until the socket drains.
- Single-seat streams end after `exit`, while `--group` and `--all` streams remain open across seat exits and new
  spawns. In all modes, the CLI stays open until stopped, stdout closes (exit **0**), stdin reaches EOF under
  `--until-stdin-closes` (exit **0**), or the connection ends (exit **4**, e.g. daemon restart — subscribe again). An
  unknown seat is exit 3.
- `--until-stdin-closes` also exits 0 as soon as standard input reaches EOF. Hand it a pipe from the parent process so
  the subscription dies with it. (Not the default: an already-closed stdin, as under `nohup` or a service, would end it
  immediately.)

**`--silent-for DURATION`** (single seat only, at least `1s`) adds two events for a seat that is alive but prints
nothing, as one hung inside a foreground subprocess does. `silent` arrives once the seat's screen has had no output for
`DURATION`, counted from its last output, or from when its screen opened if it never printed, so a seat that was
already quiet is reported right after the acknowledgement. `resumed` arrives when output starts again, and the watch
then starts over:

```
$ seatd --json subscribe worker-1 --silent-for 10m
{"ok":true,"command":"subscribe","result":{"seat":"worker-1","subscribed":true}}
{"event":"silent","seat":"worker-1","silentForMs":600000,"lastOutputAt":1797800000000,"processCount":3,"cpuDeltaTicks":0}
{"event":"resumed","seat":"worker-1","silentForMs":742113,"lastOutputAt":1797800742113}
```

- `silentForMs` on `silent` is how long the seat had been quiet when it was reported; on `resumed`, how long the silence
  lasted. `lastOutputAt` is the time of the last output in milliseconds since the epoch (`null` on `silent` if the seat
  never printed), or of the output that ended the silence on `resumed`.
- `processCount` and `cpuDeltaTicks` are the seat's process evidence as `status` reads it at that moment (`null` when
  the daemon has no sample): a silent seat with busy processes is working quietly, one with none spending CPU is
  likely stuck. Silence is a fact about output, not a verdict.
- The daemon keeps the watch, one timer per subscription, so a waiting program polls nothing. Plain subscriptions
  are unchanged and hear neither event. A daemon without the `silent-for` capability is refused with
  `BACKEND_DENIED`, exit 4, before anything is sent. `--group` and `--all` with `--silent-for` exit 2.

For `--group` and `--all`, **`--events KINDS`** and **`--requester PRINCIPAL`** narrow the stream, so a watcher that
needs only part of it is sent only that. `--events` names the kinds wanted, comma-separated, from `spawned`,
`activity`, `exit` and `output`; `diverged` is always sent. `--requester` keeps only seats that principal launched,
spelled as `seatd list` shows a seat's requester: `host`, a role's name, or `seat:<name>`. A seat adopted from an
earlier release that kept no requester matches none. The acknowledgement names the filter the daemon applies:

```
$ seatd --json subscribe --all --events spawned,exit --requester seat:lead
{"ok":true,"command":"subscribe","result":{"subscribed":true,"scope":"all","kinds":["spawned","exit"],"requester":"seat:lead"}}
{"event":"spawned","seat":"worker-1","group":null,"pid":12345,"io":"pty","activity":"working","seq":7}
{"event":"exit","seat":"worker-1","group":null,"pid":12345,"io":"pty","activity":"dead","exitCode":0,"signal":null,"seq":19}
```

- A filter only narrows what the scope and the caller may see: a `--group` subscriber naming a requester whose seats
  are outside the group is sent nothing of them. Without a filter the stream is exactly as above.
- Leaving `output` out is what makes a watcher cheap: the daemon builds no output event for a subscriber that does
  not take it, and such a subscriber can never be marked `diverged` by output. The daemon admits up to 64 subscribers
  that take output and, counted apart, up to 256 that leave it out.
- A filter needs the `subscribe-events-filter` capability. An older daemon would ignore it and send everything, so
  against one the CLI sends nothing and is refused with `BACKEND_DENIED`, exit 4. `--requester` with a
  single `SEAT` exits 2.

**`--assessed`** (`--group` and `--all` only) adds what the other flags narrow: each `activity` event also carries
`assessedActivity`, the state the daemon assessed, `unknown` included, and one more comes when that changes while
`activity` keeps its word. `activity` itself keeps protocol 1's words, which report an assessment of `unknown` as
`working`, so a watcher can tell a seat found working from one the daemon cannot read:

```
$ seatd --json subscribe --all --events activity --assessed
{"ok":true,"command":"subscribe","result":{"subscribed":true,"scope":"all","kinds":["activity"],"assessed":true}}
{"event":"activity","seat":"worker-1","group":null,"pid":12345,"io":"pty","activity":"working","seq":4,"assessedActivity":"unknown"}
{"event":"activity","seat":"worker-1","group":null,"pid":12345,"io":"pty","activity":"working","seq":9,"assessedActivity":"working"}
```

- A subscriber that does not ask is sent the same fields and the same events as before: no `assessedActivity`, and no
  event for a change of the assessed state alone. The daemon builds none when no subscriber asked. Another connection's
  `--assessed` can leave a gap in a plain subscriber's `seq`, as any other connection's events already could.
- A subscriber that asks refuses a frame whose `assessedActivity` it does not know, so a new assessed state needs a
  capability of its own.
- A seat not assessed since it started is `unknown`, and a reading that assesses nothing then is no news.
- It needs the `subscribe-events-assessed` capability, and is refused the same way `--events` is without its own.
  `--assessed` with a single `SEAT` exits 2.

**`--memory-below SIZE`** follows no seat: it says when the host's available memory drops below `SIZE`, and when it is
back at `--memory-recovered SIZE`, so a program can start less, or move work elsewhere, before the machine runs out.
seatd only reports; it stops and ranks nothing over memory.

```
$ seatd --json subscribe --memory-below 14G --memory-recovered 16G
{"ok":true,"command":"subscribe","result":{"subscribed":true,"scope":"memory","availableBytes":21474836480,"totalBytes":68719476736,"belowBytes":15032385536,"recoveredBytes":17179869184}}
{"event":"memory-low","availableBytes":14992540672,"totalBytes":68719476736,"belowBytes":15032385536,"recoveredBytes":17179869184}
{"event":"memory-recovered","availableBytes":17341349888,"totalBytes":68719476736,"belowBytes":15032385536,"recoveredBytes":17179869184}
```

- The figure is the Linux kernel's own estimate, `MemAvailable` in `/proc/meminfo`: what programs can still be given
  without swapping. It is not free memory, which leaves out the cache the kernel would drop.
- One line per crossing. After `memory-low` nothing comes until memory is back at the recovery level, which must be
  above `SIZE` (exit 2 otherwise) and is a tenth above it when not given, so memory that hovers around one value is
  told of once. When memory is low already, `memory-low` comes right after the acknowledgement.
- `SIZE` is a number with an optional `K`, `M`, `G` or `T`, in units of 1024 (`14G`, `1.5G`, `512M`), or bytes.
- The daemon reads the figure once a second however many callers wait, and not at all while none does. A dip shorter
  than a second can pass unseen.
- A read that fails while the daemon waits is made again the next second. One that fails just as the daemon has to
  answer, at the start and then once a minute, ends the watch with exit 4 and the reason, never with an old figure.
- As on a quiet seat's stream, a closed standard output is noticed only when the next line is printed, which may be
  long after; `--until-stdin-closes` ends the watch as soon as the caller goes.
- A host that gives no such figure is refused `BACKEND_DENIED`, exit 4, as is every macOS host: macOS has no equal of
  `MemAvailable`, and seatd prints no figure of its own making. A recovery level above the host's whole memory is
  refused `MALFORMED`, and a daemon without the `memory-wait` capability `BACKEND_DENIED`, both exit 4.
- The watch ends like the other streams: exit 4 when the daemon goes away or quiesces for a restart. Subscribe again,
  and memory that is still low is told at once. It takes none of the flags about seat events (exit 2).

To put the notice in a seat's [inbox](#inbox) as a turn, send each event line there:

```bash
seatd --json subscribe --memory-below 14G | while IFS= read -r line; do
  case $line in
    '{"event":'*) printf '%s\n' "$line" | seatd inbox send worker-1 --program --from memory-watch - ;;
  esac
done
```

### wait

```
seatd wait SEAT [--until STATES] [--silent-for DURATION] [--timeout DURATION]
seatd wait --capacity [--timeout DURATION]
```

Blocks until the seat's activity matches one of `STATES` (default `idle,waiting,dead`; any of
`idle,waiting,working,dead`, with `exited` as an alias for `dead`). No timeout unless given. The CLI subscribes before the initial status read.
With `seat-activity-wait`, changes in the daemon's assessed activity wake the wait even without output.
Quiet process changes are noticed on the daemon's activity sweep (normally within 7.5 seconds).
Older daemons retain the 2.5-second status recheck for live states. The timeout covers the daemon handshake, subscription,
waiting for events and all status reads together. A status arriving after the deadline cannot turn a timeout into a match.

- `DURATION`: a positive integer with optional `ms`, `s`, `m` or `h` (bare number = milliseconds), up to `24h`.
- Result: `{"seat":"worker-1","matched":"idle","status":{...}}`, where `status` is the [`status`](#status) summary
  at the match (human output previews `lastAssistant`). A match reports the activity state only; it does not prove
  that a task is finished, and `lastAssistant` is not correlated to any message you sent. `waiting` can simply mean
  the program is reading terminal input.
- When `STATES` includes `dead` (or `exited`) and the seat has already exited, `wait` returns exit 0 with
  `"matched":"dead"`: with its full `status` summary while the daemon still holds the seat, or with `"status":null`
  and the daemon's recorded exit fields (`exitCode`, `signal`, `end`, `endedAt`, each when recorded) once the seat
  has been reaped (for example a pipe seat, a killed seat, or a seat evicted from tombstones). A seat that never ran
  still exits 3 with `UNKNOWN_SEAT`.
- The CLI matches assessed evidence when supplied. An unknown reading never satisfies `working`, even if
  the compatibility field says `working`. An older daemon without evidence retains its original behavior.
- Timeout: `WAIT_TIMEOUT`, exit 5. Lost connection: exit 4.

```sh
seatd --json wait worker-1 --until idle --timeout 10m
```

**`--until ...,silent --silent-for DURATION`** also returns when the seat is alive and has printed nothing for
`DURATION` (at least `1s`), as `subscribe --silent-for` reports it. Each of `silent` and `--silent-for` requires the
other (exit 2 otherwise), and neither goes with `--capacity`. Another state in `STATES` that holds first wins: a seat
that exits while quiet matches `dead`, not `silent`. The result adds a `silence` section beside the status summary:

```json
{"ok":true,"command":"wait","result":{"seat":"worker-1","matched":"silent","silence":{"silentForMs":600000,"lastOutputAt":1797800000000,"processCount":3,"cpuDeltaTicks":0},"status":{...}}}
```

```sh
seatd --json wait worker-1 --until dead,silent --silent-for 10m
```

**`wait --capacity`** names no seat. It returns once a spawn would be admitted, so a program refused
`SEAT_CAPACITY_EXHAUSTED` waits for a slot instead of retrying on a timer. The daemon answers it by its own admission
test: at once when a spawn would be admitted now, otherwise at the first change that frees a slot (a seat ending, a
failed launch, a stuck seat's scope proven empty, a survivor scope of an earlier daemon ending). It is a hint, not a
reservation: one opening answers every caller waiting, and the next spawn decides, so a refused spawn waits again. A
caller whose connection closes is let go, and the daemon keeps nothing for it. No timeout unless given; the CLI asks
in rounds of up to a minute, which is invisible to the caller, and counts `--timeout` on its own monotonic clock.

- Result: `{"capacity":{"state":"available","occupied":0,"survivors":0,"maxSeats":1,"waited":true}}`. `occupied` is
  this daemon's seats that hold a slot, `survivors` an earlier daemon's seat scopes still running, `maxSeats` the
  ceiling, and `waited` whether it was held (`false` when a slot was already free).
- Timeout: `WAIT_TIMEOUT`, exit 5, with the count in `reason` and in `result.capacity` (`"state":"full"`).
- A daemon that cannot be reached at the start, or that goes away while waiting: `DAEMON_LOST`, exit 4.
- A daemon that quiesced for a restart, while the caller waited or before it asked: `QUIESCED`, exit 4. The daemon
  is alive but takes no spawn and answers no verb; ask the daemon that replaces it once it serves.
- A daemon whose `hello` lacks the `capacity-wait` capability: `UNSUPPORTED`, exit 4, and nothing is sent to it.

```json
{"ok":true,"command":"wait","result":{"capacity":{"state":"available","occupied":0,"survivors":0,"maxSeats":1,"waited":true}}}
{"ok":false,"command":"wait","error":"WAIT_TIMEOUT","reason":"no seat slot opened within 30000ms: 1/1 seats occupied","result":{"capacity":{"state":"full","occupied":1,"survivors":0,"maxSeats":1,"waited":true}}}
{"ok":false,"command":"wait","error":"DAEMON_LOST","reason":"the connection to the daemon ended while waiting for a seat slot: ..."}
{"ok":false,"command":"wait","error":"QUIESCED","reason":"the daemon quiesced for a restart and takes no spawn; ask the next daemon once it serves"}
{"ok":false,"command":"wait","error":"UNSUPPORTED","reason":"the daemon does not advertise capacity-wait; a newer daemon answers wait --capacity"}
```

```sh
until out=$(seatd --json spawn < request.json); do
  case "$out" in
    *'SEAT_CAPACITY_EXHAUSTED:'*) seatd --json wait --capacity --timeout 30m || exit ;;
    *) printf '%s\n' "$out" >&2; exit 1 ;;
  esac
done
```

### seatProcessCheck

```
seatd seatProcessCheck SEAT PID PROC_START
```

Checks whether a PID with that start identity belongs to the seat's freshly observed process scope/tree. `PROC_START`
is the Linux start time in clock ticks (`/proc/<pid>/stat`, field 22) or, on macOS, the start time in microseconds
since the epoch. Requires the `seat-process-check` capability. Result: `state` `owned`, `not-owned` or `unknown`, and
`isForeground` `true`, `false` or `null` (membership in the terminal's foreground process group). A snapshot, not
permission for a later action.

### seatUsage and activityHistory

```
seatd seatUsage [SEAT...]
seatd activityHistory [SEAT...] [--since MINUTES]
```

No seats means all. `seatUsage` reports current memory, configured memory thresholds or caps, CPU time and task
counts. `activityHistory` reports activity changes; its human one-cell-per-minute strip defaults to 60 minutes and
reaches no further back than the oldest record shown or the last hour, while JSON without `--since` returns all retained
changes.

### fleet

```
seatd fleet current --json
seatd fleet [list|attention]
seatd fleet watch [CURSOR] [--follow]
seatd fleet assign ID SEAT GOAL CRITERIA [--parent ID] [--depends-on ID,ID] [--budget-tokens N]
seatd fleet dispatch ID ATTEMPT TEXT
seatd fleet approve-budget ID ATTEMPT TOKENS
seatd fleet work ID ATTEMPT
seatd fleet block ID ATTEMPT REASON
seatd fleet report ID ATTEMPT ARTIFACT
seatd fleet changes --repo PATH [--repo PATH ...] [--diff]
seatd fleet review ID ATTEMPT --repo PATH [--check PROGRAM]
seatd fleet verify ID ATTEMPT VERIFIER
seatd fleet fail ID ATTEMPT REASON
seatd fleet retry ID ATTEMPT SEAT
seatd fleet cancel ID ATTEMPT
seatd fleet archive ID ATTEMPT
seatd fleet show ID ATTEMPT
```

Requires `fleet-v1` and a local connection (`current` requires `fleet-current-v1`). The host or a configured role
manages the fleet. An assigned seat can call `work`, `block`, `report` or `fail` for its own attempt, and `current`
to read it. No browser or CLI SSH forwarding.
`attention` puts pending questions, permissions and tasks needing a decision ahead of routine activity.
Use the suggested episode-specific `status` and `answer` commands for questions. When several are open,
select the prompt with `--tool-use`. Permissions always belong to the requesting Desktop session; its
session ID is shown when available. A quiet terminal is not a question. No task update for 15 minutes
is a reason to inspect, not proof of failure. Replayed, duplicate and nested results do not settle
a live question or permission request, even when per-turn metering is disabled.
`list` shows up to 64 recent changes to observed question and permission counts. They are observations,
not a decision log: a closed prompt may have been withdrawn, and an ended observation says nothing
about the answer. Only current requests appear as decisions in `attention`.
`--json` returns the complete response even for `attention`. A bare `watch` returns a snapshot immediately.
Give its cursor to the next watch to wait once for up to 25 seconds. The last 128 changes are replayable;
`isReset` means replace your view from the snapshot. Activity uses the daemon's existing samples and can be
unknown until the first reading. Fleet events carry no transcript or screen contents.
With `--follow`, keep watching until interrupted. The CLI reconnects to the original root using the last
printed cursor, replaces stale snapshots on reset, and emits one response per line with `--json`.

#### fleet current

```
seatd fleet current [--json]
```

A seat re-reads its **own** active assignment, for example after its conversation was compacted. It takes no
argument, seat, ID or flag; the caller is the seat whose token it presents. It requires the daemon's `fleet-current-v1`
capability (not `fleet-v1`) and a local connection. It reads only `$SEATD_SEAT_TOKEN`: with none set, a blank one or
an attach token in the environment it exits 4 with `PRINCIPAL_DENIED` and never connects or reads `host.token`. A
host, a role and an attach token are denied by the daemon, before any argument is read.

With `--json`, `result` is exactly these eleven fields, in this order, and nothing else:

```json
{"ok":true,"command":"fleet","result":{"id":"parser","seatId":"seat_7","attempt":1,"revision":2,"updatedAt":1797000000000,"goal":"parser changes","criteria":"parser tests","state":"working","pendingCount":0,"failedCount":0,"budgetExhausted":false}}
```

| Field | Meaning |
|---|---|
| `id`, `seatId`, `attempt` | Private pinning fields: the task, the live seat generation that owns the claim and the attempt. A program that shows the result to a model strips them; `id` and `attempt` are what `work`, `block`, `report` and `fail` take. |
| `revision` | Positive safe integer for this task. Increases on state or attempt changes, changes to either prerequisite count, budget exhaustion and budget approvals. Survives restart. Not a fleet cursor. |
| `updatedAt` | Unix milliseconds when the current state began. Not a revision: several changes can share this time. |
| `goal`, `criteria` | The short labels recorded at assignment; nothing is added to them. |
| `state` | `pending`, `assigned`, `working` or `blocked`. |
| `pendingCount` | How many prerequisites are not yet verified. Never which, and no sibling task ID is shown. |
| `failedCount` | Of `pendingCount`, how many are failed or cancelled on their latest attempt. A retry removes that failure, not the prerequisite. Both counts are nonnegative integers. |
| `budgetExhausted` | Whether the task's token budget is used up, where `work`, `retry` and `dispatch` refuse. The budget and spend are not shown. |

In a session its launcher manages ([`managedPipe`](managed-pipes.md)), the launcher reports the work. The seat can read
its assignment there, but its own `work`, `block`, `report` and `fail` are refused with `PRINCIPAL_DENIED`.

Only an **active claim** held by the seat generation that is live now is shown, judged as for the seat's own `work`
and `report`. Everything else gets one refusal, `BACKEND_DENIED` ("no active fleet assignment for this seat"), and
reveals nothing: no assignment, another seat's assignment, an attempt that was reported, verified, failed or
cancelled, a claim of an earlier run of a reused seat name, or ambiguous ownership. The request is
`{"version":1}` and nothing else; another version or any extra field is `MALFORMED`, and the CLI refuses a reply of
another version or shape instead of printing it. The command reads the ledger without changing tasks, dispatching a
message or waking a seat. Nothing announces a change, so read it again when you need it. Recheck the three pins
before comparing revisions. Reads, replays, unrelated work and usage below the budget threshold do not advance
the revision. An unchanged revision is not proof of ownership or completion.

For a running seat named `worker`, here is an example handoff. **Assigning does not send a prompt.**
Use `dispatch` for a tracked delivery. The worker can run `work` and `report` itself. Verification is
separate from delivery and from the worker's claim of success.

```sh
seatd fleet assign parser worker "parser changes" "parser tests" --budget-tokens 50000
seatd fleet dispatch parser 1 "Implement the parser change and report the commit"
seatd fleet work parser 1
seatd fleet report parser 1 commit-ref
seatd fleet attention
seatd fleet verify parser 1 ci-result-ref
seatd fleet assign integration worker "integration" "build" --depends-on parser
```

- IDs are 1–64 ASCII letters, digits, dots, dashes or underscores, beginning with a letter or digit. Use
  single-line labels or references of at most 192 UTF-8 bytes, never credentials or private content.
- An assignment claims one live seat generation. It starts at attempt 1; repeating the same initial
  assignment is safe. The parent and up to eight dependencies must exist. A task with outstanding
  dependencies reserves its seat as `pending`. Verifying the last one automatically changes it to
  `assigned`; it does not send input. Failed prerequisites need a decision, not an automatic retry.
- `dispatch` checks the assignment, running episode and budget in the daemon before enqueuing.
  It stamps the brief with the task ID and attempt. The outbox stores the brief and its receipt;
  the task ledger stores neither. An ordinary message with the same key is a separate delivery.
  After an interruption, repeat the **same** dispatch to read the existing receipt, even after the
  worker exits. A different brief is refused. Cancellation stops new dispatches, not a delivery already
  accepted. An unconfirmed message may have reached the worker; never resend it as a new message.
- Recovery describes the owner, not the result. A surviving worker kept its original episode through
  daemon restart. A reconnected pipe has proved continuity under a new episode. An interrupted or
  unavailable worker has not proved continuity; an observed exit differs from a replacement. Inspect
  the receipt and any external side effects before starting a new attempt.
- Reporting releases the seat, not the dependency. Reject a report with `fail`; resume a block with `work`.
  `verify` records a manager's attestation. For a Git result, report a commit hash and use `review` with
  an explicit repository root to see the commit, changed paths and worktree state. Inspection alone
  cannot verify. With `--check` the manager chooses a **trusted executable**, not a shell command or
  anything from the report. Relative program paths start in the caller’s directory, not `--repo`.
  The program runs in `--repo`. The CLI requires a clean checkout of the commit before and after a successful
  run and records a verification reference with the commit and a digest. The check runs locally as you,
  not in a sandbox. Do not run untrusted code. A later check can supplement a manual attestation.
  Repeating a completed check with the same executable recovers the stored evidence rather than
  rerunning it. A different program or unknown program identity cannot claim the earlier success.
  The identity includes the invoked path, resolved target and file content, not the entire environment.
- Use `changes --repo PATH` to inspect visible reports and verified results together. Repeat `--repo`
  for each local worktree root. Commits shared across tasks or repositories count once. File and line
  counts are summed per commit against its first parent, not a net diff. `--diff` adds a patch of up
  to 32 KiB per commit. Review omissions (including ambiguous IDs, non-Git results and listings over
  128 KiB) and repository errors before relying on totals. Results identify physical worktree roots.
  If a patch cannot be decoded, `diffError` explains why it is absent; statistics remain available.
  No automatic fetch or verification.
- A replacement cannot advance the old attempt. Retry a failed, cancelled or ownerless active task
  explicitly. Retry increments the attempt and preserves cumulative usage and time. Cancel releases a claim;
  it does not interrupt the program. Neither a restart nor a retry sends input, starts a seat or repeats work.
  Each attempt shows totals through that attempt. Do not add these totals across retries.
- Archive a verified, cancelled or failed task to remove it from the 64 visible slots. The local
  `seatd.db.fleet` ledger retains attempts, including archived IDs and references. Use `show` to inspect one.
  It is separate from [task signals](#task-signals), which are never copied into it. Removing a seat is not archival.
- Token limits gate managed dispatch, entering work and retry when measured usage reaches the limit.
  Raise an exhausted limit with `approve-budget`. This does not stop a running process, police direct
  terminal input, estimate missing spend or impose a provider billing limit.
- Work and blocked times measure reported state durations, not CPU time. Human wait measures elapsed
  open question or permission time, not the sum of overlapping prompts. A turn that begins while an earlier
  turn's subagent still waits for an answer is charged none: the seat shows that wait, no task does. Only supported Desktop pipe
  frames supply usage. Question counts, tokens, context size and observed
  dollar deltas are unknown when not measured. A registration baseline, missing turn boundaries,
  translator changes, helper work and time offline can leave totals partial. When several results arrive
  together without separate turn boundaries, usage stays on the seat and is not split between tasks.
  An already-open turn first observed on reconnection is not billed to a new assignment just because
  it currently owns the worker.
  An ACP agent's prompt totals count only when explicitly reported for that prompt. Codex thread usage describes
  context, not per-turn spend. The final meter update is best effort on the original or adopted
  connection and does not reconnect a finished launcher. Dollar amounts are not bills.
  Observed dollars per checked result divides spend across **all visible tasks**, including failed
  work, by the number carrying structured check evidence. A manual or legacy attestation alone does
  not count. The ratio is unknown if any cost is missing or nothing has been checked. Failed and
  cancelled work is also shown separately with its own coverage; its cost is already in the total.

### attempt-leases

`attempt-leases` (alias `attemptLeases`) requires a local owner shell and `attempt-leases-v1`.
It does not use SSH or fall back to the host file if a seat or attach variable is set, even empty.

```text
seatd attempt-leases reserve --seat SEAT --run-id UUID --episode-id UUID --environment-id UUID --ttl-ms N
seatd attempt-leases renew BINDING --ttl-ms N [--request-id UUID]
seatd attempt-leases release|revoke|reset BINDING
seatd attempt-leases close|withdraw --episode-id UUID
seatd attempt-leases inspect [--environment-id UUID] [--episode-id UUID]
seatd attempt-leases events [--episode-id UUID] [--after-seq N | --cursor N] [--limit N] [--timeout-ms N] [--jsonl]
```

Replace `BINDING` with `--environment-id UUID --lease-id UUID --generation seat_N --fence N`
from the grant. Use fresh lowercase UUIDv4s; TTL is 1–300000 ms. Renew before expiry.
`release` and `revoke` both quarantine. Only the trusted environment controller may confirm
`reset` after invalidating old writes and verifying cleanup. `close` seals ended evidence;
`withdraw` stops observation, removes the window and revokes any current lease.

All commands accept `--json` for the usual result/error envelope. Without it the result is
a JSON object. `events --jsonl` instead prints only the current page's validated event lines;
use `--json` for status, continuation and diagnostics. Page with `--cursor` (global) or
`--after-seq` (one episode), 1–256 rows, optionally waiting 0–294000 ms (default 0).
Exit 0 on success, 2 on usage, 3 on absent live seat, 4 on refusal, missing capability,
protocol or connection failure, including a lost or revoked JSONL read.
See [attempt evidence and fence enforcement](agent-integration.md#attempt-leases).

### task-signals

Local, off by default. From an owner shell, explicitly enable **one running** terminal or pipe seat. Use
a new random lowercase UUIDv4 for the episode, not a name, existing session ID, personal identifier or secret.
Use a seat name or its current `seat_<episode>` ID. This local seat identifier is not the shared episode ID.

```
seatd task-signals SEAT enable EPISODE_ID ROLE [PARENT_TASK_ID] [--extended] [--json]
seatd task-signals SEAT report TASK_ID intervention|correction|completion --json
seatd task-signals SEAT report TASK_ID verifier pass|fail --json
seatd task-signals SEAT events TASK_ID [AFTER_EVENT_ID] [--timeout DURATION] [--json] [--jsonl]
seatd task-signals SEAT disable
```

The command (also `taskSignals`) requires the host token and the daemon's `task-signals-v1` capability. Any other
caller hears `PRINCIPAL_DENIED` before its arguments are read.
Neither SSH forwarding nor browser control is supported. No label, setting, request tag, credential from a
seat or other service enables signals. There is no retroactive capture.

By default, `enable` emits strict `task-signals-v1` records compatible with older clients:
`seat_live`, `seat_exited` and the report kinds above. Use `--extended` **only on enable** to opt this run
into additional observations and verifier check metadata. Choose it only if every reader supports them.

1. Choose `lead`, `worker`, `reviewer` or `verifier` as the task role. Enable returns a `seat_live` observation
   (`result` with `--json`) with a fresh random `task_id`. It records that the seat is live **now**, not when it started.
   For a seat that is still starting (`list` shows it with pid 0), enable answers once its launch has: with
   `seat_live`, or with `UNKNOWN_SEAT` when the launch fails.
   To link a delegated task, enable its seat separately with the same episode and its active parent's
   `task_id`. Only the child's opening event carries `parent_task_id`. The link is the owner's annotation,
   not an inferred process relationship.
2. Pass the returned `task_id` on each report and read. Only the four report kinds above are accepted;
   `result` on a verifier event is exactly `pass` or `fail`. A report is an assertion by the host, not
   seatd's judgment. An exit or idle seat is never a completion or a grade. A second manual `completion`
   is refused with `BACKEND_DENIED` until a successful fleet retry starts a new attempt.
3. Read `result.events` in order. Without a cursor this returns the current in-memory window (last 64 events).
   With the last `event_id`, it returns later events or waits for one (empty array on timeout): up to
   `--timeout` (such as `500ms` or `30s`), by default and at most 294 seconds, which leaves the reply time to
   arrive within the connection's 300 seconds. On the wire, `timeoutMs` may be 0 to 300,000.
   An unknown or evicted cursor is refused; omit it to start from the current window. A reader already waiting
   at exit receives `seat_exited` last; there is no post-exit history. Deduplicate receipts and reads by `event_id`.
4. **Disable with one command**: `seatd task-signals SEAT disable`. It ends pending reads and drops consent and
   history. Disabling a parent removes only `parent_task_id` from an active child's opening event: the event, its
   `event_id` and the child's separate consent stay, so the child's readers keep their cursors. A parent that ends
   any other way, by seat exit or a new run, stays linked in its children's windows as an observed fact. Seat exit or daemon restart also ends consent, even if a holder restores the seat. New runs, children
   and re-enablement never inherit the old task. A new enable returns a new task ID; stale reports are refused.
   Disabling cannot recall output already received by another program.

**Export or follow.** On `events` only, `--jsonl` prints one raw, validated event per line on success,
without a CLI envelope. Add `--json` to get an error envelope on failure; successful output stays JSONL.
Each invocation returns one batch. A timeout succeeds with empty stdout. To follow, repeat the second
command with the last `event_id` consumed, keeping the same cursor after an empty batch. Stop after
`seat_exited` or an error.

```sh
seatd task-signals "$seat" events "$task" --jsonl
seatd task-signals "$seat" events "$task" "$cursor" --jsonl --timeout 30s
```

**What arrives automatically.** While enabled, a seat's fleet `report` contributes `completion`, `block`
contributes `intervention`, and `verify` or `fail` contributes a passing or failing `verifier`. A fleet
`review --check` also contributes a verdict if the tree stays clean at the reported commit. A nonzero
exit is reported best-effort without changing the task or replacing a prior verdict. Replaying unchanged
transitions adds nothing. Each run deduplicates the last 64 distinct failed checks. Fleet never enables
signals itself.

**With `--extended`**, checked verdicts include `check_exit_code`, `check_commit` and `check_digest`.
A `retry` goes to the new owner's stream if that seat opted in. The daemon observes `permission_wait`
(`waiting`) and `stall_detected` (at least 60 seconds idle) when it samples seat status: during the periodic
activity sweep, `status`, `list`, message delivery or `fleet watch`. Pipe meter updates reveal open approvals
and questions (also `permission_wait`) and token usage. A measured token cap can trigger `budget_exceeded`.
An abnormal exit delivers `exit_status` just before `seat_exited` in one batch. A normal exit, confirmed
host kill or daemon shutdown does not produce `exit_status`. See the
[closed event schema](agent-integration.md#task-signal-records).

Signals do not enter `subscribe`, the terminal, seat metadata, logs or SQLite. There is no remote sink, grader,
prompt, transcript, tool body, seat name, path or free-text field. Timestamps are Unix milliseconds. A synthetic
`result` from a completion report:

```json
{"source":"seatd","event_id":"a6f46a48-1129-45ff-93be-607534e9a159","episode_id":"487d29fc-3979-4022-926b-ba35cc9ca1c4","task_id":"5f7bb235-ea49-4dcf-b21d-cacf412e6bb5","timestamp_ms":1797000000000,"kind":"completion","provenance":"reported","role":"worker"}
```

To correlate with Splice, separately opt the desired Splice run into its request-tags Mod and explicitly supply
the **same** `episode_id` to that opt-in and the `enable` command. For the synthetic example, that value is
`487d29fc-3979-4022-926b-ba35cc9ca1c4`. Neither service starts, configures or disables the other. Only join locally on
an exact episode ID match from two opted-in sources. Shape, not seatd, decides eligibility and rewards.

### sessionInspect, sessionBind, sessionClear

```
seatd sessionInspect SEAT
seatd sessionBind SEAT SESSION_ID SELECTION
seatd sessionClear SEAT SELECTION
```

Inspect which conversation a live seat is running and the candidate sessions; bind one without restarting, or clear
the binding to return to automatic discovery. `SELECTION` is the current selection token from `sessionInspect`.

### resolve

```
seatd resolve [--seat NAME] [--desktop LOCAL_ID] [--session ID]
```

Resolves one or more references to the live seat: its launch name (`seat`), current name, run, I/O kind (PTY or
pipe), inbox socket and known session ids. Seat and Desktop references must identify the same seat; a session
mismatch is refused when the seat's session is known. Types nothing. Requires `durable-inbox`.

| Refusal | Exit |
|---|---|
| `session-not-held`, `no-such-seat`, `no-such-desktop-session` | 3 |
| `session-ambiguous`, `ref-mismatch`, `no-inbox` | 4 |

A session running in tmux, or one whose seat ended, is not held by seatd.

### whoami

```
seatd whoami
```

Which identity the current token is: `host`, a role name, or a seat's current name, in `seat`
(`{"seat":"host"}`). When present, `kind` distinguishes `host`, `role` and `seat`. Attach tokens cannot call it.

### result

```
seatd result SEAT [--episode seat_N]
```

How one run of a seat ended. Reading never consumes anything. Without `--episode` it reads the seat's live run, or
its latest run when none is live; `--episode` reads that exact run, even after the name was reused by a later run.
The host, a role and any seat may read any seat; an attach token only its own seat.

| `state` | Fields | Meaning |
|---|---|---|
| `running` | `seat`, `episode`, `workId`, `lastRefusal` | The run is live and has no Done. `workId` is its current work and `lastRefusal` the latest refused `done`, when there are. |
| `done` | `seat`, `episode`, `doneAt`, `result`, `workId` | The run recorded its Done. This holds while it is still stopping. |
| `exited` | `seat`, `episode`, `end` | The run ended without a Done; `end` is `{"reason","at","exitCode","signal"}` as seatd recorded it, with `null` where nothing was recorded. |
| `unknown` | `seat`, `episode`, `reason` | seatd has no record that answers: no run, an unknown episode, or an episode of another seat. Nothing is inferred. |

Every answer names the seat as the call named it. A seat renamed while its run is live answers to both names; once
the run has ended, it is recorded under the new name, and the old name with `--episode` answers `unknown` with the
name the run is recorded under.

```sh
seatd --json result worker-1 --episode seat_12
```

## Input and messaging

There are four different ways to send text to a seat. They are not interchangeable:

| Path | Commands | Use when |
|---|---|---|
| Direct keystrokes | `type`, `sendKey`, `sendKeys`, `interrupt`, `seatd-send` (and `signal`, which sends a process signal, not bytes) | You want bytes typed right now, wherever the cursor is. Acknowledges the write, not that the program accepted a turn. |
| Draft submit | `submit-draft` | Text is already in the seat's input box: a look shows it with its id and presses nothing; once you decide that exact text should go, `--draft ID` presses Enter once, only on that text and only on a frame that showed no dialog, and says whether the box cleared. |
| Fleet outbox | `sendMessage`, `deliveryStatus`, `withdraw-message` | One agent messages another: queued, normally stamped with the sender, delivery tracked. |
| Turn inbox | `seatd inbox ...`, `seatd-send --inbox` | You want a whole prompt entered only when the seat can take it (for a PTY, without clobbering a draft or dialog). |

### Direct keystrokes

```
seatd type SEAT [--paste] [--enter] [TEXT... | -]
seatd sendKey SEAT KEY
seatd sendKeys SEAT KEY...
seatd interrupt SEAT
seatd signal SEAT SIGNAL
```

- **`type`** writes text as typed. Words are joined with spaces. A lone `-` reads stdin to EOF, even on a TTY; with
  no text words, `type` reads stdin only if it is not a TTY. `--paste` wraps the text in bracketed paste (keeps
  newlines as one paste); `--enter` adds a carriage return after it. Empty text is refused, and a paste containing
  the bracketed-paste end marker is refused. JSON result: `{"seat":"...","characters":42,"isPaste":true,"isEnter":true}`
  (`characters` counts UTF-16 code units).
- **`sendKey`** sends one key and then Enter, unless the key already encodes a carriage return (`Enter`, `Return`,
  `C-m`). **`sendKeys`** sends the listed keys in order, without an added Enter. JSON result: `{"seat":"...","key":"..."}`.
- **`interrupt`** writes one Ctrl-C byte (the program's own cancel key); it does not send a process signal directly.
- **`signal`** sends one signal, by name, to the seat's leader process: `TERM`, `INT`, `HUP`, `USR1`, `USR2` or
  `KILL`, with or without `SIG`, in any case. It does what `kill -TERM <pid>` does, without reading the pid first:
  immediately before signalling, seatd checks that the process is still the one it recorded as the seat's leader, by its
  start time as well as its number. If it has ended, or its number has gone to another program, nothing is sent. A
  gap of microseconds remains between that check and the signal, as in `stop`. It reaches the leader only, not its children or its process
  group (`stop` ends the whole seat, and sends `HUP` to every process of a scoped seat before it kills what is
  left). A numbered signal, and `STOP`, `TSTP`, `CONT` (they freeze a seat in a state seatd does not track), `QUIT`
  (it writes a core file) and `WINCH` (`resize` sends it with the size) are refused. Exit 0 means the signal was
  delivered. Exit 4, `NOT_SENT`, means nothing was sent: the JSON `result.delivery` is `gone` (the leader had
  already ended), `refused` (the system would not deliver it) or `unknown` (seatd cannot confirm which process is
  the leader). A seat that is not running is exit 3. JSON result: `{"seat":"...","signal":"SIGTERM","delivery":"sent"}`.
  Requires the `signal-leader` capability; the attach token may not call it.

Key names (case-insensitive): `Enter`/`Return`, `Escape`/`Esc`, `Tab`, `BTab`, `Space`, `BSpace`/`Backspace`,
`Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PageUp`/`PPage`, `PageDown`/`NPage`, `Delete`/`DC`; any single printable
character. `C-x` accepts ASCII `@` through `_`, lowercase letters, and `?` for DEL; `M-x` sends Escape followed by one
printable ASCII character.

```sh
seatd type worker-1 --paste --enter - < brief.md
seatd sendKeys worker-1 Down Down Enter
seatd sendKey worker-1 y
seatd interrupt worker-1
seatd signal worker-1 TERM
```

### submit-draft

```
seatd submit-draft SEAT
seatd submit-draft SEAT --draft ID
```

Submits text already in the seat's input box, put there by a person, an agent or the program. That text may be
someone's unfinished turn, so it goes in two steps, and the press is bound to the exact text you saw:

1. **Look.** `submit-draft SEAT` presses nothing. It prints the box's text, its id and the command that submits that
   text, and exits 0 when the box holds a draft. This is also how an agent finds out what the draft is.
2. **Press.** `submit-draft SEAT --draft ID` looks again and presses Enter at most once, and only if, on the frame it
   looked at, the box was drawn, held text whose id is `ID`, and no dialog had focus. Text that changed in between
   (someone kept typing, or the program moved a queued message back) is `DRAFT_CHANGED`: nothing is pressed, and the
   new text and id are printed with the command that submits them.

The id is the first 16 hex digits of the SHA-256 of the box's text as seatd reads it. The verb runs in the seat's
input turn, so no other writer types between its look and its key. It never types, edits or clears text. It needs
the daemon's `submit-draft` capability; without it the client refuses with `daemon-too-old` and sends nothing.

| Outcome | Enter presses | Exit | Meaning |
|---|---|---|---|
| `draft` | 0 | 0 | A look found a draft: its text, its id and whether the box is scrolled past its start are printed. Only a look ends this way. |
| `submitted` | 1 | 0 | The box emptied after the Enter. It does not say the program started a turn (a busy one queues it), nor whose text it was. |
| `notCleared` | 1 | 5 (`NOT_CLEARED`) | Enter was pressed and the box did not empty within the wait, or a dialog took its place. Look again before pressing anything: each press with a matching id is one more Enter, and another Enter could answer a dialog. |
| `seatEnded` | 1 | 5 (`SEAT_ENDED`) | Enter was pressed and then the seat ended, as a draft such as `/exit` ends its program. |
| `draftChanged` | 0 | 5 (`DRAFT_CHANGED`) | The box holds other text than the id names; its text, id and whether the box is scrolled past its start are returned. |
| `dialog` | 0 | 5 (`DIALOG_OPEN`) | A dialog had focus on the frame seatd looked at. |
| `inputHidden` | 0 | 5 (`INPUT_HIDDEN`) | No input box was drawn on that frame. |
| `noDraft` | 0 | 5 (`NO_DRAFT`) | The box was empty. |

An unknown seat exits 3 (`UNKNOWN_SEAT`); a seat gone before any key is pressed is unknown too. A shell seat (Enter
would run its command line), a pipe seat, a program whose harness profile names no `inputBox`, or a `--draft` that is
not 16 lowercase hex digits is refused, exit 4, and nothing is typed. JSON result:
`{"seat":"...","outcome":"draft","enterPresses":0,"screenHash":"...","draft":{"id":"...","text":"...","scrolledPastStart":false}}`;
`draft` appears for `draft` and `draftChanged`, and for any outcome that does not exit 0 the same object is the
envelope's `result`, beside its `error`. `scrolledPastStart` is true when the box is scrolled past the draft's start (below),
false when it is not, and left out when an older daemon does not say, which means not known. False does not mean the
draft was read in full.

Limits:

- What it checks is the frame it looked at. Bytes another writer already sent that the program has not drawn yet are
  not covered.
- The id covers the rows shown, and seatd can tell only one way a box hides text: a box scrolled past its text's
  start. Then seatd reads only the rows shown, and two drafts that differ only above those rows share an id. The
  reply says so: the look's `rows read` says only the rows shown were read, that the id covers only those rows and
  that seatd cannot see the rest, and `--json` carries `"scrolledPastStart": true`. A box not scrolled past its start
  may still hide rows below what it shows, and those are not read either, so `"scrolledPastStart": false` never means
  the whole draft was read. A press is still allowed; whether to submit text you could not read all of is your call.
- A draft beginning with `/` is the program's own command. If its completion menu is open, Enter runs what the menu
  highlights, and seatd does not treat that menu as a dialog. This is not verified against live programs.

```sh
seatd submit-draft worker-1
seatd submit-draft worker-1 --draft 3f9a2c41d07b8e65
seatd --json submit-draft worker-1 | jq '.result.draft'
```

### seatd-send

```
seatd-send [--inbox] [--] SEAT TEXT...
```

Types the words (joined with spaces) and one Enter into the seat's terminal, authenticating with `host.token`. Every
word after `SEAT` is text, including ones starting with `-`; options go before the seat. No stdin and no JSON.

`--inbox` instead posts the text to the seat's [turn inbox](#inbox) with a generated id and returns once accepted.
Accepted means seatd took the message. It does not mean the seat's program read it. So it prints one line on standard
error, with the id and the command that shows how the message ended. Standard output stays empty:

```
worker-1 accepted (4c1d2a7e-6f0b-4e59-9a3c-0d5b8e2f7a61). To see how it ended: seatd inbox status worker-1 4c1d2a7e-6f0b-4e59-9a3c-0d5b8e2f7a61
```

| Exit | Meaning |
|---|---|
| 0 | Sent (or accepted), or help |
| 2 | Bad invocation |
| 3 | Unknown seat (direct write) |
| 4 | Any other failure, including a seat without an inbox |

### sendMessage and deliveryStatus

```
seatd sendMessage SEAT [--verbatim] [--delivery terminal] [--wait] [--idempotency-key KEY] [--work-id ID] [TEXT... | -]
seatd deliveryStatus MESSAGE_ID
```

Queues a message in the daemon's outbox. Text words are joined with spaces; `-` reads stdin to EOF; no words reads
non-TTY stdin. Blank text is a usage error. Put options first, and option-like text after `--`.

- The outbox normally normalizes whitespace and stamps the authenticated sender (host, role or calling seat). It
  chooses the terminal or a supported native messaging channel.
- `--delivery terminal` forces the terminal route.
- `--verbatim` (needs the `verbatim-turn` capability) preserves the body without a stamp: a bracketed paste on a PTY,
  or a turn line on a pipe seat that supports it.
- `--idempotency-key KEY`: a valid repeat with the same recipient and key returns the original id and current state
  instead of queueing another. Repeat the original address: a name and an explicit `seat_N` now have
  separate keys. Schema 21 stored both under the name. A name still returns its old receipt. An explicit
  `seat_N` retry matching a pre-upgrade key is refused with the old message ID: the original episode
  is unknown. Inspect that message with `delivery-status` before deciding whether to send new work.
- Limits count UTF-8 bytes after JSON escaping, excluding quotes: 1,024 for the key, 65,536 for the stored text
  including any stamp.
- `--work-id ID` (needs the `seat-done` capability) makes `ID` the running seat's current work, so its
  [`done`](#done) must name the same id. The latest input accepted for the run, from any path, defines its current
  work: a message with a work id makes that id current, and a message without one or an inbox turn clears it. The
  seat must be running; the message is pinned to that run, as a `seat_N` address is, so it never reaches a later run
  under the name: if the run ends first, the message fails `seat gone`. Reusing a work id for several messages means the same work, so
  `done --work-id ID` is accepted while a later message under `ID` is typed but not yet confirmed.
- A retry of an accepted message (the same seat and `--idempotency-key`) answers with the first message, also while
  the seat is closing. A key a message with `--work-id` was accepted under answers that message across the seat's
  runs, also after a restart or once the seat stopped: nothing is sent to a later run, and whether to send the work
  again, under a new key, is the sender's decision.
- A message to a seat whose run has recorded its [`done`](#done) is refused `seat-closing` (exit 4) rather than
  queued for a run that is stopping. Inbox messages are refused the same way (see [inbox](#inbox)). Direct keystrokes
  (`write`, `type`, `sendKey`, `sendKeys`) and attach input are terminal writes, not queued messages, and are not
  refused.
- A terminal message is typed only into an input seatd read as empty; seatd never sends a key that clears or edits
  it. Text already there (a draft, or a message the program moved back) gets no key and stays as it was, and the
  message waits for as long as it stays, as it does while a dialog is open. `waitsFor` in `delivery-status` says what it
  waits for: `draft-in-input` (an input box; [`submit-draft`](#submit-draft) shows such text and submits it only when
  you say so), `draft-in-composer` (a program with a composer and no box, such as Codex; read the screen), `modal-held`
  (a dialog) and [others](agent-integration.md#fleet-outbox). Only a program seatd knows no input for, whose whole
  screen counts, fails a message on its text after 20 s by default (`screen-holds-text`). A key the program has not
  drawn yet is not seen and goes with the message. `inbox pending` does not list these messages.
  A terminal whose holder is out of reach for the moment is waited for too (`terminal-unreachable`).
  [`withdraw-message`](#withdraw-message) takes back a message that should not go any more.
- A busy or reconnecting launcher keeps its place while the same session lives, including when it asks for no
  input for over a minute. Use `withdraw-message ID` to cancel. If seatd loses the live session record during
  recovery it waits up to 60 s by default for that session to return.
- Result: `{"messageId":"...","state":"queued"}`. **Without `--wait`, exit 0 means accepted, not delivered:** the
  message can still fail at the seat, and only `confirmed` is delivered. The text output says so and names the
  `delivery-status` command that reads the verdict.
- `--wait` reads the outbox row once, then waits on a change to that message with a 210 s deadline.
  Older daemons and managed receipts without an outbox row keep the 500 ms poll. Allow up to 500 ms
  for the final answer: `confirmed` exits 0 with the
  row; failed, unverifiable or unsettled exits 5 (`DELIVERY_FAILED`, `DELIVERY_UNVERIFIABLE`, `DELIVERY_UNSETTLED`).
  If no status row could be read, the CLI reports that read error with the acceptance receipt. A native-channel
  `unverifiable` can later become `confirmed`, and an unsettled message may still land — query the existing id with
  `deliveryStatus` rather than sending again. If a terminal disappears after accepting the paste
  or Enter, the message may already have taken effect. Treat that outcome as unverifiable, not as
  permission to repeat the work.

`deliveryStatus` prints the outbox row:

```json
{"ok":true,"command":"deliveryStatus","result":{"messageId":"...","sender":"host","recipient":"worker-1","text":"...","normalizedHash":"...","idempotencyKey":null,"state":"confirmed","attempts":1,"failureReason":null,"baselineBytes":null,"priorMatches":0,"enqueuedAt":1760000000000,"updatedAt":1760000001000,"lastCheck":null,"route":"terminal","failureKind":null,"waitsFor":null}}
```

States: `queued` (accepted, nothing sent yet; `waitsFor` names what it waits for beyond its turn), `actuating` (at the seat), `actuated` (its turn at the seat is over
and the seat's transcript does not show it yet), `confirmed` (delivered), `unverifiable` (never seen in the
transcript; it may or may not have reached the seat, so read the seat's screen before sending again) and `failed` (not delivered; `failureKind` names the failures that sent the seat nothing,
`screen-holds-text`, `launcher-not-asking` and `withdrawn`, and from an older daemon `draft-in-input`, `draft-in-composer`, `input-hidden` and `input-not-shown`, and is `null` for any
other). `route` is `terminal`, `channel` or `pipe`, or `null` when the seat is not running and seatd cannot tell. The text output adds a `means` line for the state and, where one step settles what it
leaves open, a `next` line. Timestamps are milliseconds since the epoch. An unknown message id is exit 3.

A message sent without an idempotency key is forgotten 30 days after it is `confirmed`, `unverifiable` or `failed`:
its id is then unknown. One that is not over yet is always kept, and so is one sent with a key, so that a retry under
that key never sends it twice.

### withdraw-message

```
seatd withdraw-message MESSAGE_ID
```

Takes back a `sendMessage` nothing was sent of yet, however long it has waited (needs the `message-withdrawal-v1`
capability). The message ends as `failed` with `failureKind` `withdrawn`, its `failureReason` says who withdrew it and
that nothing was sent, and the messages behind it go on. Result: `{"messageId":"...","withdrawn":true}`; asking again
answers the same.

- Only the message's sender and the host may withdraw it. Anyone else is refused with `PRINCIPAL_DENIED` (exit 4).
- A message that is being typed or handed over is waited for: it is taken back if it comes back unsent.
- One that was sent, or failed already, cannot be taken back (exit 4), and the reason says which. An unknown id is exit 3.
- A key stays with its message: a `sendMessage` with the same `--idempotency-key` answers with the withdrawn one. Send
  a changed message under a new key.
- For a message in the turn inbox, use [`inbox cancel`](#inbox).

### inbox

```
seatd inbox send SEAT [--id KEY] [--from LABEL] [--program] [--now] [--wait] [TEXT... | -]
seatd inbox pending SEAT
seatd inbox status SEAT ID
seatd inbox cancel SEAT ID
seatd inbox now SEAT ID
seatd inbox stop SEAT
```

The turn inbox is a per-seat local socket (`<root>/inbox/<seat>.sock`) for eligible live seats: a non-shell PTY seat
whose profile has `inputBox`, or a supported pipe seat whose profile has `pipeInbox` (which receives input through its
program). For a PTY it holds a whole prompt while a draft or a question on screen would be disrupted, and enters it
when the input box or turn state allows. It uses filesystem permissions, not a token. Help: `seatd inbox --help`.

- **send**: `--id` defaults to a UUID, `--from` to `inbox` (both accept `=`). Words are joined; `-` or no words reads
  stdin to EOF. Blank text is exit 2. `--program` says a program wrote the message, not a person: a pipe seat's program
  is told so where its profile says how, and a PTY seat is typed the same words either way. The entire LF-delimited JSON request, including metadata, must fit in 65,536 UTF-8 bytes excluding the LF. Normally returns on `accepted`;
  `--wait` returns on `entered` or an earlier final receipt (not on the agent's reply). `--now` requests promotion
  after acceptance. A held terminal message takes priority once the box clears; it never displaces a draft, interrupts a later turn or overtakes a partially typed message. `accepted` means seatd
  took the message, not that the seat's program read it: the line under it names the `inbox status` command that shows
  how the message ended, and `--json` carries that command as `result.status`.
- **status**: how one message stands or ended. It reads the daemon's store over `seatd.sock`, so it answers after the
  seat ended too. It prints every answer seatd gave for the message, oldest first, and says whether the message is
  over. Exit 0 for any message seatd holds, exit 3 for an id it does not hold, exit 6 for one that ended `uncertain`.
- **pending**: `count` counts non-final items; `messages` holds receipt records and can contain more entries.
- **cancel** an item, request promotion with **now**, or ask the running turn to stop with **stop** (an interrupt
  through the inbox; the seat keeps running). On a pipe seat on an `agy` model with no turn running, **stop** also
  reaches each message the person sent that the translator holds and has not given `agy` yet: it gets one result saying
  it was stopped and does not run. Inbox and peer messages still run, and so do messages the launcher holds while a
  model switch is in progress, which only Desktop's Stop reaches. Cancelling a returned PTY item leaves its words
  in the input box.
  Control replies use `done` or `refused`. The socket also takes a stop of one background task, which has no command
  here: see [Turn inbox](agent-integration.md#turn-inbox).

```json
{"ok":true,"command":"inbox","action":"send","result":{"seat":"worker-1","id":"review-1","receipt":"accepted","ahead":0,"holds":[],"status":["seatd","--json","inbox","status","worker-1","review-1"]}}
{"ok":true,"command":"inbox","action":"pending","result":{"seat":"worker-1","count":1,"messages":[{"...":"..."}]}}
{"ok":true,"command":"inbox","action":"status","result":{"seat":"worker-1","id":"review-1","answers":[{"...":"..."}],"receipt":"settled"}}
```

Item receipts include `accepted`, `held`, `entering`, `entered`, `returned`, and finals `settled`, `unconfirmed`,
`uncertain`, `handled-at-desk`, `cancelled` and `refused`; not every item produces every receipt. A `held` receipt
has a `reason`; a pipe seat's message waits as `launcher-busy` or `launcher-not-asking` until the seat's launcher
takes it.

`uncertain` means seatd handed the message over and cannot tell whether the seat's program read it. seatd does not
send it again by itself, because the program may have read it. `inbox send --wait` then exits 6 and prints, on
standard error, what happened, the message, and the one command that sends it again under a new id:

```
✗ worker-1 may not have read message review-1
  seatd handed it to worker-1's program and saw no sign that the program read it.
  The message:
    Review the last commit
  To send it again under a new id:
    seatd inbox send --wait -- worker-1 'Review the last commit'
```

The second line depends on the reason the daemon gave: the seat ended, it stopped taking turns, its terminal stopped
taking keys, or the input box could not be read after Enter. Where sending again can only work later, the last
sentence says when. None of these lines is given to the seat.

With `--json` the same is one object. `result.resend` is the argv that sends the message again, text included:

```json
{"ok":false,"command":"inbox","action":"send","error":"UNCERTAIN","reason":"write-unconfirmed","hint":"To send it again under a new id: seatd --json inbox send --wait -- worker-1 'Review the last commit'","result":{"seat":"worker-1","id":"review-1","receipt":"uncertain","reason":"write-unconfirmed","detail":null,"text":"Review the last commit","resend":["seatd","--json","inbox","send","--wait","--","worker-1","Review the last commit"]}}
```

`inbox status` says the same of a message that ended `uncertain`, also exit 6, without the text: seatd keeps no text
of a message that is over. Its command has `<text>` where the words go, and its `result.resend` ends at the seat, for
the caller to add the text.

A seat whose run has recorded its [`done`](#done) is ending: a new message is refused with `reason` `seat-closing`
and nothing is typed or stored, while an id the inbox already took answers as before.

### waitFor and signalChannel

```
seatd waitFor CHANNEL [--timeout DURATION]
seatd signalChannel CHANNEL
seatd waitFor < request.json
seatd signalChannel < request.json
```

Named rendezvous channels for scripts. A signal wakes current waiters, or stays pending for the next waiter.
Channel names: 1–128 characters, first an ASCII letter or digit, then letters, digits or `._:-`.

- With no operands and no flags, each reads a JSON object from stdin: `{"channel":"ready","timeoutMs":5000}` for
  `waitFor`, `{"channel":"ready"}` for `signalChannel`.
- Wait timeout: default and maximum 300000 ms (5 minutes). A timeout is a result (`"signaled":false`), not an error.
- Results: `{"channel":"ready","signaled":true}` and `{"channel":"ready","woken":1}`.

```sh
seatd --json waitFor build-done --timeout 2m &
seatd signalChannel build-done
```

## Attach

### seatd attach

```
seatd attach SEAT [--raw] [--safe] [--read-only]
```

Takes over your terminal and connects it to the seat, with your terminal's native scrollback and mouse behavior.

| Option | Meaning |
|---|---|
| (default) | Interactive raw stream: your keystrokes go to the program. Opening or resizing any interactive attach can resize the shared PTY. |
| `--raw` | Explicit spelling of the default (`--unsafe-raw` is an older alias). |
| `--safe` | Sanitize output before it reaches your terminal (for example, filters program clipboard requests that raw attach passes through). Still interactive. |
| `--read-only` | Watch only: input is dropped (except the detach chord) and the shared grid is not resized; uses an independent viewport. |

Several clients can view the same seat at once. After a disconnect (for example a daemon restart), the CLI attempts
to reconnect unless it used a single-use attach token; input is dropped while reconnecting, and it gives up if the
returning daemon reports the seat unknown for about 10 seconds. `--json` is not accepted.

### seatd-attach

```
seatd-attach [--raw] [--safe] [--unsafe-raw] SEAT
```

The same attach runtime with a smaller parser: exactly one seat, switches before or after it. No `--root`, `--remote`,
`--json`, `--read-only` or help. Exit 0 on detach or seat exit, 1 on setup failure or lost connection, 2 on bad
invocation.

### Prefix key, detach and copy mode

The prefix key is **Ctrl-A** unless `SEATD_ATTACH_PREFIX` sets another: `^B`, `C-b`, or a non-whitespace literal
control byte (use `C-i` rather than a literal Tab). A plain printable letter is not accepted, and anything invalid
falls back to Ctrl-A.

| Chord | Action |
|---|---|
| `Ctrl-A` `d` | Detach (also works in copy mode). SIGINT/SIGTERM/SIGHUP to the CLI also detach. |
| `Ctrl-A` `Ctrl-A` | Send one literal Ctrl-A to the program. |
| `Ctrl-A` `[` | Enter local copy mode. |
| `Ctrl-A` `]` | Leave copy mode and return to live. |
| `Ctrl-A` then other key | Forwards both keys. A lone prefix is forwarded after 1 second. |
| `Ctrl-C` | Goes to the program on an interactive attach (never a detach); dropped on a read-only attach. |

**Copy and paste while attached:**

1. Press **Ctrl-A, then `[`**. The display stops updating for this viewer and application mouse modes are switched off,
   so your terminal can select text with the mouse.
2. Select and copy with your terminal's shortcut (usually **Ctrl-Shift-C**). Copy mode itself does not access the
   clipboard.
3. Press **Ctrl-A, then `]`** to return to live, then paste with your terminal's shortcut (usually **Ctrl-Shift-V** or
   **Shift-Insert**).

Copy mode freezes only your viewer; the program and other viewers keep running. Keys and pastes typed in copy mode
stay local. Outside copy mode the mouse belongs to the program, as in a plain terminal. Bracketed pastes are passed
through intact — text that looks like a chord inside a paste is never treated as one. Copy mode works on interactive
attaches with a non-Escape prefix; it is not available on `--read-only` attaches, nor when Escape is the prefix
(Escape + `[` begins ordinary terminal sequences). Whether
bracketed paste is active is up to the program.

### Workspaces

```
seatd workspace ACTION ...
```

Saved, tmux-like layouts of windows and panes over existing seats. Workspaces and windows are named by id or name;
pane and split ids come from `show`. Workspace options take a separate value (no `=`). Help:
`seatd workspace --help`.

| Action | Arguments |
|---|---|
| `list` | Human output shows panes per window; JSON returns workspace summaries with window counts. |
| `show WS` | Show one workspace's tree, ids and layouts. |
| `create NAME SEAT [--window NAME]` | New workspace on an existing seat (window default `main`). |
| `rename WS NAME`, `delete WS` | Rename or delete (seats keep running). |
| `window-new WS NAME SEAT` | New window on an existing seat. |
| `window-launch WS NAME SEAT [--cwd DIR] -- PROGRAM ARGS...` | Start a durable seat and open it in a new window (`--cwd` defaults to the caller's directory). |
| `window-rename WS WINDOW NAME`, `window-close WS WINDOW` | Rename or close a window (the program keeps running). |
| `pane-split WS PANE SEAT [--axis horizontal\|vertical] [--ratio R]` | Split a pane (default horizontal = side by side, ratio 0.5, range 0.1–0.9). |
| `pane-launch WS PANE SEAT [--axis ...] [--ratio R] [--cwd DIR] -- PROGRAM ARGS...` | Start a seat in a new split. |
| `pane-resize WS SPLIT RATIO`, `pane-close WS PANE` | Resize a split or close a pane. A workspace keeps at least one window and each window at least one pane; use `window-close` to remove a window's final pane. |
| `layout-save WS NAME`, `layout-restore WS NAME`, `layout-delete WS NAME` | Named layouts. |
| `attach WS [--window ID_OR_NAME] [--pane ID_OR_SEAT] [--read-only]` | Open the workspace interactively. `--read-only` allows navigation and zoom, not writing, resizing shared PTYs or editing the layout. |

For launch actions the seat starts before the workspace is edited, so a refused edit can leave the new seat running.

A seat [renamed](#rename) while it runs can be given by its new name or the one it was launched under. The workspace
shows and keeps the new one.

Keys inside `workspace attach` (after the prefix):

| Key | Action | Key | Action |
|---|---|---|---|
| `d` | Detach | `?` | Help |
| `o` / `O` | Next / previous pane | `h` `j` `k` `l` | Focus left/down/up/right |
| `n` / `p` | Next / previous window | `1`–`8` | Select window |
| `z` | Zoom pane | `c` | New window (prompts for a name and an existing seat) |
| `%` | Split right (prompts for an existing seat) | `"` | Split below (prompts for an existing seat) |
| `!` | Launch (prompts for `{"seat":"job","argv":["program","arg"]}`, optional `workDir`) | `H`/`L`, `K`/`J` | Move horizontal / vertical divider |
| `s` / `r` | Save / restore layout | `x` / `&` | Close pane / window (type `yes` to confirm) |

Escape cancels a prompt; any key closes help.

## Groups and resources

```
seatd groupSet GROUP [--memory-high SIZE] [--memory-max SIZE] [--cpu-quota PERCENT]
               [--tasks-max N] [--cpu-weight N] [--io-weight N]
seatd groupStatus GROUP
```

Groups place seats under a shared resource budget (a systemd user slice on Linux). Put seats in a group with
`--group` on `declare`, `start`, `seat` or in a `spawn` request.

- Group names: lowercase letters, digits and `_`, in dash-separated parts, at most 64 characters. Dashes form a
  hierarchy: `batch-nightly` is inside `batch`, so `batch`'s caps hold both.
- `SIZE`: positive whole bytes, or with base-1024 `K`, `M`, `G`, `T` suffixes (`512M`, `8G`). `PERCENT`: a whole
  percent of one CPU, 1%–100000% (`400%`). Weights: whole numbers 1–10000 before ceilings.
- The daemon enforces ceilings and refuses a cap above one, naming the setting. CPU and I/O weight ceilings default to
  100.
- An omitted cap is unchanged. `none` removes a limit or resets a weight to 100, only if the result is within the
  ceiling.
- Caps last until the user's service manager stops (for example a reboot); set them again afterwards.
- On macOS caps are not enforced; usage is measured only and `groupSet` is refused.

`groupStatus` shows caps, current use, and the seats in the group and its descendants.

```sh
seatd groupSet batch --memory-high 8G --memory-max 12G --cpu-quota 400% --cpu-weight 50
seatd groupSet batch --cpu-quota none
seatd --json groupStatus batch
```

## Remote

### --remote over SSH

```
seatd --remote DEST COMMAND ...
seat --remote DEST PROGRAM ...
```

Runs the same program installed on the remote host through OpenSSH, with the remote host's `PATH`, configuration,
working directory and credentials. Nothing is copied or installed, and no local token is forwarded. SSH keeps its
normal authentication and host-key checks. The relay quotes each argument for the remote POSIX shell; seat programs
themselves are still launched as argv.

- `DEST` is an OpenSSH destination (`user@host` or a configured alias); it may not start with `-`. Use
  `--remote DEST` or `--remote=DEST` before literal arguments or free-form text.
- Attach commands (`attach`, `start --attach`, `workspace attach`) request a TTY (`ssh -tt`); `seat` does so with
  terminal stdin unless detached, in JSON mode or showing help. Other commands use `ssh -T`, so run `top` from an
  interactive SSH session instead.
- Variables starting with `SEATD_`, `TORAD_FLEET_`, `TORAD_SEAT` and `TORAD_ATTACH_` are dropped before SSH runs.
- Invalid selectors exit 2 locally. Otherwise the exit status is SSH's (the remote command's), or 255 if SSH cannot
  start — in which case there may be no JSON envelope.

```sh
seatd --remote user@build-host --json list
seat --remote user@build-host htop
```

### seatd-web

```
seatd-web serve  [--root ABS_PATH] [--hostname ADDRESS] [--port PORT] [--public-origin ORIGIN]
seatd-web link   [--root ABS_PATH] [--role ROLE] [--control]
seatd-web revoke [--root ABS_PATH]
```

An optional browser gateway. The verb comes first; flags take a separate value. Bare `seatd-web`, `seatd-web help`,
`seatd-web -h` and `seatd-web --help` print usage.

- **serve** listens on `127.0.0.1:8789` by default. `--public-origin` takes a scheme, host and optional port, with no
  path, query or fragment (default `http://127.0.0.1:PORT`). HTTP is allowed on loopback only; for remote access use
  the HTTPS origin of your private reverse proxy.
- **link** prints a one-use invitation URL valid for 60 seconds. By default it watches as the `host` role;
  `--control` allows the selected role's core actions, not the local task-signal extension; `--role` selects a configured
  daemon role. Browser sessions last at most 8 hours and end when the
  gateway restarts. Treat invitations as credentials.
- **revoke** disconnects all browser invitations and sessions; seats keep running. Prints the count.

Exit 0 on success or help, 1 on any error (including bad usage). No JSON output. Setup is covered in
[deployment.md](deployment.md).

## Pipe seats: seatd-pipe

```
seatd-pipe [--name NAME] [--program WORD] [--group GROUP] [--kind interactive|worker] [--ephemeral] [--tag KEY=VALUE]... [--root PATH] [--tty] [--tty-size COLSxROWS] [--events NEW_DIR | --stream-v2 NEW_DIR] [--adapter NAME | --pipe-profile FILE] [--translator NAME] [--] PROGRAM [ARGS...]
seatd-pipe --subscribe DIR
seatd-pipe --sources-v2
seatd-pipe --read-v2 (DIR | --source UUID) [--after SEQ | --range FROM:TO | --snapshot [SEQ]] [--translator NAME]
seatd-pipe --recover-v2 DIR
seatd-pipe adapter test PROFILE RECORDING [--conformance]
seatd-pipe adapter build ADAPTER.ts OUT.js
seatd-pipe translator test PROFILE RECORDING
seatd-pipe --check --v2 NEW_DIR --adapter NAME [--translator NAME] -- PROGRAM [ARGS...]
```

Runs `PROGRAM` without a PTY while registering it on the roster as a *pipe seat*: listed, stoppable, and reachable
through the turn inbox where supported. The launcher relays standard streams and keeps an ordered,
private [v2 journal](pipe-stream.md) by default. Normal launches retain their original wire.
Selecting an [adapter or translator](pipe-drivers.md) explicitly starts a standalone driver.
[Managed launches](managed-pipes.md) are a separate daemon operation and never fall back to unseated execution.

| Option | Default | Meaning |
|---|---|---|
| `--name NAME` | generated | Full seat name. |
| `--program WORD` | program name | The program part of a generated name (does not change what runs). |
| `--group GROUP` | ungrouped | Resource group. In a seat, without `--adapter` or `--translator`, the program starts on the [CPUs named for the group](deployment.md#cgroup-limits-and-seat-groups), if any. |
| `--kind interactive\|worker` | `interactive` | Classification kind stored with the seat and surfaced in `list`, `status`, and `seatInfo`. |
| `--ephemeral` | off | Marks the seat as short-lived (`ephemeral: true`) so `seatd list --exclude-ephemeral` hides it. |
| `--tag KEY=VALUE` | none | Repeatable metadata tag (later values override earlier keys). Bounded to 16 entries, key `[A-Za-z0-9._:/-]{1,64}`, value 1–128 Unicode code points with no control characters or lone surrogates, and 256 UTF-8 bytes after `JSON.stringify(tags)`. |
| `--root PATH` | discovered | Daemon root. |
| `--tty` | off | Run the program on a terminal the launcher holds, 80 columns by 24 rows, and not on pipes. See [a program that needs a terminal](#a-program-that-needs-a-terminal). |
| `--tty-size COLSxROWS` | `80x24` | The same, on a terminal of this size: each from 1 to 999. |
| `--events NEW_DIR` | off | Publish [Pipe Events v1](pipe-events.md) in a new private directory. Raw I/O can contain secrets. |
| `--subscribe DIR` | separate command | Stream that launcher's events as NDJSON. No input or control access. |
| `--stream-v2 NEW_DIR` | automatic directory | Choose a new absolute directory instead. Mutually exclusive with `--events`. Keep journals, action payloads and owner tokens private. |
| `--sources-v2` | separate command | List automatic launches by source, including after exit. |
| `--recover-v2 DIR` | separate command | Take the abandoned writer lease, recover whole frames and mark any loss. Does not restart the child. |
| `--adapter NAME`, `--pipe-profile FILE` | none | Select a built-in adapter or resolved JSON profile. |
| `--translator NAME` | filter for a selected adapter | Select a consumer protocol. See [negotiation and replay](pipe-drivers.md). |
| `--read-v2 DIR` | separate command | Read v2 NDJSON live or after exit. Use `--after SEQ` for a cursor, `--range FROM:TO` for an inclusive range or `--snapshot [SEQ]` for state at a sequence. A last `--translator NAME` puts the frames in a consumer's words. Process coverage is partial. |

Options take a separate value (no `=`) and go before the program. Absolute paths are used as given, relative paths
containing `/` resolve from the working directory, and bare names use `PATH`. No shell is used; the daemon's launch
plan can wrap the command or add arguments. One file is the exception: an executable file that the system says is no
program it can run, a script with no `#!` line, is run by `/bin/sh`, as a shell runs it. If `--kind`, `--ephemeral`, or `--tag` is passed to an older daemon that
does not advertise `seat-classification`, `seatd-pipe` logs a warning to stderr and omits those fields so the program
still runs.

- A generated name that another seat took in the same moment is replaced by the next free one. A `--name` is not.
- If admission fails or no plan arrives within 5 seconds, a warning goes to stderr and the program starts
  **unseated**. If the start report is refused, the already-started child runs on unseated.
- A launch for a seat that is still ending waits for it. If that seat is stopped again meanwhile, the launcher says so,
  starts nothing and exits 143. A program that runs unseated by then is ended.
- If the seat's scope could not be made, a warning goes to stderr and the program starts unseated. This happens only
  on proof that the program has not run yet, so one that fails at once is never run a second time.
- The seated child's environment is yours minus `SEATD_*`, `TORAD_FLEET_*` and old seat-identity variables, plus the
  daemon's plan.
- SIGTERM, SIGINT, SIGHUP and SIGQUIT are forwarded, including one that arrives while the program starts. One that
  arrives earlier ends the launcher, and no program is started.
- A program that moves to another scope, as `seatd-pipe -- systemd-run --user --scope PROGRAM` does, keeps its seat until
  it ends. The seat then shows [`changedScope`](#list).
- After a daemon restart, the launcher tries to re-register a still-running child; a permanent refusal ends those
  attempts. A seat renamed with [`seatd rename`](#rename) keeps its new name through a reconnect and a
  re-registration. A queued message addressed to that
  episode waits up to the input wait window for re-registration. Only a matching continuous session
  can receive it. A replacement with the same name cannot. Check the original receipt before deciding
  whether to send again; a message already in flight may have reached the program.

| Exit | Meaning |
|---|---|
| program's code | Normal exit |
| 128 + n | Program died from signal n, or the launcher was sent it before the program started. 143 too when its seat was stopped before it started |
| 0 | Help (`-h`, `--help`, printed on stderr) |
| 2 | Bad invocation |
| 127 | Program not found, or could not be spawned unseated |

### A program that needs a terminal

A program that draws a screen, or asks whether it is talking to a person before it turns its interactive side on,
does nothing useful on pipes. With `--tty` the launcher opens a terminal, holds it, and starts the program on it. The
launch is the same pipe seat in every other way: the same journal, stream, adapters, translators and actions.

```sh
seatd-pipe --tty -- vim notes.txt
seatd-pipe --tty-size 112x35 --stream-v2 /run/user/1000/agent -- agy
```

- **Output.** A terminal is one stream. What the program writes to its output or its errors comes out as the
  launcher's standard output, and is recorded as `stdout`; nothing is recorded as `stderr`. The bytes are the
  terminal's own: line ends are a return and a line feed, and a program that draws a screen writes the escape
  sequences that draw it. The launcher reads no screen and answers no query the program sends the terminal. An
  adapter that wants the screen makes one from the bytes.
- **Input.** What the caller writes is typed, as keys. The terminal shows what is typed unless the program turned
  that off.
- **End of input.** When the caller's input ends, Ctrl-D is typed once: a terminal has no other way to say that
  nothing more will be typed. A program reading lines takes it as the end of its input, and a program reading keys
  takes it as that key. Keep the input open for as long as the program should run.
- **The program's end.** The program leads the terminal's session. When it ends, the system hangs the terminal up,
  as when a terminal window closes: what the program left running there is sent the hang-up signal, and the launch
  ends with the program's exit. On pipes, what a program leaves behind runs on. A process that must outlive a program
  on a terminal detaches itself from it (`nohup`, `setsid`), as from any terminal.
- **`TERM`.** The program gets the caller's `TERM`, or `xterm-256color` when the caller has none.
- **Size.** The terminal keeps the size it was started with.
- **Journal.** The program's `process` frames carry `terminal` with its `cols` and `rows`. A reader older than
  this field refuses those frames.

A leading `--agy` or `--codex` selects a Desktop bridge mode instead; a leading `--sync-agy [--watch]` mirrors
transcripts without launching a pipe seat, leaving out conversations held in an agent check's own folder. See the [Desktop Pipe Seats](https://github.com/torad-labs/seatd/wiki/Desktop-Pipe-Seats) wiki page.

### set-model, set-effort and answer

```
seatd set-model SEAT MODEL
seatd set-effort SEAT EFFORT
seatd answer SEAT [--tool-use ID] (--answers JSON [--annotations JSON] | --deny [--message TEXT])
```

All three act on a live Desktop pipe seat, named by seat name, alias or Desktop `local_…` session id, through the
`pipeControl` verb; a daemon that does not advertise `pipe-control` is not asked, and the answer is `unsupported`.
`set-effort` needs `pipe-control-effort` as well, so a daemon that predates it is told apart from a seat that refused
the level. If the launcher is busy or reconnecting, the request waits for the same session while connected.
Close the caller to cancel before pickup. Once picked up, a change can still take effect after disconnect.
When answering during reconnect, pass `--tool-use ID` so the answer can reach only that question.

`set-model` (also `setModel`) asks the target seat's own Desktop connection to call
`set_session_model` for `self`. Desktop applies its normal consent rules. On success the model chip and
stored model follow (`"via":"desktop"`, `"persistedInDesktop":true`). A refusal ends the operation. A switch sent
but not confirmed returns `"status":"uncertain"` and `"error":"UNCERTAIN"`. It may still take effect: seatd never
repeats it through another session or path.
That is also the answer while the switch waits for background commands or subagents of the running program, which it
would end: the person is asked in Desktop, and `answer` can answer that question (`Wait` or `Switch now`). The `reason`
says so, and names what runs.

If Desktop started a fork at a rewind point, a switch or rollback resumes the fork once the running program
has reported its new session ID. The replacement does not fork again or discard messages after the rewind.

`set-effort` (also `setEffort`) sets the thinking effort the seat runs at. `EFFORT` is the level the program itself
names (`low`, `medium`, `high`, `max`, whatever that program offers): seatd carries the word and holds no list of
levels, so a program's new level needs no seatd release. The launcher asks the seat's own Desktop session
(`set_session_effort` for `self`), so Desktop keeps the level (`"via":"desktop"`, `"persistedInDesktop":true`).
Desktop takes only the levels it knows, and a level it does not take is refused in its words. A change sent but not
confirmed returns `"status":"uncertain"`.

`answer` answers or denies the program's pending `AskUserQuestion` and closes Desktop's dialog. `--tool-use` (or
`--tool-use-id`) picks one prompt when more than one is open, by a unique tool use id or request id.
An ambiguous id answers nothing. `--answers` maps question text to answer text;
`--annotations` maps question text to `{"notes":"…"}`. A prompt is pending until it is answered, here or in Desktop,
the program cancels it, its turn ends, or the program is replaced; a prompt a subagent asked does not end with the
turn. The launcher's own question, whether a model switch or a clear may end what the program still runs, is
answered the same way; denying it is `Wait`. An answer is written only if its prompt is still pending at that moment. An answer that cannot be written within a few seconds is never written later and its prompt
stays pending, unless it fails with `"status":"uncertain"` and `"error":"UNCERTAIN"`: it was already being written and
may still land, so a caller does not answer again blindly.

```json
{"ok":true,"command":"setModel","seat":"worker","model":"claude-opus-4-6","via":"desktop","persistedInDesktop":true,"note":"…","result":{…}}
{"ok":false,"command":"setModel","status":"uncertain","seat":"worker","error":"UNCERTAIN","reason":"…","result":{…}}
{"ok":true,"command":"setEffort","seat":"worker","effort":"high","via":"desktop","persistedInDesktop":true,"note":"…","result":{…}}
{"ok":false,"command":"setEffort","status":"unsupported","seat":"worker","error":"UNSUPPORTED","reason":"…","result":{…}}
{"ok":true,"command":"answer","status":"answered","seat":"worker","requestId":"…","toolUseId":"toolu_…","behavior":"allow","result":{…}}
{"ok":false,"command":"answer","status":"not-pending","seat":"worker","error":"NOT_PENDING","reason":"no pending AskUserQuestion on seat","result":{…}}
{"ok":false,"command":"answer","status":"uncertain","seat":"worker","error":"UNCERTAIN","reason":"…","result":{…}}
```

A failure carries `status`: `unsupported` (the daemon, seat or launcher cannot do it), `uncertain` (sent, not
confirmed, may still take effect), `refused`, or for `answer` `not-pending`, and `error`, a code as
every command's is: `UNSUPPORTED`, `UNCERTAIN` or `NOT_PENDING` for a status the daemon answered with, else the daemon's
or the client's own (`BACKEND_DENIED`, `UNKNOWN_SEAT`, …). A program reads `status`, `error` and `mayStillLand`, never
`reason` or `note`: those are wording for people and change without notice. A refusal with a daemon's code changed
nothing when both the CLI and daemon support `uncertain`. One with the client's own `UNREACHABLE` or `PROTOCOL` says
nothing of what the daemon did. A v0.1.0 CLI or daemon uses the original failure response, with any warning in its
reason. Direct protocol 1 clients that can decode `status: "uncertain"` opt in with `acceptUncertain: true` in the
`pipeControl` arguments, alongside `seat` and `action`. Older daemons ignore this optional field; newer daemons
keep the original failure response for requests that omit it. `seat` is the seat a daemon's answer names; if no
result was returned, it is the seat as typed. A failure exits 4, or 3 for a seat that is not running.

### managed

```
seatd managed [--wait-ready | --wait-settled] < request.json
```

Sends one [managed-session](managed-pipes.md) request and prints the daemon's reply as one JSON line, so a program
that drives managed sessions needs no wire client of its own. The request is one JSON object on standard input,
exactly as `managed(client, request)` takes it: `launch`, `inspect`, `send`, `action`, `lookup`, `retire` and every
other `op` of [managed pipes](managed-pipes.md). Nothing of it is read from the command line, and no credential is
passed: the token comes from the root, as for every command, and the daemon checks the request as it checks any
client's.

```
echo '{"op":"inspect","launchKey":"claude:ID"}' | seatd managed
seatd managed --wait-ready < launch.json
seatd managed --wait-settled < retire.json
echo '{"op":"send","session":"claude:ID","id":"m1","text":"hello"}' | seatd managed
```

A message for a session goes to whichever launch [holds it](managed-pipes.md#one-owner-for-a-programs-own-session)
with `send`, which needs neither the holder's key nor its episode. The reply is `{receipt, launchKey, episode}`: the
input's receipt and the launch it went to. A holder that is still starting is waited for inside the call, so `send`
straight after `launch` goes through. An input the holder's launcher refused is a refusal (exit 4) in the launcher's
words. A `launch` on a held session is refused with the holder's key and status. The same `launch` with
`"takeOver": "KEY"` ends that holder and starts in its place, and its reply says what it ended in `tookOver`. If it
ended the holder and is refused all the same, the refusal's reason ends with what it ended.

| Option | Goes with | Meaning |
|---|---|---|
| `--wait-ready` | `launch`, `inspect` | After the first answer, ask `inspect` for that launch key again, ten times a second, until the receipt is `ready` with its `episode`, `child` and `generation`, or the launch is `failed`, `exited` or `settled`. Only the last receipt is printed. After a `launch` with `takeOver` it keeps the `tookOver` of the first answer. If a later asking fails, that first answer is still printed on standard output (as `result` under `--json`) beside the failure. |
| `--wait-settled` | `retire` | Repeat the same `retire`, ten times a second, until its receipt is `settled`. Only that receipt is printed. |

Neither wait goes with `send`: its reply is the input's receipt, and `lookup` with the `launchKey` it names says what
became of the input.

Neither wait has a deadline of its own: end the command to give up. A refusal while waiting ends it at once
with that refusal. With `--json`, the reply is the `result` of the usual envelope.

| Exit | When |
|---|---|
| `0` | The daemon answered; with a wait, the receipt is `ready` or `settled`. |
| `2` | Standard input is a terminal, is not a JSON object, or is not a managed request (the protocol reader's own words, such as `invalid managed pipe request`); a wait given with another `op`; both waits at once. Nothing was sent. |
| `4` | The daemon refused, with its code and reason (`BACKEND_DENIED` and `unknown managed launch` for a key the host does not have; `daemon does not advertise ...` for an operation the daemon lacks). Also `LAUNCH_ENDED`: under `--wait-ready` the launch ended without becoming ready. Its last receipt is still printed on standard output (as `result` under `--json`), and the message carries the receipt's `reason`. |

### Agent checks: seatd-pipe --check

```
seatd-pipe --check [HARNESS|AGENT] [--only QUESTION[,QUESTION...]] [--json] [--keep DIR] [--root DIR]
                   [--trigger install|agentChange]
seatd-pipe --check --status [--json] [--root DIR]
seatd-pipe --check --answer KEPT_RUN [--json] [--root DIR]
```

Plays the person's questions about a Desktop bridge against the real agent, through this build's own translator,
and says which pass. It starts the translator as Desktop starts it, with the agent on `PATH` and a recorder in its
place that passes every byte through and keeps a timeline, then sends each scenario's messages as Desktop sends
them. The questions, for `antigravity` (`agy`):

| Question | Asks |
|---|---|
| `turn-ends-at-reply` | After a reply with a background command still running, is Desktop told the turn ended, and is the next message read promptly? |
| `parallel-commands` | With several commands started in one step, one in the background, does the turn end at the reply? |
| `mid-turn-foreground` | Is a message sent mid-turn given to the agent and read promptly, with no background command? |
| `mid-turn-background` | The same while a background command runs. |
| `mid-turn-waiting` | The same while the agent waits on its background command. |
| `mid-turn-thinking` | Is a message sent while the agent thinks given to it at once, read at its next step, and shown to Desktop only when the agent reads it? |
| `send-now` | Is Send now on a message already handed over answered at once, and is a message sent after it given to the agent in the turn then running, without waiting for that turn to end? |
| `held-at-stop` | When the person presses Stop while the agent holds two messages it has not read, does each run once and show once, with one result for both? |
| `exit-holding` | When the agent ends while it holds a message it has not read, and is started again, does the message run once and show once, with one result for it? |
| `model-change-mid-turn` | When the person picks another model while the turn's command runs, is the change shown as waiting and made once that command ended, does the command run once, and is the message sent next held until then and answered by the new model? |
| `model-change-background` | When the person picks another model while a background command runs, is the change shown as waiting and made once the command ends, is the next message held until then and answered by the new model, and is the command's end still brought up? |
| `model-change-subagent` | The same while a subagent runs. |
| `model-change-stop-task` | After the person picks another model and effort while a background command runs, does Desktop's stop end that command, are the changes made once it ended, and does the session answer the next message as the model and effort picked? |
| `model-change-endless-now` | With a background command that never ends, another model picked and the next message held, does Switch now end the command, make the change and have the new model answer the message? |
| `model-change-endless-keep` | The same, when the person sends the held message with the model in force: is the change dropped, the message answered by that model, and the command left running? |
| `model-change-endless-wait` | The same, when the person waits: a minute on, is the message still held, the change still waiting, the command still running, and the card with the ways past the wait still open? |
| `starts-session` | When the person asks for a session in another folder, does it start on the agent's first call, with no permission card and no second call? |

Each question prints one line: `PASS`, `FAIL`, `UNANSWERED` (the agent did not do what the scenario needed, so the
question asked nothing) or `NOT APPLICABLE` (the agent has nothing the question is about, which neither passes nor fails
the run; `seatd doctor` names such questions), then each measure with its time and bound; a failed measure ends with what the message was
waiting behind when its bound ran out. `--json` prints the same as one JSON line.

`--only QUESTION[,QUESTION...]` plays the scenarios of the questions named and no other, in their usual order, which
saves the agent's quota while one behaviour is worked on. A name that is no question's is refused with the list of
them, and nothing is started. Such a run is partial. Its first line ends with the questions it asked (`asked only
...`), its last says how many others were not asked and names them, and `--json` and the run's record carry them as
`only` (`null` for a run of every question). A partial run is never the build's check, whatever it found: `--status`
and `seatd doctor` read the latest run of every question and name a later partial one beside it, the `install` and
`agentChange` triggers still find the build unchecked, and a triggered run with `--only` leaves no mark of a check
started. A caller that finds a check running joins its result only when both asked for the same questions.

`turn-ends-at-reply` and `parallel-commands` are also held to *the first message's own turn answered it*, judged from
the translator's driver witness ([pipe-interaction-identity.md](pipe-interaction-identity.md)): the one turn the first
message opened ended in success on the connection it entered on, its final reply said the word asked for, and Desktop
was given one result for that message that is no error. The same words in another turn never pass it. A kept run with
no witness, as every run kept before it, answers it as *identity unavailable*.

Giving a message to the agent is seatd's part, measured from Desktop sending it. Reading it is the agent's: an agent
reads a message that arrives mid-turn when the step it is in ends, before its next model step. So a mid-turn read is
measured from the end of the step the agent was in when the message was given (`read after the agent's "sleep 45"
ended`), against `afterStepMs`, and it must also come before the agent went on without it: before it took another model
step, whether that chose a call or none, before the turn's reply, and before the turn's end. A read that comes only
after one of these fails, saying which came first, whatever its time. The time from the send is printed beside it as
information and never judged, so a command or thought of the agent's own fails no question by its length, once it
ended.

The agent's steps are read from its own transcript, never from its output: `agy` holds its output back while a
background command runs. A background command can end while the agent is still choosing a status call. A model step
that chooses no call is a step too, however long the agent thinks in it: the transcript dates its record when it
started and writes it when it ended, so a read is measured from there (`read after the agent's "PLANNER_RESPONSE"
ended`). The agent is idle then, with nothing left to wait for, so that read has the short bound `readAfterUpdateMs`.
A message given while the agent was in no step is measured from when it was given, against `afterStepMs`. So is one
given in a thought that had not ended when the check stopped watching: the transcript shows no such step, and an agent
the translator left stuck looks the same, so a thought that outlasts the check fails the question.

The agent writes its transcript in batches at a step's boundary, so its order, not the time, tells whether a model step
came before the read. It cannot tell a read in the reply's step from one at the turn's end, as an idle agent reads a
message handed to it at the turn's end a fraction of a second later. There what Desktop shows decides: a read that
comes after the reply or the turn's end passes only when the later message's answer was shown before the turn's
result, that is, within the turn.

`mid-turn-thinking` sends its message 4 s into the thought the agent starts after its background command, and holds
the order, never the thought's length: the message is given within `givenMs`; the agent's transcript shows it read
as the step after the one it was in, with no step it started after the handover before it; the read comes within
`readAfterUpdateMs` of the end of the step it waited behind; and Desktop is shown the
message as taken in (its echo) no earlier than the read and within `echoMs` after it. The time from the
send to the read is printed as information, with the step it waited behind. The check data's `step` names the
transcript's records of the agent's own steps. What the agent is only told, such as that a background command ended, is
none, and neither is the error `agy` records when its model step came back empty: `agy` writes all that waited for its
step to end together, in the order it came.

`send-now` steers a message in 3 s after the background command started, waits until the translator handed it to the
agent, presses Send now on it, and 12 s later sends another message. Send now on a message the agent was given and has
not read takes it back and stops the turn, and the message opens the next turn, so the later message is sent while that
turn runs, not the first message's. It is held to *the steered message handed over* within `givenMs` of its send (Send
now is pressed once it was, or after that long), *Send now answered* within `answerMs`, and the later message *given to
the agent* within `givenMs`. Whether a turn was open as the later message was sent is read from the driver witness: its
last turn record by then says `opened`. Where it says `ended`, or there is none, the run asks nothing of the later
message and is unanswered.

`held-at-stop` sends two messages 4 s into the same thought, each asking the agent to run `echo` with the message's own
marker, and presses Stop 2 s later, before the agent reads them. It is judged by counts over the whole run, never by
time: each message's command started exactly once, Desktop shown each message as taken in exactly once, and one result
for the turn they make, naming the first of them, not an error, with the agent's answer shown to Desktop before it. A
run in which the agent read either message before the Stop asks nothing and is unanswered.

`exit-holding` sends one such message 4 s into the same thought and, 2 s later, before the agent reads it, ends the
agent as a person's kill would: a stop signal to the recorder, which passes it on. The translator starts the agent
again on the conversation and gives it the message again. It is judged as `held-at-stop` is, by counts: the message's
command started exactly once, Desktop shown it as taken in exactly once, and one result naming it, not an error, with
the agent's answer shown before it. A run in which the agent read the message before it ended asks nothing. Whether an
agent started again also reads the copy the one before it kept is not judged.

The seven `model-change` questions pick another model with Desktop's own request while the agent has work running, then
send the next message. The model is the first Desktop was offered when the session opened that takes an effort and is
not the one in force (the launch's, until a change is answered with success), so no model is named in the check. One that
takes no effort, as agy's orchestrators, runs on another model, which the transcript names in its place. An agent whose
list holds the model in force and no other that takes an effort is `NOT APPLICABLE`, and is sent nothing; any other list
with nothing to pick, an empty one or one without the model in force, fails.

An agent such as `agy` takes its model only as it starts, and one conversation has one of it. So a change asked for
while work runs waits for that work, and the message sent after it is held until the change is made. Every one of these
questions is held to that:

- *The change shown as waiting*: Desktop is sent the card of the change, naming the model picked, within `answerMs` of
  the request. The check answers the card as a person who waits: `Wait` where the card offers it, and the card that
  stays after, with the two ways past the wait, is left open.
- *Model change answered* (and *effort change answered*): each request is answered with success no sooner than the
  work ended, and within `answerMs` of it. Where the agent still ran a turn from that end, as the one in which it
  speaks of it, the time counts from that turn's end, since the agent is not at rest before. An answer that came before
  the work ended fails, saying by how much. A refusal fails the question however soon it came, and its words are in the
  line, though the work had ended by then; the same holds for Send now and for the stop of a task.
- The next message is *held until the change was answered* (the driver witness shows the agent given it no earlier),
  *given to the agent once the change was answered* within `givenMs`, counted from that answer or from the send where
  the person sent it after, and *read after it was given* within `readMs`.
- *The reply after the change* is run by the model picked: that is read from the agent's transcript (the check data's
  `stepModelField` names the field of a model step's record), since Desktop being told of the new model does not show
  which one answered; Desktop must be shown the reply under the model picked too.
- The agent must read each message once, Desktop must be shown each as taken in once and be given one result for each
  message, in a turn of its own (`model-change-mid-turn` allows one more shape, below), and no turn of the scenario may
  end in an error.

Desktop's lines are dated as the check read them and the driver witness as the translator kept it, so two such times
count as one moment within `times.sameMomentMs`. A change that finds the work over is answered at once, within `answerMs`
of the request, and asks nothing.

In `model-change-mid-turn` the work is the turn's own command, which ends as the transcript's record of it ends, or at
the first message's result where the transcript shows no end. An answer before that end fails. The agent then still
writes its reply to the first message and is at rest once Desktop was shown it, so the answer must come within
`answerMs` of the later of the two; one that came before the reply was shown counts as 0 ms. The turn's command starts
once and Desktop is told once that it finished. The message sent into that turn either has a result of its own, one for
each message, or joined the first message's turn: no result names it and its reply was shown before the result that
names the first, which is then the *one result for the turn*. A later message with neither fails. In the background
questions the work must start once, and its command must not be run again after
the change, by the agent or a subagent of its; a subagent whose work it is runs it once. Desktop must be told once that
the work ended as it should, no sooner than its command takes (`backgroundMs`), and the agent must speak of that end
within `broughtUpMs`; words that hold what the next message asked for are its answer, and no word on the end.
`model-change-stop-task` changes the effort with the model, and looks at the run's processes: one runs the command as its
stop is sent, none within `stoppedMs` after, Desktop is told once that it stopped, both changes are made at that end, and
none runs it once the next message was answered, as that message is what starts the agent again. Work that had not
started at the change, or had ended by then, or a command whose time was up before its stop, asks nothing.

The three `model-change-endless` questions leave the check data's `endlessCommand` in the background, which never ends,
so the change is made only by what the person chooses. The check leaves the change's own card open and sends the next
message. The translator must then write a card for that held message within `answerMs` of it (*the card written for the
held message*), which offers `Wait`, `Switch now` and `Send with` the model in force, and the check answers that one:

- `model-change-endless-now` picks `Switch now`: none of the run's processes runs the command within `stoppedMs`
  of the choice, Desktop is told once that it stopped, the change is answered with success at that end, the held message
  is given, read and answered by the model picked, and the command is not started again.
- `model-change-endless-keep` picks `Send with` the model in force: the change is answered as cancelled within
  `answerMs` of the choice (*the change dropped*; an answer of success fails, and so does any other refusal), the held
  message is given and read as above and answered by the model in force, at its effort and shown under it, the command
  still runs at a look taken after that message's result, and Desktop was told no end of it.
- `model-change-endless-wait` picks `Wait`: a card with `Switch now` and `Send with`, and no `Wait`, is sent within
  `answerMs` of the choice (*the card that stays after Wait*). Then nothing may move for `times.heldMs`: at the look that
  ends the hold that card is neither answered nor withdrawn, the agent was not given the held message, which has no
  reply and no result, the change is not answered, and the command runs. A hold watched for less than `heldMs` leaves
  the question unanswered.

Each of the three leaves nothing running. Once it is done watching, the check drops a change whose card is still open,
by that card's last choice, and stops a command Desktop was told no end of with Desktop's own stop of its task. Nothing
from that stop on is judged.

`starts-session` asks the agent for a session in `/tmp` through `start_session`, a tool Desktop itself serves. The check
serves it in Desktop's place and starts nothing. It keeps Desktop's rule: a call is taken only when Desktop's
`PreToolUse` hook ran for it, under the same tool-use id, and is refused in Desktop's words otherwise. The question
passes when the first call was taken, it was the only one, Desktop was asked no permission card for it, and it came
under the id the hook was given. A refusal's words are in the line, and a second call that works does not mend it. A
call the agent made that never reached Desktop fails; an agent that never called the tool leaves the question
unanswered. The server and the hook are there from the session's start, in every scenario; only this one uses them.

After each scenario the agent must come to rest. A turn that does not end even after the check presses Stop, or an agent
that keeps working, fails the scenario it is in, the last one too; a turn that ended only because of that Stop leaves it
unanswered.

An agent whose account runs out of quota refuses its turns, whatever seatd does. When an error result of a scenario holds
the check data's `outOfQuota`, its question is `UNANSWERED` with the agent's own words, which say when the quota is back,
and no further scenario is played. Run the check again then. A first message whose turn ended without what the scenario
waits for is not waited on: the line says so, with the error that ended it.

A complete run with agy 1.6.4 took about fifteen minutes in one conversation, with 28 user messages, before the three
`model-change-endless` questions; they add six messages and about three minutes, one of them the `Wait` question's
hold. Counts and durations vary with the agent. The agent
runs only `sleep` and `echo` commands. It runs in a private folder of its own, with its own Claude config folder. When it ends, its lock is given back and every
process it started is ended, and that folder is removed unless `--keep DIR` keeps it or a process of the run outlived its
end. The first stop signal is acknowledged on stderr, and the run ends as usual. A second stop signal ends the run at once: it kills every process of the run it has seen (each as it was seen, by
pid and command line), gives them up to a second to go, removes the folder and exits 130, without asking the agent's
delete. Each read of the process table it makes is given three seconds; if `ps` cannot be read in that time, it ends
the translator through its own handle, kills those of the run the last reading (taken every two seconds while the run
goes on) showed running, on Linux only each that still has the start time that reading saw, leaves the folder with a
note naming them as not confirmed ended, or saying that no reading had finished, and still exits 130. A folder left any of these ways is named on
stderr with what may still run, since that may still use it, and holds a note of who its run was. The next check's start removes such a folder once it can prove that run
is gone: its own process and every process of it the run knew have ended (by pid and command line) and, on Linux, no
process carries its mark. A run killed outright writes no note, and its folder stays for you to remove. A kept folder holds the timeline, the recorder's wire record, the translator's stderr and the scenario runs (`runs.json`). Every line is scrubbed of credentials as it is written (a
header, field or environment entry named as one, a `Bearer` or `Basic` value, a token in a URL); the bytes between the
translator and the agent pass unchanged.

**Each run leaves one conversation in agy's own history** until agy deletes it. The check never writes agy's files or
its index of conversations; only agy knows which of them a conversation is. A run that is not kept asks agy itself,
with the command the check data's `forget` names (for agy, `agy conversations clean --yes <id>`, with the id agy gave
the run's conversation as it started), and agy removes the conversation's file, its annotations and its index rows together; agy
itself keeps the conversation's `brain/<id>` folder and its cached metadata. The delete is asked once per run, however
many stop signals arrive, and has an end the check controls: it is ended after `times.forgetMs`, and a process it
leaves holding its output never holds the run. The delete is started with the translator's environment: seatd's
variables (a seat's identity and token among them) and the calling session's are not passed to it, so a check run
from inside a seat hands the agent none of that seat's. A first stop signal lets the run end in order and write its
record; a second ends it at once, ending the delete, and the record says the conversation may still be there. Either
way the run gives its lock back and exits 130; the run takes its stop signals before its lock, so a signal at any
moment the lock is held ends it this way. A kept run asks nothing, so its conversation stays, and so does a run a
process of which outlived its end, since agy may still be writing that conversation. A run whose end fails part way
still writes its record, saying the conversation was not deleted and why. A run that ends before agy named the
conversation it may have opened records one with no id, not deleted; it can be found in agy's list by its first
prompt. The run's record (`conversation` in `<root>/agent-checks/<harness>.jsonl`) and its report name
that conversation and say whether agy deleted it, and why not; when the delete fails, agy's words go to the run's
stderr. Every
prompt's first line begins `Seatd check`, so the conversation is recognizable in agy's list. To remove one yourself:

```
agy conversations clean <id>
```

**A kept run is private.** Only credentials are scrubbed. It holds your home path and folders, the agent's whole
conversation, and the context the agent loaded (such as its list of skills), and the translator's stderr is kept as
text. Keep it on the machine that made it to read or answer again; do not publish it, attach it to an issue, or use
it as a test fixture.

The folder the agent works in holds a `.seatd-agent-check` mark, and `seatd-pipe --sync-agy` copies no conversation
from a marked folder, so a check's conversation never joins the person's project list. Every process the run started
is ended when it ends: those under the translator by pid and command line, read every two seconds, and on Linux
also those the system gave to another parent, by the run's own environment mark, `SEATD_AGENT_CHECK_RUN`. So on
Linux only a process that both clears its environment and leaves the translator's tree within two seconds of
starting can outlive a run. macOS shows no other process's environment, so there any process that leaves the tree
within two seconds of starting (a background command whose shell exits at once) can. A process of the agent's own
program that the run's recorder did not start is never ended: an agent may start a server of its own that other
sessions then share, which carries the mark. The outcome is appended
to `<root>/agent-checks/<harness>.jsonl` with the agent's version and file and this build's version, commit and
file. One run of a check holds its lock at a time. A lock is put in place already holding its holder's pid, and one
whose holder has died is taken over by exactly one run; a run that died while taking one over is taken over the same
way, so no run is refused for good by one that is gone. A lock is written under a draft named for its writer's
pid first; a draft whose writer died before putting it in place is removed by the next run.

`--answer KEPT_RUN` starts no agent: it answers a kept run's questions again from its timeline with the check data in
force now, so a changed bound or rule can be judged against what was once measured. Its exit is a run's.

The scenarios, prompts, what counts as read (a transcript record rule) and every bound are data: the built-in check
in the pipe, overridden by `pipeHarnessMap.harnesses.<id>.check` in `<root>/harness-profiles.json`
([harness-profiles.md](harness-profiles.md)).

`--status` runs nothing: it reads the records and says, for each check, whether the agent as installed passed on
this build and when, failed (naming the questions), changed since its check, or was never checked on this build. Only
a run of every question counts; where the latest run on this build asked some questions by name (`--only`), the line
adds when, which, and how it ended, and that it is no check of the build. An
agent that is not installed is an ordinary line, not a warning: most people never run one. Check data that does not
read (a malformed override, or a profiles file the daemon would refuse) is a `check-data` warning saying what is wrong,
since a check it names is not run, by a person or a trigger. On Linux it also says which running `seatd-pipe`
processes run the installed file as it was before it was replaced on disk (`/proc/<pid>/exe` shows it deleted), and
counts apart those that run an install at another path or whose file cannot be read, such as another user's.
[`seatd doctor`](#doctor) shows these lines.

Live checks use real agent turns. Both automatic triggers are off by default. A manual
`seatd-pipe --check` works with either setting. To opt in, enable the relevant switch in the
[agent check profile](harness-profiles.md).

- `--trigger install` requires `onInstall: true`. An installer can request it for a build that has
  yet to be checked with the installed agent. Neither `seatd upgrade` nor the shipped installer starts it.
- `--trigger agentChange` requires `onAgentChange: true`. A translator starting for a session launches it,
  detached, when the agent's file changed since its latest check and no run was started for that file yet. A root
  with no record is left to the person or their installer, so a session never starts the first check. Its output is
  appended to
  `<root>/agent-checks/<harness>-agentChange.log` (and `-agentChange-errors.log`), so a second start never cuts
  the first's. Each file is created readable and writable by its owner alone (0600) whatever the umask, so the next
  start can open it. Such a run is unseen, so when its errors log changed after the check's latest run began, the check's
  `doctor` line names that file (such as a conversation agy could not delete); a later run of the check clears it.

| Exit | Meaning |
|---|---|
| 0 | Every question passed, or the start was not due |
| 1 | A question failed or went unanswered |
| 2 | Bad invocation or no root |
| 3 | The agent could not be run, another run holds the lock, or a process outlived the run |
| 130 | A stop signal ended the run; its record was written and its lock given back, and no further check is run |

## Programs

`run` submits one verified program to the daemon. Use `--command` or `--` for literal argv, `--program` for a declaration or plan. An executable path wins over a document-like suffix unless explicitly selected as a program. A command returns after durable terminal binding, not after exit. `check` reports whether the objective was independent, derived from source or embedded in a plan.

`ps` and `stop` use the caller’s credentials. A live seat drives a program root as the host does, and `inspect` names the seats that started or changed a run. A seat a program itself started drives the runs it starts and has lifecycle access to the rest, as a role's token sent without `--role` has: no host history or administrative authority. An attach token remains scoped to its own seat. Use `cancel ID` to target a program explicitly. Use `show ID` for the full journal, `inspect ID` for outstanding work and `reconcile ID` for interrupted work.

- `batch PLAN WORK --id ID [--objective FILE]` admits a checked worklist (`--objective` is optional when embedded in `PLAN`); `withdraw ID SLOT` cancels one item and `abandon ID SLOT ORIGINAL-RUN` frees a retired disputed slot.
- `link attach ID PORT TRIGGER REVISION PLAN` registers a child (programs can also dynamically `attach` runtime-authored `Source`/`ProgramPlan`s and multi-slot `Batch`es directly from rules). Use `link links ID`, then `link trigger ID PORT TRIGGER EPOCH` or the handover commands. `link cancel ID PORT TRIGGER EPOCH` targets just one child.
- `tap subscribe ID PROFILE [--slot SLOT]`, `tap annotate ID RECORD` and `tap revoke ID SUBSCRIBER REVISION [--slot SLOT]` administer readers. Use `events` for delivery and acknowledgement.
- `choose ID [SELECTION.json] [--slot SLOT] [--role ROLE] [--served-checkpoint CHECKPOINT]` reads or answers a pending decision on a run or batch slot. `decisions ID [--slot SLOT]` displays the recorded answers.
- `awake ID TOKEN PAYLOAD [--awakeable-id ID]` resolves a waiting `ctx.awakeable` callback token from an external trainer, service or script (`PAYLOAD` may be inline JSON or a `.json` file).
- `keyed ID SCOPE KEY EVENT PAYLOAD [--event-id ID]` delivers an idempotent external event into a `scope.keyed` partition (for example, a completed tracking run or per-category signal).
- `review [--jsonl] --cwd DIR [--sealed PATH] [--read-only-from DIR] [--verdict-option VALUE] [--instructions TEXT] [--tries PATH] [--logs PATH] [--data PATH] [--mlflow URI] [--history PATH] [--skill PATH] [--model MODEL] [--effort LEVEL] [--max-turns N] [--timeout-ms MS]` runs a read-only, OS-confined (`bwrap` / Seatbelt) training-audit review on owned hosts only, masking sealed splits and returning one validated JSON finding (or fail-open skip envelope) for `@seatd/gym`'s `trainingReview`.


A program can be an ordinary executable or a set of rules that reacts to events. A workflow is one use of a program. Start the daemon once. Use the same root for processes, runs and operator decisions.

```sh
seatd run --id console bash
seatd ps
seatd attach console
seatd stop console

seatd run PROGRAM.ts SUBJECT --id ID
seatd run PLAN.json SUBJECT --id ID --objective OBJECTIVE.json
seatd inspect ID
seatd replay ID
seatd choose ID --role ROLE
seatd choose ID SELECTION.json --role ROLE
seatd events ID SUBSCRIBER REVISION AFTER LIMIT --role ROLE
seatd events ID ack SUBSCRIBER REVISION THROUGH --role ROLE
seatd stop ID
```

Capitalized words stand for your values. Put `--root DIR` before the command. For an ordinary executable, put Seatd options before the executable; following words are its arguments. Use `seatd run -- ./tool.ts` to launch an executable whose name looks like a declaration. Use `seatd list` or `seatd ps` for the roster. Use `seatd send NAME TEXT` for a message, not a policy selection.

### Work with files offline

```sh
seatd build PROGRAM.ts -o PLAN.json --map MAP.json
seatd check PROGRAM.ts
seatd check PLAN.json --objective OBJECTIVE.json
seatd test PLAN.json FIXTURES.json >history.json
seatd replay PLAN.json history.json
```

Build writes the plan to stdout when you omit `-o`. Source inputs evaluate trusted TypeScript. Check and test can take a source file or compiled plan. Use the original plan for replay. A matching launch can use its embedded objective; an independently supplied objective takes precedence. Never use a proposed child's own objective as its parent's grant.

See [Dispatch](../wiki/Dispatch.md) for fixture input and [the Program SDK](program-sdk.md) for subscriptions, budgets and evidence.

## Maintenance

### doctor

```
seatd doctor
```

Runs eight checks in order, then, for an installed `seatd`, the agent lines below, and lists all failures:

| Check | What it verifies |
|---|---|
| `socket` | A root was chosen and `<root>/seatd.sock` exists and is a socket. |
| `token` | The selected token source exists and is readable (its value is never printed). |
| `hello` | An authenticated protocol 1 handshake succeeds. |
| `capabilities` | The daemon advertises `attach-event-diverged`, `attach-stream`, `viewport-attach`, `write-enc`, `seat-lifecycle`, `seat-messaging` and `seat-status`. |
| `profiles` | Harness profiles: a verdict, the profile count, and any warnings or model switches — from the daemon's own `harnessProfilesCheck` when available; otherwise, when the root is known, a local check of the built-in names, `SEATD_HARNESS_PROFILES` and `<root>/harness-profiles.json`, labeled as not the daemon's verdict. |
| `holder` | The terminal holder answers at `<root>/holder.sock`. It fails when neither it nor the daemon is running, and warns when the daemon answers without one (`SEATD_TERMINAL_HOLDER=off`). |
| `systemd` | On Linux, this shell reaches the user's systemd, through which every seat's scope starts. An unreachable bus or a missing `systemd-run` warns; a Mac needs none. |
| `build` | The daemon is this seatd's build, as its `builds` verb names it. An install replaces files, not running programs, so a daemon a restart missed, or one older than build identities, warns with the command that restarts it (no seat ends while the holder runs). The holder's build is said on the same line and never warned of: it keeps its build across daemon upgrades by design, and the daemon refuses a holder of another holder protocol at its welcome, so the holder it names always serves it. Builds run from source are not compared, and a daemon that lists `builds` but could not be asked is skipped with the reason, never taken for an older one. Commits are compared whole and shown by their first seven characters. |
| `rosetta` | Only on a Mac with Apple silicon where Rosetta 2 translates some of seatd: whether this `seatd` is an Intel build, and which of your running seatd programs are, by pid. It names the step that changes each, and only warns. |
| `agent-check`, `pipe-builds` | Only for an installed `seatd` with `seatd-pipe` beside it: what that pipe's [agent checks](#agent-checks-seatd-pipe---check) found for the agent and build installed now, and whether running pipe sessions run a build replaced on disk. These lines only warn. |

A check that depends on a failed one is `skipped`; a warning does not fail `doctor`. Each failing or warning check
carries a `remediation` that names what to run on this host, and the result lists the `startOrder`. A start command
is named only for a service that is installed: where the user manager does not know the holder's or the daemon's unit
(Linux), or its launch agent is not in `~/Library/LaunchAgents` (macOS), the step says the seatd service is not
installed and points to the install steps in [deployment.md](deployment.md); for the holder it also offers running
`seatd-holder` by hand. When doctor cannot ask (no user bus or `XDG_RUNTIME_DIR`, no `systemctl`, or a manager that
does not answer within a few seconds) or there is no absolute `HOME`, it prints the start commands as before. When
something answers on the socket with a reply that is not seatd's hello, `hello` fails saying a daemon that is not
seatd answers on this root's socket, naming the root and the socket, and the step is to give seatd a root of its own
or retire that program, then install or start the seatd service. When a seatd daemon answers with another protocol
version, `hello` keeps `PROTOCOL: unsupported protocol version: N` and says to install the CLI and the daemon from the
same release. `doctor` does not reload profiles or start a test program; it asks `seatd-pipe --check --status`, which
reads records and runs no agent.

```json
{"ok":false,"command":"doctor","error":"DOCTOR_FAILED","reason":"3 of 8 checks failed: socket, token, holder","result":{"checks":[{"name":"socket","status":"fail","detail":"no socket at .../seatd.sock; is the daemon running?","remediation":"start the daemon, holder first: ..."},{"name":"token","status":"fail","detail":"no host token at .../host.token","remediation":"start the daemon, which writes host.token; ..."},{"name":"hello","status":"skipped","detail":"needs the socket","remediation":null},{"name":"capabilities","status":"skipped","detail":"needs the hello","remediation":null},{"name":"profiles","status":"ok","detail":"built-in profiles (no harness-profiles.json) (read here: no daemon answered to judge them)","remediation":null},{"name":"holder","status":"fail","detail":"no holder at .../holder.sock; seatd-holder starts first, then seatd-daemon","remediation":"start the terminal holder before the daemon: ..."},{"name":"systemd","status":"ok","detail":"not needed: seats here run in session containment","remediation":null},{"name":"build","status":"skipped","detail":"needs the hello","remediation":null}],"startOrder":["seatd-holder","seatd-daemon"]}}
```

Exit 4 if any check fails, otherwise 0.

### version

```
seatd version
```

Human output prints the CLI version and its build, the daemon's protocol version and capability count, or why the
daemon was unreachable, and the daemon's build, marked when it is not this seatd's, and its holder's, said as kept by
design when it differs. JSON adds this build's `commit`, its `build` (a build as the `builds` verb names one, see
[agent-integration.md](agent-integration.md#handshake)), `platform`, `arch`, `bun` and the `protocol` it speaks, the
`capabilities` this build's daemon advertises, the database `schema` its daemon opens (the `seatd.db` schema it
migrates to; it refuses a database at a higher one), whether the `screenLibrary` beside this build loads here
(`{"loads":true,"path":"..."}` or `{"loads":false,"reason":"..."}`), and the running daemon's capability names; an
unreachable daemon is
`{"reachable":false,"reason":"...","hint":"...",...}`. `daemon.build` and `daemon.holderBuild` are the builds its
`builds` verb names, `null` where it names none; `daemon.version` is the version its build names, `null` for a daemon run from
source or one older than build identities. `seat`, `seatd-daemon`, `seatd-holder`, `seatd-pipe`, `seatd-web`,
`seatd-workflows`, `seatd-attach` and `seatd-send` also answer `--version` with their version on the first line
and their build on the second; `seatd` itself has no `--version` and answers `seatd version`. Always exit 0.

```json
{"ok":true,"command":"version","result":{"version":"...","commit":"...","build":{"kind":"built","version":"...","commit":"...","dirty":false,"bun":"...","id":"..."},"platform":"linux","arch":"x64","bun":"...","protocol":1,"capabilities":["attach-event-diverged","attach-stream","..."],"schema":36,"screenLibrary":{"loads":true,"path":"/home/me/.local/lib/seatd/libseatd_screen.so"},"daemon":{"reachable":true,"protocolVersion":1,"capabilities":["attach-event-diverged","attach-stream","..."],"version":"...","protocol":1,"build":{"kind":"built","...":"..."},"holderBuild":{"kind":"built","...":"..."}}}}
```

**Checking compatibility from another program.** A program that runs seatd (Splice, a script, a service manager)
identifies the build by `result.version` and judges what it can do by `result.capabilities`: the exact list, in hello
order, a daemon of this build says hello with. It is read from the binary itself, so it needs no daemon running, and
it equals `result.daemon.capabilities` whenever this build's daemon answers. Require the capability names your program
uses, never a version range or a file checksum: a version names exactly one build, and every release is a new version
(see [CONTRIBUTING.md](../CONTRIBUTING.md#versions-and-releases)). `result.daemon.capabilities` is what the daemon
running now offers, which differs from `result.capabilities` while an older daemon still runs after an upgrade.

### upgrade

```
seatd upgrade [--check | --to <version> | --rollback] [--abandon-legacy-workflows]
```

Moves the installed seatd to a newer published release while seats keep running. With no flag it installs the latest
release; `--to v0.2.0` installs that version, older or newer; `--rollback` puts back the build the last upgrade or
rollback replaced. `--abandon-legacy-workflows` overrides only the refusal for active legacy v1 workflows or an
unreadable `workflows.sqlite` (leaving those legacy v1 runs unable to resume in place); it never bypasses `seatd.db`
schema downgrade checks (`DATABASE_NEWER`). `--check` only says whether a newer release exists, exit 0:

```json
{"ok":true,"command":"upgrade","result":{"current":"0.1.0","latest":"0.2.0","newer":true,"recovered":null}}
```

**Where releases come from.** `https://seatd.torad.ai/releases`, a public download that needs no login. GitHub has the
same files: if that address is down, set `SEATD_RELEASE_URL=https://github.com/torad-labs/seatd/releases`.
`SEATD_RELEASE_URL` names another base serving the same paths: `<base>/latest` redirecting to `<base>/tag/v<version>`,
and each file at `<base>/download/v<version>/<file>`. The base must be `https://`; plain `http://` is accepted only
from this machine (`localhost`, `127.0.0.0/8`, `[::1]`), and anything else is `RELEASE_URL_REFUSED`. Each redirect a
download follows is held to the same rule: one to plain `http://` elsewhere is `RELEASE_UNREACHABLE`, and nothing is
fetched from there. What the check
protects against: the archive's sha256 must match the one the release's `sha256sums.txt` gives it, which catches a
truncated or corrupted download and a mirror serving a different file than the release lists. What it does not:
`sha256sums.txt` comes from the same place as the archive, so whoever controls that place (seatd.torad.ai, or
the base you named) controls both. The release workflow also publishes a build provenance attestation for each archive
on GitHub, apart from both; `seatd upgrade` does not verify it, as that would need a verifier seatd does not ship. To
verify it yourself before upgrading: `gh attestation verify seatd-<version>-<platform>.tar.gz --repo torad-labs/seatd`.

**Which folder.** The folder the running `seatd` really lives in, every link followed: `~/.local/lib/seatd` for an
install made as the README shows. It must be an installed release, `seatd` with `libseatd_screen.so` (`.dylib` on
macOS) beside it; a lone copy of `seatd` elsewhere, or a run from source, is `NOT_INSTALLED` and nothing is made
beside it. A folder another program installed and updates, marked with `.managed-by` (see
[deployment.md](deployment.md#installing-seatd-on-its-own)), is `MANAGED_INSTALL` in every mode, `--check` included
(which still reports the newest release in `result`): the message names that program and the command that updates it.

**An Intel build on Apple silicon.** Rosetta 2 runs one there, more slowly, and a program in one of its seats that is
built for both runs as Intel too. The archive fetched is the machine's own (`darwin-arm64`), whatever the build in
place is of, so the version already installed is then a change and not "nothing to do". `--check`, and the change
itself, say so under `platform` (`{"from":"darwin-x86_64","to":"darwin-arm64"}`), as does a `--rollback` that puts the
Intel build back; it is there only in this case. An
Intel build newer than the latest release stays until a release catches up with it. Then restart the daemon by hand, as
with any upgrade on macOS. That makes the daemon native, but the holder starts the terminal seats' programs, so new
seats still run as Intel until it is restarted too, which ends every seat it holds; do that when none is in use.
`seatd doctor`'s `rosetta` line says what is still running as Intel.

**One run at a time.** A run takes the folder's lock (`.seatd-upgrade.lock`, an empty SQLite file whose lock the
system drops when the process ends, however it ends) before it fetches anything; a second writer waits and checks what was installed after the first one exits. Ctrl-C cancels
the wait. A matching version returns the result without downloading it again. A changed rollback target
requires a fresh decision.

**A run that was cut off.** Every run, `--check` included, first settles a change an earlier run left half done
(killed, out of memory or disk space, the power gone, Ctrl-C), as its journal (`.seatd-upgrade.journal`) says and the
database allows. One cut off after every file was placed is finished. One cut off while files were being placed goes
back to the old build while the old build can open the database, and forward to the new build once a daemon of the new
build has moved the database past the old one (the services start the daemon from the folder after a reboot or a
crash, so a daemon may start from a half-placed folder before the next `seatd upgrade`). When neither build is known
to open the database, or it cannot be read, nothing is touched: `INSTALL_INTERRUPTED` says where each build is (the
old one whole in the run's folder under `kept/`, the new one's remaining files under `next/`) and what to do. Going
either way destroys nothing of the other build: each entry about to be replaced is kept first (a hard link, or a link
made anew), so a settling that is itself cut off can still be settled the other way if the database moved in between,
and whichever way the last one goes, the folder holds that build whole and `.seatd-previous` the other. A journal whose
run folder, or (while files were being placed) whose `kept/`, is gone changes nothing and is `INSTALL_INTERRUPTED`:
neither build can be put back whole from it, so install one by hand and remove the journal.
Leftover download folders (`.seatd-upgrade-*`) are removed. `--check` reports what it settled under `recovered`
(`{"action":"undone"|"finished","from":"...","to":"..."}`), and `current` is then the version the folder holds. Any
other mode that settled one stops there, exit 4 `EARLIER_UPGRADE_SETTLED`, naming the version the folder now holds,
and does not go on to the change asked for, as the `seatd` running it may no longer be the folder's build; run it
again. After a change was finished this way no service was restarted onto it, and the hint says how.

**On the disk.** Before the first file is replaced, every file of the new build, the kept build, both journals and the
folders holding them are flushed to the disk, so a power cut finds the journal only beside files that are there whole.
On Linux that is `fsync`. On macOS, `fsync` stops at the drive's cache, so `F_FULLFSYNC` is asked for as well, which
reaches the media; a filesystem that does not support it (some network filesystems) gets the `fsync` alone, and a power
cut there may lose the most recent writes. A run that met such a filesystem says so once, under `notice` in JSON (and
as a `disk` line otherwise), and goes on.

In order:

1. The folder must be writable, or nothing is fetched (`NOT_WRITABLE`).
2. The archive `seatd-<version>-<platform>.tar.gz` must match its sha256 (`CHECKSUM_MISMATCH`). What is installed is
   read from the archive itself: its one folder may hold only regular files and links to `seatd` (`RELEASE_INVALID`
   otherwise), and `seatd`, every link to it, and every other program or shared library in it are installed. Notices,
   unit files and plists are never installed, because yours carry your own settings and drop-ins.
3. The new build is run from its own folder before anything is replaced (`seatd --json version`, bounded to 30
   seconds): it must report the version asked for and that its screen library loads beside it (`RELEASE_INVALID`, for
   example a build that needs a newer C library than this host has). A release from before `version` reported the
   library cannot prove it and is refused; install such a release by hand.
4. The database must be one the new build's daemon can open. A daemon migrates `seatd.db` forward when it starts and
   refuses one at a higher schema than its own, so a build whose `schema` is lower than the database's is
   `DATABASE_NEWER` and nothing is replaced; this is what stops a `--to` an older release or a `--rollback` from
   leaving the daemon unable to start. The database is read just before the swap, after the download and the trial,
   and it is every `seatd.db` a running daemon of this user holds open (wherever its root is: a drop-in's
   `SEATD_ROOT`, a second daemon on another root), those in roots named by the systemd user manager and
   `seatd.service`'s `Environment=` and `EnvironmentFile=` (including drop-ins and the daemon's default root
   under its own `HOME` or `XDG_STATE_HOME`), and the one this shell's root
   names (`--root`, `SEATD_ROOT`, or the default), the newest deciding. Only processes named `seatd-daemon` or
   `seatd` (the multi-call binary, whose daemon runs as `seatd daemon`) are read, as no other program opens
   `seatd.db`. On Linux each one's descriptors are read from their links in `/proc/<pid>/fd` alone, so a file on a
   mount that no longer answers cannot hang the run; macOS's libproc reads each descriptor's vnode, and has no read of
   the path alone. A descriptor opened or closed while the table is read is not a reason to refuse: the database a
   daemon holds is open throughout. A kept build is also judged by the schema written beside it when
   it was kept (`.seatd-previous/.database-schema`); with neither, it is `DATABASE_UNKNOWN` over an existing database.
   A database that cannot be read, or a running seatd process whose open files cannot be read, is `DATABASE_UNKNOWN`
   for a move to a build that opens a lower schema than the one in place; a build that opens at least as much is let
   through only if it also opens every database that could be read. A missing optional environment file is skipped.
   An unreadable required file, a wildcard file path, or a user manager that cannot answer leaves the schema
   unknown. If no source has a database, any build is let through.
5. The build in place is kept first, by hard link into the run's private folder, and both journals the swap needs are
   written there and flushed with everything else, then the first is renamed beside the build. Then each new file is
   renamed over the old one, libraries first, then `seatd`, then the links, so every path names a whole old file or a whole new one at every moment and a
   running program keeps the file it has open. An applet that was a regular file, as some older hand installs made,
   becomes the link the release has; the file is kept. If a rename fails, what was placed is put back with renames
   alone, which need no free space. Before committing a move to a lower or unknown schema, the database is read
   again, including paths held by daemons that have since exited. The final read reserves the SQLite writer
   without writing data, so it cannot miss a pending migration in the write-ahead log. If the database is busy,
   has migrated past the target, or systemd reports that `seatd.service` is still starting, the original files are
   restored without rotating the backup. The service may have loaded the outgoing build before it opened SQLite.
   The reservation ends with the swap; let any manually launched daemon finish starting before downgrading.
   Recovery refuses a placing journal missing its second draft, leaving both builds and the journal untouched.
   The second journal is then renamed over the first (no new space either), the kept
   build becomes `<folder>/.seatd-previous`, which `--rollback` puts back the same way (a second `--rollback` undoes
   the first), and the journal is removed.
6. Under `systemctl --user`, `seatd.service` is restarted if it is active and its `ExecStart` runs a program from this
   folder, then `seatd-agy-mirror.service` and `seatd-web.service` likewise.
   **`seatd-holder.service` is never restarted**: it holds every seat's terminal, so restarting it ends every seat. It keeps running the build it started
   with until you choose to restart it (see
   [deployment.md](deployment.md#upgrading-or-restarting-the-daemon-without-losing-seats)). Once a unit's restart fails,
   or the user manager cannot be asked, the units after it are not restarted. `systemctl` is looked for on `PATH`, then
   in `/usr/bin`, `/bin` and `/usr/local/bin`. Where systemd booted (`/run/systemd/system` exists) and no `systemctl`
   is found, that is `DAEMON_NOT_RESTARTED`, never "no systemd". With no systemd, as on macOS, the files are replaced
   and the daemon runs the new build from its next start.
7. `doctor`'s checks run and are printed, under `"doctor"` in JSON.

Already on the latest release, or newer than it, prints so and changes nothing, exit 0; a downgrade happens only with
`--to` or `--rollback`. Exit 4 means one of three things, told apart by `error` and `result`:

- It refused and replaced nothing: `RELEASE_UNREACHABLE`, `RELEASE_URL_REFUSED`, `CHECKSUM_MISMATCH`,
  `RELEASE_INVALID`, `DATABASE_NEWER`, `DATABASE_UNKNOWN`, `NOT_WRITABLE`, `NOT_INSTALLED`, `MANAGED_INSTALL`,
  `UNSUPPORTED_PLATFORM`, `NO_PREVIOUS_BUILD`, `UPGRADE_RUNNING`, or `INSTALL_FAILED` (a rename failed and what was
  placed was put back). `INSTALL_INTERRUPTED` means the folder was left for the next run: putting the old build back
  failed too, or the database no longer allows it; the old build is kept whole in the run's folder with the journal,
  the reason says what the next `seatd upgrade` will do, and a journal that can go neither way is left as it is.
- It settled a change an earlier run left cut off and stopped there: `EARLIER_UPGRADE_SETTLED`, with `result.current`
  the version the folder now holds and `result.recovered` what was done.
- The build was replaced, but a running daemon unit does not run it: `RESTART_FAILED` (a restart failed; the hint
  gives the rollback command, or why a rollback would be refused now), or `DAEMON_NOT_RESTARTED` (the user's systemd
  could not be asked, as under `sudo` or `ssh` without `XDG_RUNTIME_DIR`, and the daemon still runs the old build; or a
  unit runs a program from another folder, which is named, and was not restarted). The full result rides along.

```json
{"ok":true,"command":"upgrade","result":{"changed":true,"action":"upgraded","from":"0.1.0","to":"0.2.0","folder":"/home/me/.local/lib/seatd","previous":"/home/me/.local/lib/seatd/.seatd-previous","replaced":[{"name":"seatd","was":"file","target":null},"..."],"units":[{"unit":"seatd.service","outcome":"restarted","reason":null,"program":null},{"unit":"seatd-agy-mirror.service","outcome":"notActive","reason":null,"program":null},{"unit":"seatd-web.service","outcome":"notActive","reason":null,"program":null}],"holder":"not restarted","notice":null,"doctor":{"checks":["..."],"startOrder":["seatd-holder","seatd-daemon"]}}}
```

A unit's `outcome` is `restarted`, `notActive`, `failed`, `unreachable`, `elsewhere` (with the `program` it runs) or
`notAsked` (after one that failed). `units` is `null` where there is no systemctl. With nothing to do, the result is
`{"changed":false,"current":"0.2.0","target":"0.2.0","reason":"..."}`.

### logOutput

```
seatd logOutput SEAT PATH [--max-bytes N]
seatd logOutput SEAT [--off]
seatd logOutput < request.json
```

Appends a seat's raw output to a file. A relative `PATH` resolves against the current directory. No path, or `--off`,
stops logging. `--max-bytes N` (positive; requires a path) keeps only the first N bytes of the whole file — including
bytes already there — while all output still reaches the terminal; existing content is never truncated, and a file
already larger than the bound is refused. With no arguments, reads `{"seat":"...","path":"...","maxBytes":N}` from
stdin (`maxBytes` may be 0 there). A bound requires the daemon's `bounded-output-log` capability. A path inside the
daemon's own root folder is refused, reached through a symlinked folder too: tokens and records live there.

JSON result: `{"seat":"worker-1","outputLog":"/path/to/worker-1.log"}` (`null` when stopped).

### legacy

```
seatd legacy < request.json
```

Explicitly runs a tmux command for seats still in tmux during migration. Input:
`{"args":["capture-pane","-p","-t","%1"],"socket":"NAME","input":"..."}` (`socket` and `input` optional). The result
carries tmux's exit code, stdout and stderr; the CLI exits 4 if tmux failed. It is never used as an automatic fallback.
`SEATD_LEGACY_TMUX_BIN` names a different executable. See
[Migration from tmux](https://github.com/torad-labs/seatd/wiki/Migration-from-tmux).

### seatd-daemon and seatd-holder

Both are services configured entirely through environment variables; see [deployment.md](deployment.md).
`seatd-daemon --help` or `-h` and `seatd-holder --help` or `-h` print help and exit 0; unsupported arguments exit 64 without starting.

## Environment variables read by the CLI

| Variable | Effect |
|---|---|
| `SEATD_ROOT` | Daemon root (absolute). |
| `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` | Default root discovery. `HOME` must be absolute when no root is named. |
| `SEATD_SEAT_TOKEN` | Token to use instead of `host.token` (set automatically inside seats). |
| `SEATD_ATTACH_TOKEN` | Single-seat attach token, tried first by attach. |
| `SEATD_ATTACH_PREFIX` | Attach and workspace prefix key (default Ctrl-A). |
| `SEATD_ATTACH_SIZE_FILE` | File holding `COLSxROWS` (or `COLS,ROWS`, `COLS ROWS`) used as the attach size. A valid size file overrides the terminal's reported size; if the file is absent or invalid, the terminal size or the usual fallback is used. |
| `COLUMNS`, `LINES`, `ROWS` | Layout width and fallback terminal size. |
| `NO_COLOR`, `TERM` | A non-empty `NO_COLOR`, or `TERM=dumb`, disables automatic color (`TERM=dumb` also disables live styling). |
| `LC_ALL`, `LC_CTYPE`, `LANG`, `SEATD_ASCII` | Unicode glyphs only with a UTF-8 locale; a non-empty `SEATD_ASCII` other than `0` forces ASCII. |
| `SEATD_HARNESS_PROFILES` | Extra profiles for `doctor`'s offline profile check. |
| `SEATD_LEGACY_TMUX_BIN` | Executable for `seatd legacy` (default `tmux`). |
| `SEATD_RELEASE_URL` | Releases base `seatd upgrade` downloads from: `https://`, or plain `http://` from this machine only (default `https://seatd.torad.ai/releases`). |
| `PATH` | Program lookup for `seat`, `seatd-pipe`, SSH and tmux; forwarded to declared seats unless `--env` is used. |

Legacy compatibility aliases are read for some of these: `TORAD_FLEET_ROOT`, `TORAD_SEAT_TOKEN`,
`TORAD_ATTACH_TOKEN`, `TORAD_ATTACH_PREFIX`, `TORAD_ATTACH_SIZE_FILE` and `TORAD_SEATD_HARNESS_PROFILES`. Conflicting
non-blank values are refused when the corresponding pair is consulted.
