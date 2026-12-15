# Desktop Pipe Seats

Claude Desktop runs its Code sessions as Claude Code processes it drives over standard input and output. With
`seatd-pipe` in between, each of those sessions the daemon admits becomes a **pipe seat**: it appears in `seatd list`,
has its CPU and memory counted (normally in a capped systemd scope on Linux; measured only on macOS), can be stopped
with `seatd stop`, and can be sent a turn, while Desktop keeps drawing and driving the conversation as before. A pipe
seat has no PTY or screen and doesn't depend on the separate holder: its launcher keeps the process running and can
re-register it if admitted.

## What a pipe seat is

A pipe seat is a seat whose program talks to its caller over pipes instead of a terminal. There is no PTY and no
screen.

```
Claude Desktop ──stdin/stdout──▶ seatd-pipe ──pipes──▶ claude (Code session)
                                     │
                                     └── pipeSpawn / pipeReport ──▶ seatd   (seat, scope, pid, exit)
```

`seatd-pipe`:

1. Resolves the command (absolute path, path relative to the folder, or a name on `PATH`). No shell is involved.
2. Connects to seatd the way `seatd` does and asks for a seat. The seat is named like `seat` names one:
   `<project>-<worktree>-<program>`; `--program desktop` makes `project-main-desktop`, `project-main-desktop-2`, …
3. Starts the program with the plan seatd returns (on Linux, inside a `systemd-run --user --scope` with the seat's
   caps) and reports its pid, then its exit.
4. Forwards SIGTERM, SIGINT, SIGHUP and SIGQUIT to the program and exits with its exit code (128 + signal for a
   signal).

The seated wrapper relays stdin so it can insert turns. For Desktop it can also relay stdout and add stream-JSON
events; diagnostic text goes to stderr.

**A seatd outage never costs the session.** If initial admission fails or takes over five seconds, the program runs
unseated (and stays unseated). If a seated program loses its daemon connection, the program keeps running; the
wrapper retries transient failures about once a second and re-registers with its existing token if accepted. A
permanent refusal leaves the program running without registration.

## Turning it on

Two settings, both machine-wide and both an administrator's (a seat can't set either):

- **Claude Code's `processWrapper` managed setting** names the launcher.
- **Claude Desktop's `claudeCodeProcessWrapperEnabled` policy** tells Desktop to use it.

`seatd-pipe` must be the **compiled** program from `bun run build`; Desktop refuses a script. A symlink to it (such as
`~/.local/bin/seatd-pipe`) is fine. Use an absolute path in the setting.

Desktop reads its policy once at start: **quit Desktop and open it again** after any change.

### Linux

As root, write two files (replace `/home/you` with your home folder):

```json
// /etc/claude-code/managed-settings.json
{ "processWrapper": "/home/you/.local/bin/seatd-pipe --program desktop" }
```

```json
// /etc/claude-desktop/managed-settings.json
{ "claudeCodeProcessWrapperEnabled": true }
```

(The `//` lines name the file; don't put them in the JSON.) If either file already exists, add the key to it.

### macOS

The two settings live in different places on a Mac.

**Claude Code's side** is a root-owned drop-in file,
`/Library/Application Support/ClaudeCode/managed-settings.d/seatd.json`:

```json
{ "processWrapper": "/Users/you/.local/bin/seatd-pipe --program desktop" }
```

On a Claude Code version older than the `managed-settings.d` folder, put the key in
`/Library/Application Support/ClaudeCode/managed-settings.json` instead.

**Desktop's side** must come from a configuration profile. Desktop reads `claudeCodeProcessWrapperEnabled` only from
managed preferences, so `defaults write` is ignored. The repository ships one:
[`packaging/macos/seatd-desktop.mobileconfig`](https://github.com/torad-labs/seatd/blob/main/packaging/macos/seatd-desktop.mobileconfig).
Open it (double-click, or `open packaging/macos/seatd-desktop.mobileconfig`) and approve it in System Settings with an
administrator's password, or deliver it through your device manager. It sets that one key and nothing else.

### Check it

Quit and reopen Desktop, start a Code session, then:

```sh
seatd list
```

The session appears as a seat named after its project with `desktop` at the end. Use `seatd list --by none` to see
recorded Desktop IDs. To resolve a Desktop session to its live seat and inbox, run `seatd resolve --desktop
SESSION_ID`; it can refuse when the session has no inbox:

```sh
seatd resolve --desktop SESSION_ID
```

## Turning it off

**Linux:** remove either setting (or either file). **macOS:** delete the drop-in file and remove the profile (System
Settings → Privacy & Security → Profiles → "seatd: Claude Desktop's Code launcher" → remove). Then quit and reopen
Desktop. New sessions start without a seat.

## What you can do with a pipe seat

| Works | How |
|---|---|
| See it | `seatd list`, `seatd status NAME`, `seatd seatInfo NAME`, `seatd top` |
| Measure it | `seatd seatUsage NAME`; it counts in its group on Linux |
| Stop it | `seatd stop NAME` |
| Send it a turn | `seatd inbox send NAME "…"`, or `seatd sendMessage NAME --verbatim "…"` |
| Put it in a group | `seatd-pipe --group GROUP …` in the `processWrapper` value |

A turn you send arrives as a line `seatd-pipe` inserts between Desktop's own. Whether Desktop's window shows a turn it
didn't write is up to Desktop.

## Limitations

- **No screen.** `readScreen`, `capture`, `attach` and `screenState` find nothing to show.
- **No typing.** `type`, `sendKeys` and `seatd-send` (direct) don't apply; use the inbox or `sendMessage --verbatim`.
- **No respawn, wake, or restart.** A pipe seat lives exactly as long as its caller: closing the session in Desktop
  ends it, and so does logging out.
- **Activity status is approximate.** Without a screen, `status` relies on process and transcript evidence only.
- **Machine-wide.** The `processWrapper` setting applies to every Claude Code on the machine that reads managed
  settings, including background processes and Claude Code running inside other seats. Those become pipe seats too.
- **Environment.** The daemon's PTY environment rules (`SEATD_ENV_DENYLIST`, `SEATD_SEAT_PATH`) don't apply here. A
  seated pipe wrapper removes inherited seatd authority and identity variables (`SEATD_*`, `TORAD_FLEET_*` and the
  old seat identity), then overlays the new seat identity and any containment variables supplied by the daemon.
  Everything else Desktop gives the session passes through.
- **macOS caps.** On a Mac, a pipe seat's usage is measured; caps are not enforced (as for every seat on macOS).

## `seatd-pipe` reference

```
seatd-pipe [--name NAME] [--program WORD] [--group GROUP] [--root PATH] [--] COMMAND [ARGUMENT ...]
```

| Option | Meaning |
|---|---|
| `--name NAME` | The whole seat name, instead of an automatic one. |
| `--program WORD` | Replaces the program part of the automatic name (`desktop` → `…-desktop`). It doesn't choose the executable. |
| `--group GROUP` | Run in this seat group. |
| `--root PATH` | Talk to the seatd at this root. |

Options take separate values (no `=` form) before the program. The remaining words are program arguments, not
shell source. A seated launch uses the daemon's plan, which can wrap the command (for example in a
`systemd-run --user --scope` on Linux) or add arguments.

Exit codes: the program's own code (128 + signal number for a signal); 2 for a bad invocation; 127 if the command
can't be found or started.

`seatd-pipe` works as a wrapper for any stdio program, not only Desktop:

```sh
seatd-pipe --name nightly-export -- ./export.sh --since yesterday > export.json
```

The program's stdout still goes to `export.json`; while it is running, `seatd list` shows it if seatd admitted it.
Use `seatd seatUsage nightly-export` for resource use.

### Advanced modes

The first argument can select a bridge or a transcript mirror. `--acp` and `--codex` translate Desktop's stream-JSON
protocol for other agent CLIs; `--sync-agy` mirrors transcripts and can run without Desktop:

| Mode | What it does |
|---|---|
| `seatd-pipe --acp …` | Translates Desktop's stream to an ACP (Agent Client Protocol) agent subprocess (default `agy acp`). Options: `--acp-bin`, `--acp-arg` (repeatable), `--acp-prefix`, `--acp-add-dir-flag`, `--acp-bypass-flag`, `--acp-mcp-share`, `--acp-compact-at`, `--acp-own-mcp-config`, `--acp-schedule-owner`, `--acp-launch-witness`, `--acp-mcp-folder`. |
| `seatd-pipe --codex …` | Translates Desktop's stream to `codex app-server`. Options: `--codex-bin`, `--codex-prefix` (default model prefix `claude-oai--`). |
| `seatd-pipe --sync-agy [--watch]` | Mirrors standalone `agy` CLI transcripts into `~/.claude/projects/` so they appear alongside Claude Code's. `--watch` rescans every 5 s. On Linux the optional `seatd-agy-mirror.service` runs it. |

With the default `agy`, the translator gives `agy` a private folder: a hook file and shell shims that record which
process each command's own call launched, so two tasks running the same command are told apart. The hook and shims
are removed when the connection to `agy` ends. The folder's records stay while Desktop is still shown a row for one
of its commands, and the folder is removed with its last row. The session also runs schedules itself: `agy`'s native `schedule`, which nothing
outside `agy` can cancel, is refused, and Gemini is given a `seatd_owned_schedules` connector to schedule, list and
cancel wakeups instead. These schedules live as long as the session's translator does. `--acp-schedule-owner=agy`
leaves schedules to `agy`. The launcher itself adds `--acp-launcher` and, at `/clear`, `--acp-succeeds` (see "When the launcher dies" and
"After a lost connection" below); they are not for a profile's `translatorArgs`. `--acp-launch-witness=off` leaves the folder out: no command's launch is recorded, so
Stop on a command is refused, and the hook that refuses `agy`'s native `schedule` goes with it. What Stop does with
each kind of task is under [Background tasks and Stop with `agy`](#background-tasks-and-stop-with-agy).

A session on `agy` is given what a Claude session is given: Desktop's whole system prompt, each MCP
server's instructions, the model ids Desktop accepts, and every tool whole. What it is told goes in
its appended system prompt, given again whenever it changes; its servers go in a second private
folder that `agy` reads its MCP config from, where every tool stays callable through
`call_mcp_tool` whatever else the person installed. `agy` connects those servers at its first prompt,
so opening sends one short notice and ends it once they have connected. `--acp-mcp-folder=off` sends
the servers over ACP instead, where `agy` holds them to its 20,000-token tool budget
(`docs/architecture.md`, "What a Gemini session is given").

### Background tasks and Stop with `agy`

With the default `agy`, a row in Desktop's background tasks is a command `agy` left running, a subagent or a
schedule. Desktop (19.9903.1) ends a row as soon as its Stop is answered with success and reads nothing else of the
answer, so the translator answers success only for a task whose end it has seen or been told. Every other answer is
an error. Desktop then shows its own fixed notice ("Couldn’t stop the task. Check your connection and try again."),
whatever the reason; the row stays, and the translator lists the running rows again at once, so a row Desktop took
for stopped comes back as running. Stop signals no other task, no other session's command and no process that a
reused pid names.

| Task | What Stop does | Answer | The row |
|---|---|---|---|
| Command that exits within 2 s | Sends SIGTERM once to the process group of the shell its own call launched. The shell is identified by its pid and the start the host keeps for that pid (clock ticks since boot on Linux, microseconds on macOS), read at launch; one read of the pid, giving its start and its group together, is made immediately before the signal. Never SIGKILL. | Success, once every process of the group is seen gone. | Ends once, as stopped. |
| Command still running after 2 s | Nothing more. A second Stop sends no second signal, on this connection or a later one: the stop is recorded with the launch before the signal is sent and completed after it, and a launch with any such record, a record left unfinished or unreadable included, is only watched. | Error: it "was sent SIGTERM and has not exited yet". | Stays. Ends once when the command exits: as completed if `agy` reports that, otherwise as stopped. |
| Command whose processes cannot be verified as its own: its shell has exited while a process it started runs on (`nohup … &`), another process has its shell's pid while a group of that number still has a process, its shell leads no process group of its own, its start was recorded only to the second (the shell could not ask this program for its start on macOS, or read `/proc` on Linux), the host's process reads cannot be made, or the process table could not be read whole | Nothing is signalled. | Error with `unsupported_request`. | Stays. |
| Command whose launch an older build recorded | Nothing is signalled: the record does not say which process it is. | Error with `unsupported_request`: "unknown, record from an older build". | Stays. Never said to be no longer running. |
| Command that had already ended: the system knows no process group of its shell's number, or the process table lists that group's processes and every one has exited | Nothing is signalled. | Error: "no longer running". | Ends once, with the outcome `agy` reports for it. Only a command whose turn was interrupted, and which is then seen gone with no word from `agy`, ends as stopped. |
| Command with no recorded launch, or one that two launches claim | Nothing is signalled. | Error. | Stays. |
| Subagent | Asks `agy` to cancel that subagent's own conversation. When `agy` has not yet named that conversation, Stop waits for the name and then cancels that one alone. | Success only if `agy` confirms that subagent's end within 2 s. Otherwise an error, though the cancel was sent. An error with nothing sent only when the name never came: the wait was given up, or the connection ended. | On success, ends once as stopped. Otherwise stays, and ends once when `agy` tells its end. |
| Schedule the session runs (`seatd_owned_schedules`) | Cancels it. | Success. | Ends once, as stopped. |
| `agy`'s native timer or cron | Nothing: `agy` offers no cancel from outside. Ask Gemini to stop it. | Error with `unsupported_request`. | Stays. |

- **No process id.** Nothing Desktop is told about a row carries a pid.
- **Moving work to the background.** Desktop's `background_tasks` request changes nothing: `agy` offers no way to
  let go of a call it holds. The answer is `backgrounded: true` only for work `agy` has itself left running;
  otherwise it is `backgrounded: false` with `unsupported_request` and the reason.
- **Interrupts.** Interrupting a turn is a request to `agy`, not an exit. A command that turn was running stays
  listed, as not seen to end, until its exit is seen or `agy` reports it.
- **Messages from `agy`.** A command's or schedule's row ends on a message only when the message is that task's own
  banner, naming it (`Task id "<name>" finished`, `failed` or `was cancelled`); a one-shot timer of `agy`'s also
  ends when its own firing arrives. A subagent's row ends on the report of the conversation `agy` named for it, or of
  the only subagent still waiting for a name; several waiting at once stay running until `agy` names them. Any other
  message ends nothing, whatever its wording, and nothing is tied to a row by its title, its order or its age. One
  known limit: `agy` sends a subagent's report when it has finished or when it needs guidance, and nothing tells the
  two apart, so a subagent that asked for guidance and works on is shown as completed.
- **After a lost connection.** A command can outlive the `agy` it was started on. What its row records is kept in
  the translator's private runtime folder, and is carried when `agy` is lost and opened again, across `/clear`, and
  when the session is closed and resumed under a new launcher. A new translator takes over only what a translator of
  the same session left, in one of two ways. It resumes that session by its id, under whatever launcher. Or the
  launcher that ran that session began this one in its place at `/clear`, says so on the translator's arguments
  (`--acp-succeeds`), and is verified to be the running process that started the translator (`--acp-launcher`, its
  pid and exact start). Desktop's own id for a session decides nothing: every process started under a session
  inherits it, a session nested inside it included. A fork takes nothing over from the session it forks, and a
  translator told two things takes nothing. A translator takes a folder only once the one before has ended or let it
  go, which the operating system says and no timer does: a translator that is running keeps what it holds, and so
  does one that hangs. When the next `agy` opens, each carried row is shown again
  under the id it had, as one of three things. *Restored*: the recorded process is verified still running; Stop works
  as above, on that process's group alone. *Unknown*: it could not be verified (its record is from an older build,
  its launch was not recorded or is claimed twice, the process reads cannot be made, or it was recorded where this
  translator cannot compare pids); the row says "State unknown: …" and its Stop is refused with
  `unsupported_request`. *No longer running*: its shell is not running and no process of its group is left, or the
  machine has rebooted since; the row ends once, as stopped, saying "No longer running; its outcome was not
  reported.", never as completed or failed. A command that a later connection starts under the same call or task id
  is another row: no Stop or end of one reaches the other. A row whose command a different running session holds is
  refused, saying so. Folders an older build left are never taken over or removed, and neither is one whose records
  cannot all be read. The records are kept where the translator's own environment says, whatever a SessionStart
  hook gives `agy`.
- **When the launcher dies.** A launcher tells each translator it starts which process it is: its pid and the exact
  start the system keeps for that pid. The translator asks the system for that process before it waits on anything,
  and every 500 ms after. No such process, or another process under that pid, is a launcher that has died; this
  holds when a wrapper stands between the two, and for a launcher that died before its translator read anything.
  (Where the system gives no answer for the pid, or the launcher is an older build that says nothing of itself, the
  translator falls back to watching its own parent's pid.) In the moment the death is seen, every `agy` the
  translator started and has not seen exit is killed, one still opening or already asked to close included, and no
  other is started; then the session closes, and 4 s after the death was noticed the process ends whatever it is
  waiting on. Only those `agy` processes are signalled, never a group: the commands they started run on, and their
  records stay for the translator that resumes the session. A session whose input ends while its launcher lives is
  closed as before, its turns left to finish.
- **The log.** Each Stop leaves one line on the translator's stderr,
  `seatd-pipe: stop_task answered (request=… generation=… task=… owner=… outcome=… reply=ok|error|unsupported_request)`,
  and a `stop_task settled` line when a stop left waiting learns its end. `generation` names the connection: the
  translator's own random name and the number of the connection among those it made, so it is never the same in two
  translators, and a carried row keeps the one it was started under. A message that changed no row leaves a
  line too. None holds a prompt, a command line or message text.

The product check in [CONTRIBUTING.md](https://github.com/torad-labs/seatd/blob/main/CONTRIBUTING.md#tests) holds
this behavior against a stand-in `agy`. How the live `agy` confirms a cancelled subagent has not been observed: if it
says nothing within the 2 s, a subagent's Stop shows Desktop's notice even though the cancel went through.

Upgrading with sessions open is covered under
[Rollout and rollback of per-task Stop](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md#upgrading-or-restarting-the-daemon-without-losing-seats).

## See also

- [Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md): messaging and the turn inbox.
- [Harness profiles](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md): pipe-related profile fields.
- [Troubleshooting](Troubleshooting) · [FAQ](FAQ)
