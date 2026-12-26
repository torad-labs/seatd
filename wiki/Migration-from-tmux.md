# Migration from tmux

This page covers the terminal part of Seatd. If the script driving your sessions is also deciding which jobs may run next, keep the terminal interactions here and move the decisions into [a program](Programming.md). Use [receipts](Evidence.md) rather than a changing prompt to prove work finished.

seatd does the job people use tmux for when they run long-lived programs: keep them alive after you disconnect, let
you reattach, and let scripts type into them and read them. It is built for programs that drive programs, so the
model is a little different. This page maps tmux commands to seatd, then explains the differences.

## Cheat sheet

| tmux | seatd | Notes |
|---|---|---|
| `tmux new -s api` | `seat --name api bash` | `seat` runs any command; on a terminal it attaches at once. |
| `tmux new -d -s api 'bun run dev'` | `seat --name api --detach bun run dev` | Arguments are argv, not a shell string. |
| `tmux new -d -s api -c /path/to/project …` | `seat -C /path/to/project --name api --detach …` | |
| `tmux new -d -s api -e KEY=VALUE …` | `seat -e KEY=VALUE --name api --detach …` | |
| `tmux ls` | `seatd list` | Grouped by repository and work label (or checked-out ref when unlabeled), including retained exits. Use `--by none` for a flat table. |
| — | `seatd top` | Live dashboard of every seat. |
| `tmux attach -t api` | `seatd attach api` | |
| `tmux attach -r -t api` | `seatd attach api --read-only` | Read-only viewers also don't resize the seat. |
| `C-b d` (detach) | `C-a d` | Default prefix is **Ctrl-A**; set `SEATD_ATTACH_PREFIX=C-b` to keep your habit. |
| `C-b [` (copy mode) | `C-a [` | Freezes your view; select with the mouse, copy with your terminal. `C-a ]` returns to live. |
| `C-b ]` (paste buffer) | Your terminal's paste | seatd has no paste buffers; your terminal's clipboard is used. |
| `tmux detach-client -s api` | — | Detach is local to each viewer. |
| `tmux send-keys -t api 'make test' Enter` | `seatd sendKeys api m a k e Space t e s t Enter` | Or simpler: `seatd type api --enter make test`. |
| `tmux send-keys -t api -l 'text'` | `seatd type api text` | Literal text, no Enter. |
| `tmux send-keys -t api C-c` | `seatd interrupt api` | Or `seatd sendKeys api C-c`. |
| `tmux send-keys -t api y Enter` | `seatd sendKey api y` | `sendKey` adds Enter for you. |
| `tmux load-buffer f; tmux paste-buffer -r -t api` | `seatd type api - < f` | Send the file without adding Enter. Use `--paste` if the program expects bracketed paste. |
| `tmux capture-pane -p -t api` | `seatd readScreen api` | The visible screen. |
| `tmux capture-pane -p -S -500 -t api` | `seatd capture api --lines 560` | `--lines` counts scrollback and visible rows together. To approximate `-S -500`, add the screen height (here 60) to 500; seatd caps the result at 10,000 rows and 128 KiB. |
| `tmux capture-pane -e -p -t api` | `seatd --json readStyledScreen api` | Style sequences are in `.result.text`; the human view escapes them rather than rendering them. |
| `tmux pipe-pane -t api 'cat >> log'` | `seatd logOutput api /path/to/log` | `seatd logOutput api --off` stops it. |
| `tmux resize-window -t api -x 200 -y 60` | `seatd resize api 200x60` | |
| `tmux rename-session -t api web` | `seatd rename api web` | |
| `tmux kill-session -t api` | `seatd stop api` | Keeps the declaration; add `seatd undeclare api` to forget it. |
| `tmux respawn-pane -k -t api` | `seatd restart api` | For declared seats; resumes a conversation if the program's profile supports it. |
| `tmux has-session -t api` | `seatd --json status api \| jq -e '.ok and (.result.process.hasExited == false)'` | Tests whether the seat is live; `status` alone also reports retained exits. |
| `tmux wait-for chan` / `wait-for -S chan` | `seatd --json waitFor chan` / `seatd signalChannel chan` | A pending signal is saved for the next waiter (in the current daemon run). `waitFor` waits at most five minutes. Proceed only when `.ok` and `.result.signaled` are both true; timeout returns exit 0 with `signaled:false`. |
| `tmux display -p '#{pane_pid}'` | `seatd --json seatInfo api \| jq -er '.result.pid'` | Without `--json`, `seatInfo` prints a report: process, foreground program, viewers. |
| `tmux split-window`, `new-window`, layouts | `seatd workspace …` | See [Workspaces](#workspaces). |
| `tmux -L other …` | `seatd --root /path/to/other-root …` | One daemon per root folder. |
| `ssh host tmux attach -t api` | `seatd --remote user@host attach api` | Runs the remote host's installed `seatd` through SSH. |
| — | `seatd wait api --until idle,waiting,dead` | Block until the program is idle, waiting for input, or reported dead; a seat the daemon can no longer subscribe to can return exit 3. |
| — | `seatd sendMessage api "…"` | A tracked message to an agent; delivery can be checked with `deliveryStatus`. |

Things tmux has that seatd does not: status lines, hooks, key-binding configuration beyond the prefix, nested
sessions in the tmux sense, and multiple windows *inside* one seat. A seat is one program in one PTY; layouts of
several seats are workspaces.

## Attach keys

| Keys | Action |
|---|---|
| `Ctrl-A` `d` | Detach (also from copy mode). |
| `Ctrl-A` `[` | Copy mode: this viewer's display freezes and the mouse selects text; copy with your terminal (usually Ctrl-Shift-C). |
| `Ctrl-A` `]` | Back to live. Paste with your terminal (usually Ctrl-Shift-V or Shift-Insert). |
| `Ctrl-A` `Ctrl-A` | Send one literal Ctrl-A to the program. |
| `Ctrl-C` | Goes to the program. It never detaches. |

Copy mode holds only your viewer; the program and other viewers keep running, and keys you press in copy mode stay
local. Outside copy mode the mouse belongs to the program, as in a plain terminal. If you set the prefix to Escape,
copy chords are not reserved (Escape + `[` starts ordinary terminal input sequences), so use another prefix if you
want copy mode.

`SEATD_ATTACH_PREFIX` accepts `C-b`, `^B`, or a raw control character.

## Workspaces

tmux's windows and split panes become **workspaces**: saved layouts of existing seats. Closing a pane or deleting a
workspace never stops a seat.

```sh
seatd workspace create dev api                         # window "main" showing seat api
seatd workspace show dev                               # ids of windows, panes and splits
```

Set `pane_id` to one of the pane IDs `show` printed (for example `pane_id=…`), and replace `/path/to/app.log` with a
log file that exists. Then:

```sh
seatd workspace pane-split dev "$pane_id" worker-1 --axis vertical
seatd workspace pane-launch dev "$pane_id" logs -- tail -f /path/to/app.log   # start a new seat in a split
seatd workspace attach dev
```

Inside an attached workspace, after the prefix: `%` split right, `"` split below, `o` next pane, `h/j/k/l` focus,
`c` new window, `n/p` next/previous window, `1`–`8` select window, `z` zoom, `s/r` save/restore layout, `x` close
pane, `d` detach, `?` help.

## Conceptual differences

**A seat is one program, not a shell you type into.** `seat htop` runs `htop` directly in a PTY. If you want a shell,
run one: `seat bash`. Arguments are passed as argv, never parsed by a shell, so `seat grep -r 'a b' .` passes
`a b` as one argument exactly as typed.

**Declarations keep launch settings.** `seat` and `seatd start` store a *declaration* (the command, folder,
environment and group) in the daemon's database. `seatd stop` ends the process but keeps the declaration for a later
`seatd start NAME`; `start` can update stored environment values. After a reboot, seatd restores eligible interrupted
declared seats; it does not start every declaration (seats you stopped, never started, or that finished stay
stopped), and conversation recovery is opt-in. `seatd undeclare` forgets a declaration. A one-off launch that should
leave no record uses `seatd spawn` with a JSON request.

**seatd understands screens.** Terminal seats have a PTY and a parsed screen, so `readScreen` returns exactly what a
person would see. `status` shows the assessed activity: working, idle, waiting, dead, or unknown. In JSON, consult
`activity.evidence.state` for an unknown assessment. For known
programs (Claude Code, Codex and others described by a [harness
profile](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md)) this includes spinners, dialogs and
the agent's last reply.

**Messages to agents are tracked, not just typed.** `send-keys` types blindly. seatd has that (`type`, `sendKeys`),
plus `sendMessage`, a tracked message the daemon delivers through the terminal or the program's native messaging
channel, whose delivery you can check; and a per-seat *turn inbox* (`seatd inbox send`) that queues a whole prompt
until the agent finishes its current turn.

**Access is the socket plus a token.** The owner-only root restricts who can reach the socket. Control requires a
valid token: host, role, and seat tokens can drive any seat. Every seat gets its own token in `SEATD_SEAT_TOKEN`, so a
program inside a seat can control other seats, just as a tmux pane can run `tmux send-keys` to another. An attach
token is scoped to one seat, not read-only; it can write and resize. For browser viewers who must not type, use a
watch-only invitation (`seatd-web link`).

**Resource limits.** Linux normally uses a systemd user scope per seat with memory, CPU and task caps, and seats can
share a capped group (`seatd groupSet`). On macOS launchd manages the services, while seatd tracks seat processes and
measures usage without enforcing caps. tmux has no equivalent.

**JSON envelopes.** Put `--json` before the command (`seatd --json list`) and ordinary commands print one line of
`{"ok":…,"command":…,"result":…}`. Help stays text and `subscribe` streams event lines. No format strings to parse.

**Names.** `seat` without `--name` picks a readable name from the folder: `<project>-<worktree>-<program>`, with
`-2`, `-3` if taken. Names are case-sensitive.

## Why seats survive daemon restarts and upgrades

In tmux, the server process owns every PTY. Upgrade tmux and you either keep the old server running forever or lose
your sessions; if the server crashes, every session goes with it.

seatd splits that job in two:

```
  you, scripts, agents
          │  JSON over <root>/seatd.sock
          ▼
  ┌──────────────────┐         ┌──────────────────┐
  │  seatd-daemon    │◀───────▶│  seatd-holder    │──▶ PTY ──▶ claude
  │  verbs, screens, │ holder  │  owns every PTY  │──▶ PTY ──▶ htop
  │  database, API   │ .sock   │  + recent output │──▶ PTY ──▶ bun run dev
  └──────────────────┘         └──────────────────┘
```

- **`seatd-holder`** is small and does almost nothing: it holds every seat's PTY and process and keeps a replay of
  recent output. It doesn't parse anything and knows nothing about verbs, so it rarely needs to change.
- **`seatd-daemon`** does everything else: the socket, every command, the terminal emulation, the database,
  messaging and status.

With the default separate holder running, PTY seats survive a daemon restart or crash: they stay in the holder. The next daemon connects to
the holder, takes every seat back, and rebuilds each screen from the holder's checkpoint and replay. No program
notices. That is why upgrading is just:

```sh
# reinstall the programs into ~/.local/lib/seatd, then:
systemctl --user restart seatd                          # Linux
launchctl kickstart -k gui/$(id -u)/ai.torad.seatd      # macOS
```

`install` replaces each file rather than writing into it, so the running daemon keeps the files it has open.

The other direction does end seats: **restarting `seatd-holder` ends the PTYs it owns**, so a new holder version
takes effect only at the next holder restart you choose to make. Afterwards: Eligible plain programs restart fresh. Automatic recovery of resumable or wake-enabled declarations is off by default. With it on, a resumable seat needs a stored or declared session ID; a wake-only seat starts fresh. To bring one seat back manually, use `seatd resume NAME` for a resumable conversation or `seatd start NAME` for a fresh launch. `seatd recover` attempts fresh starts of all non-live declarations.

Pipe seats have no PTY or screen: their launchers keep the processes running and can re-register them if the daemon
admits them. With the holder disabled (`SEATD_TERMINAL_HOLDER=off`), a daemon stop ends its directly owned PTYs.

Enable the holder service on its own (`systemctl --user enable --now seatd-holder seatd`), and set any `SEATD_ROOT`
identically for both services.

## Running tmux and seatd side by side

Installing seatd changes nothing about existing tmux sessions; nothing migrates them automatically. Move a program
over by starting it in seatd and stopping it in tmux when you're ready.

While both run, `seatd legacy` passes one explicit command to tmux and returns its exit code, stdout and stderr in the
usual JSON envelope:

```sh
echo '{"args":["capture-pane","-p","-t","%1"]}' | seatd --json legacy
```

Optional `socket` selects a named tmux server (`-L`) and `input` supplies stdin. `SEATD_LEGACY_TMUX_BIN` names a
different tmux executable. seatd never falls back to tmux on its own.

## See also

- [CLI Cheat Sheet](CLI-Cheat-Sheet.md)
- [Agent Fleet Recipes](Agent-Fleet-Recipes.md)
- [CLI reference](https://github.com/torad-labs/seatd/blob/main/docs/cli-reference.md)
- [Architecture](https://github.com/torad-labs/seatd/blob/main/docs/architecture.md)
