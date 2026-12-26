# Desktop Pipe Seats

Use this integration when the calling application must keep its own interface while Seatd supervises its processes. For ordinary executables that should receive workflow requests, start with [the managed worker](Managed-Lab.md) instead. Watching a stream and owning an assignment are different permissions.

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

The first argument can select a bridge or a transcript mirror. `--agy` and `--codex` translate Desktop's stream-JSON
protocol for other agent CLIs; `--sync-agy` mirrors transcripts and can run without Desktop:

| Mode | What it does |
|---|---|
| `seatd-pipe --agy …` | Runs `agy` on its own pipe and hooks and translates between it and Desktop's stream. Options: `--agy-bin`, `--agy-prefix`, `--agy-mcp-share`, `--agy-compact-at`, `--agy-own-mcp-config`, `--agy-schedule-owner`. |
| `seatd-pipe --codex …` | Translates Desktop's stream to `codex app-server`. Options: `--codex-bin`, `--codex-prefix` (default model prefix `claude-oai--`). |
| `seatd-pipe --sync-agy [--watch]` | Mirrors standalone `agy` CLI transcripts into `~/.claude/projects/` so they appear alongside Claude Code's. `--watch` rescans every 5 s. On Linux the optional `seatd-agy-mirror.service` runs it. |

The translator gives `agy` a private folder: a hook file and shell shims that record which
process each command's own call launched, so two tasks running the same command are told apart. The hook records
each command call before `agy` runs it, and the shim has the translator's own program record the shell's pid and
that pid's start. Where the file at that program's path was replaced by a build that cannot, the shim records the
pid and the second itself, as that build's shim did. A Stop takes that only on the connection that witnessed the
launch, by a weaker proof (parentage and age), and a later translator answers it as an older build's record.
Both records are written under the same private-file rule they are read under, and what cannot
be written under it is written nowhere else. A command the hook could not record is denied: `agy` is told nothing
was started. A shell whose arrival could not be recorded runs its command all the same; its launch stays
unidentified, and Stop on it asks the person who is to end it. The hook and shims
are removed when the connection to `agy` ends. The folder's records stay while Desktop is still shown a row for one
of its commands, and the folder is removed with its last row. That is so of a folder the translator can keep: one
made under its recovery root, whose lease it holds, for the rows whose records it could write. A folder made
anywhere else is temporary and goes with its connection. A row still shown when its connection closes with no
record kept of it is not dropped: it stays listed as "State unknown", and its Stop asks whether Gemini is to end the
command (see "After a lost connection" below). The
session also runs schedules itself: `agy`'s native `schedule`, which nothing
outside `agy` can cancel, is refused, and Gemini is given a `seatd_owned_schedules` connector to schedule, list and
cancel wakeups instead. These schedules live as long as the session's translator does. `--agy-schedule-owner=agy`
leaves schedules to `agy`. The launcher itself adds `--agy-launcher` and, at `/clear`, `--agy-succeeds` (see "When the launcher dies" and
"After a lost connection" below); they are not for a profile's `translatorArgs`. What Stop does with
each kind of task is under [Background tasks and Stop with `agy`](#background-tasks-and-stop-with-agy).

A session on `agy` is given what a Claude session is given: Desktop's whole system prompt, each MCP
server's instructions, the model ids Desktop accepts, and every tool whole. What it is told goes in
as system messages, given again only where it changes; its servers go in a second private folder that
`agy` reads its MCP config from, where every tool stays callable through `call_mcp_tool` whatever else
the person installed
(`docs/architecture.md`, "What a Gemini session is given").

### Background tasks and Stop with `agy`

A row in Desktop's background tasks is a command `agy` left running, a subagent or a
schedule. (The launcher adds the rows of any child seats started from the session to the same list; this section
is about `agy`'s own.) Desktop (19.9903.1) ends a row as soon as its Stop is answered with success and reads
nothing else of the answer. It shows every error as one fixed notice ("Couldn’t stop the task. Check your connection and
try again."), whatever the reason. So a Stop that was looked into is answered with success, whatever it came to. A row
whose task still runs is listed again at once, so it comes back as running, and the row of a task that runs no more
goes, one the translator knows nothing of among them. An error is left for a Stop that names no row, one of a row whose
record could not be read just now, and one of a command another session of `seatd-pipe` holds. What a Stop came to is in
the log (below). The list holds every row the translator still has, the rows of commands carried from an earlier
connection among them, whether or not an `agy` is open: a row is taken off it only when its end was seen or told. Stop
signals no other task and no other session's command, and a
process that has taken a recorded pid is told apart by its start (one instant remains, under
[Known limits](#known-limits)).

A command's row stands for one invocation, and Stop acts on the one launch that invocation's own call recorded.
Desktop names a row by the task id the translator generated for it. The launch is not found by that id, nor by the
tool-use id Desktop is shown for the call, which is `agy`'s call id, given a suffix by the translator when `agy`
uses a call id twice. Authority over a launch belongs to the invocation that acquired it, never to a name. The
names `agy` itself gave an invocation (its task's name, and its call's own id) are only how its launch is looked
up, and a name counts only when it resolves to exactly one invocation with no competing claim that the translator
has seen or can read. When Stop is pressed the translator finds the row, takes the launch the row is bound to
(binding it then, if the call's launch was recorded and not yet tied to the row) and checks that no other row
claims that launch. Only the first use of a call id on a connection may be found by that id, and only until `agy`
uses the id again. A launch recorded under a call id is the use's that bore the id when it was recorded, and stays
that use's after it has ended. A row for a call id `agy` used again has the launch its own call recorded or none:
never one an earlier call of that id recorded, and never one reached through a task name that was recorded before
this invocation began. A later use whose result names the task of a launch that an earlier use, still shown, holds
is shown no task of its own, and the earlier row keeps its launch and its Stop. One that names a launch of a use
that has ended is shown, and its Stop asks the person who is to end it. A name that
predates the invocation, or that more than one invocation is seen to claim, is refused, and the refusal is written
with the row. Once written it holds on the connection, after the connection is lost and after the session is
resumed, whichever of the rows is asked first and whichever of them is still recorded: a refused row is not given
a launch because another row that claimed it has gone or can no longer be read. One case falls outside this, a row
still waiting for its launch when its connection is lost (see [Known limits](#known-limits)). A row whose launch
cannot be told from another's is given no signal: its Stop asks the person who is to end the command.

What a Stop asks is asked on a question card, as `agy`'s own questions are. The Stop of a command is answered once the
person chose. Desktop waits 20 s, so one they have not decided 18 s after the press is answered all the same, and its
row is listed again at once. The question stays, and what they choose later is done then. Another Stop of the same
command joins the open question, a command that ends meanwhile withdraws it, and a question closed without a choice
changes nothing: the next Stop asks again.

| Task | What Stop does | Answer | The row |
|---|---|---|---|
| Command that exits within 2 s | Sends SIGTERM once to the process group of the shell its own call launched. The shell is identified by its pid and the start the host keeps for that pid (clock ticks since boot on Linux, microseconds on macOS), read at launch; one read of the pid, giving its start and its group together, is made immediately before the signal. SIGKILL is never sent unless the person chooses it (next row). | Success, once the command is seen gone: the system reports that it has no process group of that number. | Ends once, as stopped. |
| Command still running after 2 s | Nothing more for the first Stop. The stop is recorded with the launch before the signal is sent and completed after it, so a second Stop, on this connection or a later one, knows of the first and asks the person: ask the command to end again (SIGTERM once more), end it now (SIGKILL, and what it has not saved is lost), or leave it running. The process is verified again before either signal. | Success. The first Stop is answered after its 2 s, the second once the person chose and the choice was carried out, or after 18 s. | Stays. Ends once when the command is seen gone: as completed if `agy` reports that, otherwise as stopped. |
| Command an earlier Stop may or may not have signalled: its shell still runs, and the launch's stop record was left unfinished (the translator that wrote it ended before it could say the signal was sent) or cannot be read | Nothing is signalled by the press. The person is asked as in the row above, and the command is watched meanwhile. | Success once the person chose and the choice was carried out, once the command is seen gone, or after 18 s. | Stays while they are asked. Without a signal they chose it is never called stopped: it ends with the outcome `agy` reports for it. Once it is seen gone and `agy` reports nothing of it, its row says "No longer running; its outcome was not reported." and leaves the list, on a live connection as for a carried row. |
| Command whose processes cannot be verified as its own: its shell has exited while a process it started runs on (as after `nohup … &`), its shell has exited and is still not reaped when the Stop's 2 s are over (the system has its process group until `agy` reaps it), another process has its shell's pid while a group of that number is still known, its shell leads no process group of its own, its start was recorded only to the second (as an earlier build's shim could; this build records a start in the host's own form or none), its launch was recorded on a boot or in a pid space not known to be this host's, or the host's process reads cannot be made | Nothing is signalled, whatever the person answers. They are asked who is to end it: Gemini, which is told that they stopped it and ends it with its own tools; for a command the turn still runs, the turn is stopped instead; or nobody, and it is left running. | Success once the person chose, or after 18 s. | Stays until it ends. |
| Command whose launch an older build recorded, in a folder this build reads | Nothing is signalled: the record does not say which process it is. The person is asked as in the row above. | As in the row above. | Stays. Never said to be no longer running, after a reboot either. |
| Command that had already ended: the system has no process group of its shell's number, at the Stop or, when no process of that group is seen running, within the Stop's 2 s | Nothing is signalled. | Success. | Ends once. A command `agy` left running is given a short wait for `agy` to report its own outcome, and ends with it; with no report by then it is told no outcome: its row says "No longer running; its outcome was not reported." and leaves the list. A command whose turn was interrupted is told that at once. |
| Command with no recorded launch (its connection records none, the shell's arrival was not recorded, or the launch's record cannot be read), one that two launches claim, or a row that more than one kept folder records | Nothing is signalled. The person is asked as for a command whose processes cannot be verified. | As there. | Stays. A conflict once seen holds for as long as that translator runs, whichever row is asked first, and also when one of the conflicting records can no longer be read. |
| Row that outlived its connection with no record kept of it, or of a kept folder whose records could not all be read, at its connection's close or since | Nothing is signalled, and nothing is looked up for it. The person is asked whether Gemini is to look for its processes and end them. With no `agy` open, the next one is told first. | Success once the person chose, or after 18 s. | Stays, saying "State unknown: …", for as long as that translator runs. |
| Row whose record, a folder that could hold it, or the root those folders are under, could not be read whole just now | Nothing is signalled. | Error: it "could not be looked up just now"; the same Stop works once they read. | Stays. Never said to be no longer running, or to be no task at all, on a reading that was not whole. |
| Subagent | Ends that subagent alone, in the conversation `agy` named on its own call. It is told to end at its next step: a call of it that waits for leave is refused, and so is its next one. When nothing else runs in its `agy` process and no turn does, the process is ended with it at once, and the conversation goes on in a new one. Otherwise, when it has taken no step within 2 s, `agy`'s model is told to end it with its `manage_subagents` tool, which takes one model call. When that has not ended it within 14 s, or its process was left behind by a change of model and cannot be told anything, the person is asked: end it now, with the work beside it that the question names, or let it end by itself. When `agy` has not yet named the conversation, the Stop is kept for as long as the subagent runs, and that one alone is stopped as soon as the name comes. A conversation known for the row any other way is never stopped. `agy` is asked to end a subagent of a kind it names no conversation for. | Success, at the latest 18 s after the press, since Desktop waits 20 s: the Stop is done, is still being carried out, or found the subagent already gone. | Ends once, as stopped. While the Stop is still being carried out it is listed again at once, so it stays. The row of a subagent `agy` runs no more is closed. From the moment a Stop is made of a subagent, only `agy`'s own end of it ends the row (the end of its spawn's call, or `agy`'s own kill of it): a report the subagent writes from then on is shown as its progress and ends nothing. A Stop still waiting for the name leaves the row to end on its report. |
| Schedule the session runs (`seatd_owned_schedules`) | Cancels it. | Success. | Ends once, as stopped. |
| `agy`'s native timer or cron, or a workflow run | Tells `agy` that the person stopped it, and to end it with its `manage_task` tool. `agy` hears it before its next model call, or in a turn of its own when it is in none. | Success once it ends, or after 2 s. A second Stop meanwhile joins the first. | Ends once, as stopped, if it ends within the 2 s. Otherwise it is listed again and stays until `agy` reports its end. |

- **No process id.** Nothing Desktop is told about a row carries a pid.
- **When a command counts as gone.** Only when the system reports that it has no process group of the command's
  number. The system is asked about the group itself. No listing of processes proves a group gone, and no `ps` is
  run. A group whose processes have all exited and are not yet reaped is therefore not gone: the system still has
  it. The translator does list this user's processes, through the host's own reads, for one purpose: a Stop that
  signals nothing gives up at once when a process of the group is seen running. Seeing none proves nothing: the
  Stop then waits up to its 2 s for the system to say the group is gone. `agy` is the parent of a command's shell,
  so the group of a command that has ended lasts until `agy` reaps it, ordinarily an instant. An `agy` that is not
  reaping (one that has stopped responding) keeps such a row listed: a Stop that signalled the command leaves its
  row running, and one whose shell had already exited asks the person after its 2 s, as
  one whose processes cannot be verified does, until `agy` reaps the shell or ends.
- **Moving work to the background.** Desktop's `background_tasks` request changes nothing: `agy` offers no way to
  let go of a call it holds. The answer is `backgrounded: true` only when every row asked about holds no turn:
  work `agy` has itself left running, a command not seen to end since its turn was interrupted, or a command
  carried from an earlier connection, one whose state is not known included. Otherwise it is `backgrounded: false`
  with `unsupported_request` and the reason.
- **Interrupts.** Interrupting a turn while nothing runs in the background ends `agy`'s process and the command that
  turn was running; the next message takes the conversation up again. With work in the background the turn alone is
  ended, and that work runs on. A command not seen to end stays listed until its exit is seen or `agy` reports it. An exit seen with no report from `agy` is
  told as any unreported end is: the row says so and leaves the list, with no final status.
- **Messages from `agy`.** A command's or schedule's row ends on a message only when the message is that task's
  own banner, naming it (`Task id "<name>" finished`, `failed` or `was cancelled`); a one-shot timer of `agy`'s
  also ends when its own firing arrives. Which invocation a message is of is decided before anything is drawn,
  ended, kept or woken on it. A message gives a task's name and nothing of the connection it speaks of, so a
  message that names a task by any name a command that outlived its connection has had is set aside, whatever this
  connection has since tied to that name: the old command's banner and a new one's read alike. The translator
  remembers those names for as long as it runs, from what it showed and not from what can be read back when the
  connection is lost: after the carried row has ended or been stopped too, with no `agy` open in between, and when
  the row's record cannot be read; of a row it took over from an earlier translator it knows the two names that
  row's record holds. A command of this connection that shares such a name therefore never ends on a banner: its
  row ends when a Stop finds it gone or, where its turn was interrupted, when its exit is seen. A name that two
  launches of one connection claim, and that `agy` has tied to no call, is set aside the same way. A subagent's
  row ends on the report of the conversation `agy` named on that subagent's own call, or of a conversation `agy`
  acknowledged in the parent's transcript. An acknowledgement binds a row only on its whole key: read from this
  session's own parent conversation on this connection, at a numbered step, with exactly one acknowledgement and
  one subagent row that could own it. The rows that could own it are fixed when it is read: every subagent of the
  connection that `agy` had named no conversation for by then, whether its row still runs or has ended. One leaves
  that set only when `agy` names its conversation on its spawn's own call, and an acknowledgement held for two binds to the one
  that is left as soon as `agy` names the other. A row's ending never removes it: what could have been
  acknowledged for either of two is never passed to the one that remains. The cost is accepted: once a subagent of
  a connection has ended without `agy` naming its conversation, a later acknowledgement on that connection that
  could be its own attributes nothing, and the rows it leaves unmatched end only when `agy` ends them, of
  itself or after a Stop. Several at once stay running until `agy` names them. Any other message ends nothing,
  whatever its wording, and nothing is tied to a row by its title, its prompt, its order or its age. One known
  limit: `agy` sends a subagent's report when it has finished or when it needs guidance, and nothing tells the two
  apart, so a subagent that asked for guidance and works on is shown as completed. That holds while no Stop has
  started to cancel it: from then on a report ends nothing (see the table).
- **After a lost connection.** A command can outlive the `agy` it was started on. What its row records is kept in
  the translator's private runtime folder, and is carried when `agy` is lost and opened again, across `/clear`,
  and when the session is closed and resumed under a new launcher. A new translator takes over only what a
  translator of the same session left, and only on proof of two things. First, its launcher is validated: the
  launcher says which process it is on the translator's arguments (`--agy-launcher`, its pid and exact start), and
  the system answers for that very life of that pid. A launcher that says nothing of itself, is no such process
  any more, or that the system does not answer for hands nothing on. Second, it was told exactly one way in which
  the session goes on. It resumes that session by its one id, with no fork; the launcher need not be the one that
  ran the session before. Or the launcher that ran that session began this one in its place at `/clear` and says
  so (`--agy-succeeds`). Anything else rejects the handover as a whole, from the translator's arguments alone and
  before any folder is looked at: both things at once, two different sessions to resume, a fork that was also told
  it succeeds a session, and either launcher flag given in no one usable way (empty, with no value, twice with two
  different values or, of `--agy-launcher`, in a word that is no pid and start). A flag given unusably is never
  read as a flag not given, so it cannot leave a valid one standing beside it: a resume that names its session
  takes nothing either when one of the launcher's flags is given that way. A fork takes nothing over in any case:
  that is what a fork asks for, and a plain fork, told of no session to succeed, says nothing of it in its log.
  Every other translator refused on what it was told, or for want of a validated launcher, says why in one line
  (`no earlier commands of the session are taken over: …`), which names the flag or the reason and no session,
  process or command. A translator that may ask and finds no folder that is its to take (none of that session, one
  of another pid space, or at `/clear` one another launcher ran) takes nothing and writes no such line. So a
  session resumed or cleared under a launcher that does not say which process it is (the previous build's, or a
  translator started with no launcher at all) is shown none of the rows its earlier translator left: their
  commands run on, and they are taken over when the session is next resumed under a launcher of this build.
  Desktop's own id for a session decides nothing: every process started under a session inherits it, a session
  nested inside it included. A translator takes a folder only once the one before has ended or let it go, which
  the operating system says and no timer does: a translator that is running keeps what it holds, and so does one
  that hangs. It takes only a folder recorded in the pid space it runs in itself. A folder's rows are read whole
  before the folder is made the new translator's. Where a folder's owner record or
  any of its rows cannot be read whole, at its connection's close, at takeover or later, the folder is kept as it
  is, as unproven, by the translator that holds it as by one that takes it: its rows are shown as "State unknown",
  those that could not be read among them, nothing is signalled or removed through it, and it stays unproven for
  as long as that translator runs, whatever a later read shows. A later translator starts from what it reads then;
  one that takes such a folder over does not rewrite its owner record until its rows read whole. A launch's
  record that cannot be read has the Stop that needed it ask the person and does not, alone, make the folder unproven.
  Nothing of a folder is removed on an incomplete reading, one that records no row included. Every folder that
  could be the session's is looked at, however many there are, a bounded batch at a time, so that the translator
  goes on answering Desktop meanwhile; a newly opened `agy` is shown the carried rows once every folder was
  looked at. Where a root could not be listed, or a folder under it could not be read, what was not found is not
  said to be absent; a root that is not there holds nothing.

  The rows a translator still has stay listed through the loss. The last list is carried when `agy` goes, from
  what the translator itself showed and not from what its folder can be read to say at that moment: a row whose
  record cannot be read then stays listed, as "State unknown", and keeps its names. The rows taken over from an
  earlier translator are added as they are adopted, without waiting for an `agy` to open, and a row is taken off
  only when its end was seen or told. When the next `agy` opens, each carried row is shown again under the id it
  had, as one of three things. *Restored*: the recorded process is verified still running; Stop works as above, on
  that process's group alone. *Unknown*: it could not be verified (its record is from an older build, its launch
  was not recorded or is claimed twice, the process reads cannot be made, or it was recorded where this translator
  cannot compare pids: on another machine, on a boot or in a pid space its record does not name, or on another
  boot of a Mac); the row says "State unknown: …", and its Stop signals nothing and asks the person whether Gemini is
  to end the command. *No longer running*: its shell is not the process running under its pid
  and the system knows no process group of that number, or this same machine is proven to have rebooted since the
  record was made; the row says once "No longer running; its outcome was not reported." and leaves the list. No
  listing of processes proves this. A reboot is said only where the record proves the machine and both boots: on
  Linux, a record made under this machine's id (`/etc/machine-id`) and in this pid space, whose boot and this one
  are each named as Linux names a boot, a UUID, and differ, for a launch recorded in Linux's own form (`ticks`). A
  boot given empty, cut short or in any other words proves nothing, and neither does a start recorded only to the
  second, a start in another platform's form, or a launch whose record is no longer there. On macOS the system
  gives a Mac's pid space no name of its own, so a record from another boot may be another Mac's, with its command
  running there: it is *Unknown* (see [Known limits](#known-limits)). A folder whose provenance is missing or
  malformed, a record of an older build and one that names no one process stay "State unknown" after a reboot as
  well: they are not called rebooted or gone, their folders are not removed, and nothing is signalled on them. A
  row that is no longer running is told no outcome, as stopped, completed or failed: nobody is left to say how it
  ended. A carried row ends as stopped only when a Stop pressed on it since it was carried signalled its command,
  or joined a signal an earlier Stop is recorded to have sent, and the command was then seen gone. A restored row
  whose description this translator never knew is labelled "Command started on an earlier connection" with the
  last four characters of its own id: a mark to tell such rows apart by, which two rows can share. The recovery
  records this build writes for its own connections (a folder's owner, rows, launches and stop marks) hold ids
  alone: what the command was is not in them. One writer is outside that: called by a hook that an earlier build's
  still-running translator registered, this build writes that translator's older announcement, which holds the
  command's line, where that translator reads it.

  A row can also outlive its connection with nothing recorded of it. Such a row is not dropped when the
  connection closes: it stays listed, is shown again when the next `agy` opens, and nothing is looked up, watched,
  signalled or removed through it. Where its connection had a folder and the row was not kept in it (the folder was
  temporary, the row is known by no name a record takes, or its record could not be written), it says "State
  unknown: it could not be verified whether this command still runs." One whose own launch was never recorded says
  "State unknown: its launch was not recorded, so it could not be verified." A Stop of either asks the person whether
  Gemini is to look for the command and end it. Only the translator that showed it knows of it, so it stays for as long as that translator runs, and a
  translator that later resumes the session is told nothing of it: its command, if it still runs, runs on unlisted
  there.

  Stop of a carried row works whether or not an `agy` is open at that moment, and only through the folder, the
  lease and the row it was found under: each is checked again immediately before anything is signalled, and a
  translator that has let its folders go starts no Stop. A row that more than one kept folder records, or a kept
  folder and a connection still open, is sent no signal for as long as that translator runs: a record
  that can no longer be read is not taken for one that is gone, so it never leaves the other looking like the only
  one. The same holds for a launch that rows of two different names claim, whichever of them is asked first and
  whether or not either is already bound. A disputed row is not watched, marked or removed, and stays listed. A
  command that a later connection starts under
  the same call or task id is another row: no Stop or end of one reaches the other. A row whose command a
  different running session holds is refused, saying so. Folders an older build left are not taken over or
  removed. A folder nobody holds is removed only when it is proven to be this machine's, on this boot or (on
  Linux) an earlier one, and every command it records is verified gone: any other is left exactly as it is. The
  records are kept where the translator's own environment says, whatever a SessionStart hook gives `agy`.
- **When the launcher dies.** A launcher tells each translator it starts which process it is: its pid and the exact
  start the system keeps for that pid. The translator asks the system for that process before it waits on anything,
  and every 500 ms after. No such process, or another process under that pid, is a launcher that has died; this
  holds when a wrapper stands between the two, and for a launcher that died before its translator read anything.
  A read the system did not answer says nothing of the launcher: nothing is ended for it, the translator says so
  once on stderr (`the launcher could not be read`), and it asks again, so a launcher that still runs never loses
  its session and its `agy` to one failed read. Only under a launcher that says nothing of itself,
  an older build's, does the translator watch its own parent's pid instead. That notices the parent changing after
  the translator's first look at it: not a launcher that had died before that look, and not one that dies behind a
  wrapper that lives on. In the moment the death is seen, every `agy` the translator started and has not seen exit
  is killed, one still opening or already asked to close included, and no other is started; then the session
  closes. 4 s after the death was noticed a forced end is due: whatever the translator is still waiting on, it
  withdraws what it holds and exits, as soon as it can run that step. On this path only those `agy` processes are
  killed, never a command's process group: the commands `agy` started run on, and their records stay for the
  translator that resumes the session. (The hooks the session itself was running are another matter: closing ends
  each of those with its own process group.) A session whose input ends while its launcher lives is closed as
  before, its turns left to finish; the translator then stays until each `agy` it asked to end is seen gone, and
  kills one that is still there after 3 s.
- **The log.** Each Stop leaves one line on the translator's stderr,
  `seatd-pipe: stop_task answered (request=… generation=… task=… owner=… outcome=… reply=ok|error|unsupported_request)`.
  Its `outcome` says what the Stop came to, which Desktop's reply does not: `stopped` is the one that ended the task.
  There is a `stop_task settled` line when a stop left waiting learns what became of its task: a signal that was sent,
  a cancel that was written, or a signal an earlier stop left uncertain. `generation` names the connection: the
  translator's own random name and the number of the connection among those it made, so it is never the same in
  two translators, and a carried row keeps the one it was started under. A message that changed no row leaves a
  line too, with `result=quarantined` for one that was set aside. So do a Stop that signalled nothing because a launch record
  could not be read (`stop_task <id>: its launch record could not be read (…)`), a translator refused a handover
  on what it was told (a plain fork writes none, and neither does a translator that found no folder that was its
  to take), a row that is not recorded, and a folder kept as unproven. None holds a prompt, a command line or
  message text.

The product check in [CONTRIBUTING.md](https://github.com/torad-labs/seatd/blob/main/CONTRIBUTING.md#tests) holds
this behavior against a stand-in `agy`. A release runs it on each platform it builds, against both forms
`seatd-pipe` ships in: the `seatd-pipe-<version>-<platform>.tar.gz` archive's own file, and the full archive's
`seatd-pipe`, the symlink to the multi-call `seatd` that an install from that archive runs. Each form is named to
the check by a label, and it proves only the forms it is named: see [Known limits](#known-limits).

#### Known limits

- **Not observed against Desktop or the live `agy`.** No run recorded for this work drove Desktop or the live
  `agy`: the automated checks drive a stand-in. The stand-in cannot settle these, so each is handled whatever the
  answer and proven for none:
  - *Whether `agy`'s exit ends the commands it started.* Nothing is assumed either way: a carried row is restored
    or said to be no longer running from what the operating system says of its process, never from `agy` having
    exited.
  - *Which id Desktop gives a session it resumes or clears.* A resume is recognised by the session id it is
    resumed under, and a `/clear` by the word of the launcher that ran the session before, each under a launcher
    that is validated. If Desktop gives a resumed session another id, or starts a new launcher at `/clear`,
    nothing is taken over: the command runs on,
    its row is not shown again in the new session, and a Stop that names it is refused as unknown.
  - *What Desktop does with its rows after `conversation_reset`.* A restored row is announced again under the id
    it had and listed, which changes nothing if Desktop kept the row and shows it again if it did not. How Desktop
    draws a row that leaves the list with no final status is not known either.
  - *How Desktop draws a row whose Stop succeeded while its task still runs*, as a subagent's still being carried out
    does and a command's the person is asked about. It is told success and then that the row still runs, so the row
    may leave the panel for an instant and come back.
- **An end nobody reported has no final status.** A command seen gone, with no report from `agy` and no Stop
  behind it that is known to have signalled it, is told once as "No longer running; its outcome was not reported."
  and then leaves the list: one line of progress, then a list without the row, and no final status. Desktop is
  never told it completed, failed or was stopped, because none of those is known. Who sees such an end differs by
  row. A restored carried row is watched, and so is a command whose turn was interrupted, where its launch can be
  verified, and a command an earlier Stop may or may not have signalled, from that Stop on: each ends when its exit
  is seen. A command `agy` left running on an open connection is not watched. With no report from `agy` (as when
  its banner was set aside, see "Messages from `agy`"), its row ends this way only when a Stop finds it gone,
  after a short wait for `agy`'s own report; until then it stays listed though its command has ended. The same is
  told of a command a Stop signalled before its connection was lost, when it is seen gone afterwards with no Stop
  pressed on its carried row: that row is called stopped only by a Stop pressed on it since.
- **A row with nothing recorded of it is known to one translator only.** A row that outlives its connection with
  no record kept of it (see "After a lost connection") is shown as "State unknown" by the translator that showed
  it and by no other. A Stop of it can only have Gemini look for the command, and it is never said to have ended,
  though its command may have: it stays listed until that translator ends. After the session is resumed under a new translator the row
  is not shown, and a command of it that still runs is listed nowhere.
- **A row still waiting for its launch when its connection is lost is found by its name alone.** On a
  connection a launch belongs to the call that recorded it, and another row that shares its task's name is
  refused. A row to which no launch had yet been tied when the connection was lost is looked up afterwards under
  the task name its record holds. Where `agy` gave two calls one task name, and the other call's row had ended
  before the translator next compared the two, nothing recorded shows the other claim any more: the waiting row
  is then read as that launch's, restored or said to be no longer running by it, and a Stop pressed on it acts on
  that launch. A refusal already written stays.
- **A subagent with no conversation proven its own is stopped only once `agy` names it.** A Stop is made only in the
  conversation `agy` named on that subagent's own call. A Stop waits for that name as long as the subagent runs, and
  sends nothing if it never comes. A conversation matched to the row some other way, such as one `agy` acknowledged in the parent's
  transcript, can end the row on its report but is never cancelled on. When two rows or two acknowledgements could
  be meant, none is matched, and a row that could have been meant stays one that could, after it has ended too. So
  a subagent known only from the transcript, as on a resumed session, ends on its report, and a Stop of it from Desktop
  goes on waiting: ask Gemini to stop it.
- **A report after a Stop does not end a subagent's row.** `agy` writes the same kind of report when a subagent has
  finished and when it asks for guidance and works on. From the moment a Stop starts to cancel a subagent, the row
  ends only when that subagent ends. A Stop of one that had in fact finished closes its row.
- **One instant in which a reused pid could be signalled.** A Stop reads the shell's pid, start and group in one
  read and signals the group in the same step, with nothing awaited between; the two are still separate system
  calls. If, between them, the shell exits and its pid is given to a new process that leads a group of its own,
  that group is sent the SIGTERM. A group's number is not reused while any process of the group lives, so only a
  command that ends in that instant is exposed. No process handle is used that would close the gap.
- **Carried rows can be missing from a list written during a model switch or `/clear`.** The launcher forgets the
  program's rows when it starts a new translator, and has them again when that translator lists them, which it
  does as it takes the earlier one's rows over. A list of the session's child seats written in between is without
  them. Nothing in between says a command ended.
- **After a Mac restarts, records from before it stay unresolved.** A command is said to have ended with a reboot
  only when its record is proven to be of this same machine. A Mac's records carry no identity that proves that
  yet, so a restart alone settles nothing there: the rows of commands started before it, where they are still
  shown, say "State unknown", Stop on them asks whether Gemini is to end the command, and the translator does not remove their folders. Removing
  one by hand is covered in
  [docs/deployment.md](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md#upgrading-or-restarting-the-daemon-without-losing-seats).
  On Linux the record names the machine, and a reboot is told.
- **The packaged check proves only the forms it is named.** `scripts/product-check.ts` checks each
  `<label>=<launcher>` it is given and refuses to run with none; it does not itself require both. Named one form,
  a pass says nothing of the other, and a `SEATD_PIPE_UNDER_TEST` set around it names none. The release workflow
  names both.
- **The Linux archives' check runs only in the release workflow.** In the repository's automation a Linux archive
  is checked only there, when a `v*` tag is pushed. The two macOS archives are also checked for each pull request,
  by a workflow that publishes nothing. No run of the `linux-aarch64` archive's check outside the release
  workflow's arm64 runner is recorded. Both workflows check the Intel Mac archive under Rosetta 2 on Apple
  silicon, and no run of it on an Intel Mac is recorded.
- **macOS runs of the revision that last changed this behavior are outstanding.** No macOS run of it is recorded
  yet: the whole check on Apple silicon, the packaged check of both forms there, and the packaged check of both
  forms of the Intel archive under Rosetta 2 are still to be run. The macOS runs that are recorded are of an
  earlier revision.

Upgrading with sessions open is covered under
[Rollout and rollback of per-task Stop](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md#upgrading-or-restarting-the-daemon-without-losing-seats).

## See also

- [Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md): messaging and the turn inbox.
- [Harness profiles](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md): pipe-related profile fields.
- [Troubleshooting](Troubleshooting.md) · [FAQ](FAQ.md)
