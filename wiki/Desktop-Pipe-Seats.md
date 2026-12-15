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

`seatd-pipe` must be the **compiled** program from `bun run build` or a release; Desktop refuses a script. A symlink
to it (such as `~/.local/bin/seatd-pipe`) is fine, as long as the link is itself named `seatd-pipe`: in a full build
or the full release archive, `seatd-pipe` is already a symlink to the one multi-call `seatd` program, which runs as
the launcher only when it is started under that name (or as `seatd pipe`). Use an absolute path in the setting.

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
schedule. (The launcher adds the rows of any child seats started from the session to the same list; this section
is about `agy`'s own.) Desktop (19.9903.1) ends a row as soon as its Stop is answered with success and reads
nothing else of the answer, so the translator answers success only for a task whose end it has seen or been told.
Every other answer is an error. Desktop then shows its own fixed notice ("Couldn’t stop the task. Check your connection and try again."),
whatever the reason; the row stays, and the translator lists the running rows again at once, so a row Desktop took
for stopped comes back as running. Stop signals no other task and no other session's command, and a process that
has taken a recorded pid is told apart by its start (one instant remains, under [Known limits](#known-limits)).
A command's row is bound, while its connection is open, to the one launch its own call recorded, and Stop names
that launch: nothing is looked up again when Stop is pressed, and never by the id Desktop shows for the row, which
the translator makes up when `agy` uses a call id twice and which another call may bear as its own. A row whose
launch cannot be told from another's is refused.

| Task | What Stop does | Answer | The row |
|---|---|---|---|
| Command that exits within 2 s | Sends SIGTERM once to the process group of the shell its own call launched. The shell is identified by its pid and the start the host keeps for that pid (clock ticks since boot on Linux, microseconds on macOS), read at launch; one read of the pid, giving its start and its group together, is made immediately before the signal. Never SIGKILL. | Success, once every process of the group is seen gone. | Ends once, as stopped. |
| Command still running after 2 s | Nothing more. A second Stop sends no second signal, on this connection or a later one: the stop is recorded with the launch before the signal is sent and completed after it, and a launch whose record says the signal was sent is only watched. | Error: it "was sent SIGTERM and has not exited yet". | Stays. Ends once when the command exits: as completed if `agy` reports that, otherwise as stopped. |
| Command an earlier Stop may or may not have signalled: its shell still runs, and the launch's stop record was left unfinished (the translator that wrote it ended before it could say the signal was sent) or cannot be read | Nothing is signalled, now or by any later Stop. The command is watched. | Error: "an earlier stop of this command was begun and it is not known whether SIGTERM was sent, so it was not sent again". If the command is seen gone within the 2 s: "no longer running". | Stays. Ends once with the outcome `agy` reports for it, and is never called stopped on that record's account. A row carried from an earlier connection, once its command is seen gone, says "No longer running; its outcome was not reported." and leaves the list. |
| Command whose processes cannot be verified as its own: its shell has exited while a process it started runs on (`nohup … &`), another process has its shell's pid while a group of that number still has a process, its shell leads no process group of its own, its start was recorded only to the second (the shell could not ask this program for its start on macOS, or read `/proc` on Linux), its launch was recorded on a boot or in a pid space not known to be this host's, the host's process reads cannot be made, the process table could not be read whole, or the stop could not be recorded before the signal | Nothing is signalled. | Error with `unsupported_request`. | Stays. |
| Command whose launch an older build recorded | Nothing is signalled: the record does not say which process it is. | Error with `unsupported_request`: "unknown, record from an older build". | Stays. Never said to be no longer running. |
| Command that had already ended: the system knows no process group of its shell's number, or the process table lists that group's processes and every one has exited | Nothing is signalled. | Error: "no longer running". | Ends once, with the outcome `agy` reports for it. A command whose turn was interrupted, and which is then seen gone with no word from `agy`, is told no outcome: its row says "No longer running; its outcome was not reported." and leaves the list. |
| Command with no recorded launch, or one that two launches claim | Nothing is signalled. | Error. | Stays. |
| Row whose record could not be read just now | Nothing is signalled. | Error: it "could not be looked up just now"; the same Stop works once the record reads. | Stays. Never said to be no longer running. |
| Subagent | Asks `agy` to cancel that subagent's own conversation: the one `agy` named on that subagent's own call. When `agy` has not yet named it, Stop waits for the name and then cancels that one alone. A conversation known for the row any other way is never cancelled on. | Success only if the cancel reaches `agy` and `agy` confirms that subagent's end, both within one 2 s. Otherwise an error: "was requested and agy has not confirmed its end yet" when the cancel was delivered, "could not be delivered to agy in time" when `agy` had not taken it, "could not send" when it could not be written at all, "no longer running" when the subagent ended by itself meanwhile. An error with nothing sent when no conversation is proven its own (the name never came, the wait was given up, or the connection ended): "the subagent's conversation is not known, so it was not stopped". | On success, ends once as stopped. Otherwise stays. Once a Stop's cancel was handed to `agy`, only `agy`'s own end of that subagent ends the row (the end of its spawn's call, or `agy`'s own kill of it): a report the subagent writes meanwhile is shown as its progress and ends nothing. |
| Schedule the session runs (`seatd_owned_schedules`) | Cancels it. | Success. | Ends once, as stopped. |
| `agy`'s native timer or cron | Nothing: `agy` offers no cancel from outside. Ask Gemini to stop it. | Error with `unsupported_request`. | Stays. |

- **No process id.** Nothing Desktop is told about a row carries a pid.
- **Moving work to the background.** Desktop's `background_tasks` request changes nothing: `agy` offers no way to
  let go of a call it holds. The answer is `backgrounded: true` only for work `agy` has itself left running;
  otherwise it is `backgrounded: false` with `unsupported_request` and the reason.
- **Interrupts.** Interrupting a turn is a request to `agy`, not an exit. A command that turn was running stays
  listed, as not seen to end, until its exit is seen or `agy` reports it. An exit seen with no report from `agy` is
  told as any unreported end is: the row says so and leaves the list, with no final status.
- **Messages from `agy`.** A command's or schedule's row ends on a message only when the message is that task's own
  banner, naming it (`Task id "<name>" finished`, `failed` or `was cancelled`); a one-shot timer of `agy`'s also
  ends when its own firing arrives. A subagent's row ends on the report of the conversation `agy` named on that
  subagent's own call, or of a conversation `agy` acknowledged in the parent's transcript when exactly one
  acknowledgement and one subagent row still without a conversation could be meant; several at once stay running
  until `agy` names them. Any other message ends nothing, whatever its wording, and nothing is tied to a row by its
  title, its prompt, its order or its age. One known limit: `agy` sends a subagent's report when it has finished or
  when it needs guidance, and nothing tells the two apart, so a subagent that asked for guidance and works on is
  shown as completed. That holds while no Stop was made of it: after a Stop, a report ends nothing (see the table).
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
  machine has rebooted since; the row says once "No longer running; its outcome was not reported." and leaves the
  list. It is told no outcome, as stopped, completed or failed: nobody is left to say how it ended. A carried row
  ends as stopped only when a Stop pressed on it since it was carried signalled its command, or joined a signal an
  earlier Stop is recorded to have sent, and the command was then seen gone. A restored row whose description this
  translator never knew is labelled "Command started on an earlier connection" with four characters of its own id, so that two such rows can be told apart; what the command was is never
  written anywhere. Stop of a carried row works whether or not an `agy` is open at that moment. A command that a
  later connection starts under the same call or task id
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
  closed as before, its turns left to finish; the translator then stays until each `agy` it asked to end is seen
  gone, and kills one that is still there after 3 s.
- **The log.** Each Stop leaves one line on the translator's stderr,
  `seatd-pipe: stop_task answered (request=… generation=… task=… owner=… outcome=… reply=ok|error|unsupported_request)`,
  and a `stop_task settled` line when a stop left waiting learns its end. `generation` names the connection: the
  translator's own random name and the number of the connection among those it made, so it is never the same in two
  translators, and a carried row keeps the one it was started under. A message that changed no row leaves a
  line too. None holds a prompt, a command line or message text.

The product check in [CONTRIBUTING.md](https://github.com/torad-labs/seatd/blob/main/CONTRIBUTING.md#tests) holds
this behavior against a stand-in `agy`. A release runs it on each platform it builds, against both forms
`seatd-pipe` ships in: the `seatd-pipe-<version>-<platform>.tar.gz` archive's own file, and the full archive's
`seatd-pipe`, the symlink to the multi-call `seatd` that an install from that archive runs. Each form is named to
the check by a label, and it proves only the forms it is named: see [Known limits](#known-limits).

#### Known limits

- **Nothing here has been observed against Desktop or the live `agy`.** The stand-in cannot settle these, so each
  is handled whatever the answer and proven for none:
  - *Whether `agy`'s exit ends the commands it started.* Nothing is assumed either way: a carried row is restored
    or said to be no longer running from what the operating system says of its process, never from `agy` having
    exited.
  - *Which id Desktop gives a session it resumes or clears.* A resume is recognised by the session id it is
    resumed under, and a `/clear` by the word of the launcher that ran the session before. If Desktop gives a
    resumed session another id, or starts a new launcher at `/clear`, nothing is taken over: the command runs on,
    its row is not shown again in the new session, and a Stop that names it is refused as unknown.
  - *What Desktop does with its rows after `conversation_reset`.* A restored row is announced again under the id
    it had and listed, which changes nothing if Desktop kept the row and shows it again if it did not. How Desktop
    draws a row that leaves the list with no final status is not known either.
  - *How the live `agy` confirms a cancelled subagent.* If it says nothing within the 2 s, a subagent's Stop shows
    Desktop's notice even though the cancel went through.
- **An end nobody reported has no final status.** A command seen gone with no report from `agy`, and no Stop
  behind it that is known to have signalled it, is told once as "No longer running; its outcome was not reported."
  and then leaves the list: one line of progress, then a list without the row, and no final status. Desktop is
  never told it completed, failed or was stopped, because none of those is known. The same is told of a command a
  Stop signalled before its connection was lost, when it is seen gone afterwards with no Stop pressed on its
  carried row: that row is called stopped only by a Stop pressed on it since.
- **A subagent with no conversation proven its own cannot be stopped.** A cancel is sent only on the conversation
  `agy` named on that subagent's own call. A Stop waits for that name, and is refused with nothing sent when it
  never comes. A conversation matched to the row some other way, such as one `agy` acknowledged in the parent's
  transcript, can end the row on its report but is never cancelled on. When two rows or two acknowledgements could
  be meant, none is matched. So a subagent known only from the transcript, as on a resumed session, can end on its
  report and cannot be stopped from Desktop: ask Gemini to stop it.
- **A report after a Stop does not end a subagent's row.** `agy` writes the same kind of report when a subagent has
  finished and when it asks for guidance and works on. Once a Stop's cancel was handed to `agy`, the row ends only
  when `agy` ends that subagent itself. If `agy` never does, the row stays listed until the connection closes, also
  when the subagent had in fact finished.
- **A process table that does not list everything is not read.** Whether a group's processes have all exited is
  taken only from a table that lists the first process of the pid space, the translator itself and each pid once,
  and, when every member listed has exited, only once a second listing agrees. On a host that hides other users'
  processes the table is never whole. There, a command is called gone only when the system knows no process group
  of its number at all: a Stop that signalled it succeeds only then, and one whose shell has exited stays listed
  with its Stop refused until then.
- **One instant in which a reused pid could be signalled.** A Stop reads the shell's pid, start and group in one
  read and signals the group in the same step, with nothing awaited between; the two are still separate system
  calls. If, between them, the shell exits and its pid is given to a new process that leads a group of its own,
  that group is sent the SIGTERM. A group's number is not reused while any process of the group lives, so only a
  command that ends in that instant is exposed. No process handle is used that would close the gap.
- **Carried rows can drop out of one list.** When a session also has child seats, a list of them written after a
  model switch or `/clear`, before the new translator has shown its carried rows again, is without those rows.
  Desktop shows them again when that translator lists them; nothing in between says a command ended.
- **The packaged check proves only the forms it is named.** `scripts/product-check.ts` checks each
  `<label>=<launcher>` it is given and refuses to run with none; it does not itself require both. Named one form,
  a pass says nothing of the other, and a `SEATD_PIPE_UNDER_TEST` set around it names none. The release workflow
  names both.
- **`linux-aarch64` is proven only by the release workflow.** That archive's check has no run outside the
  workflow's own arm64 runner, which runs when a tag is pushed: nothing checks it before the tag. The Intel Mac
  archive is checked under Rosetta 2 on Apple silicon, never on an Intel Mac.

Upgrading with sessions open is covered under
[Rollout and rollback of per-task Stop](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md#upgrading-or-restarting-the-daemon-without-losing-seats).

## See also

- [Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md): messaging and the turn inbox.
- [Harness profiles](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md): pipe-related profile fields.
- [Troubleshooting](Troubleshooting) · [FAQ](FAQ)
