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

With the default `agy`, Desktop's Stop on a background task ends that one task and nothing else. A command is
stopped by the process its own call launched, so two tasks running the same command are told apart. A subagent is
stopped through its own conversation. A schedule is stopped because the session runs schedules itself: `agy`'s
native `schedule`, which nothing outside `agy` can cancel, is refused, and Gemini is given a
`seatd_owned_schedules` connector to schedule, list and cancel wakeups instead. These schedules live as long as the
session's translator does. To do this the translator gives `agy` a private folder (a hook file and shell shims,
removed when the session ends). `--acp-schedule-owner=agy` leaves schedules to `agy`, and
`--acp-launch-witness=off` leaves the folder out, which returns command stops to matching by command line.

A session on `agy` is given what a Claude session is given: Desktop's whole system prompt, each MCP
server's instructions, the model ids Desktop accepts, and every tool whole. What it is told goes in
its appended system prompt, given again whenever it changes; its servers go in a second private
folder that `agy` reads its MCP config from, where every tool stays callable through
`call_mcp_tool` whatever else the person installed. `agy` connects those servers at its first prompt,
so opening sends one short notice and ends it once they have connected. `--acp-mcp-folder=off` sends
the servers over ACP instead, where `agy` holds them to its 20,000-token tool budget
(`docs/architecture.md`, "What a Gemini session is given").

## See also

- [Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md): messaging and the turn inbox.
- [Harness profiles](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md): pipe-related profile fields.
- [Troubleshooting](Troubleshooting) · [FAQ](FAQ)
