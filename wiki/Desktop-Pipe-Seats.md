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
| `seatd-pipe --agy …` | Runs `agy` on a terminal it holds and translates between it and Desktop's stream. Options: `--agy-bin`, `--agy-prefix`. |
| `seatd-pipe --codex …` | Translates Desktop's stream to `codex app-server`. Options: `--codex-bin`, `--codex-prefix` (default model prefix `claude-oai--`). |
| `seatd-pipe --sync-agy [--watch]` | Mirrors standalone `agy` CLI transcripts into `~/.claude/projects/` so they appear alongside Claude Code's. `--watch` rescans every 5 s. On Linux the optional `seatd-agy-mirror.service` runs it. |

`seatd-pipe` gives `agy` a private folder for the session: a hook file, through which `agy` asks before each tool call,
and shell shims that record which process each command is. The folder goes when the session closes. `agy` runs on your
own profile, as it is, and the folder you opened the session in is trusted for that session.

### A Gemini session in Desktop

`agy` keeps the conversation, the messages waiting behind an answer, the model and its schedules. `seatd-pipe` types what
Desktop sends and tells Desktop what `agy` shows and records. So a session does what `agy` does:

- **A message during an answer** goes to `agy` at once, which answers it when the running answer ends. **Send now** is
  `agy`'s own key: everything waiting goes in at its next break.
- **Stop** ends the answer. The messages waiting in `agy` come back to your input together, after anything you were
  typing. Messages Desktop itself still held, because words of the answer were already showing, are sent by Desktop
  when the answer stops.
- **The model and the effort** change with `agy`'s own command, also during an answer. `agy` opens with the last one
  picked.
- **A command left running** has a row in Desktop. Its Stop ends that command alone, and only when `seatd-pipe` recorded
  which process it is; otherwise Stop says it could not.
- **What `agy` has no place for** is named back to Desktop, and the session opens and goes on without it.

The product check in [CONTRIBUTING.md](https://github.com/torad-labs/seatd/blob/main/CONTRIBUTING.md#tests) holds this
against a stand-in `agy`, and `bun run check:agy-use-cases` runs every use case against the real one.

## See also

- [Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md): messaging and the turn inbox.
- [Harness profiles](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md): pipe-related profile fields.
- [Troubleshooting](Troubleshooting.md) · [FAQ](FAQ.md)
