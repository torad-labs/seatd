# CLI Cheat Sheet

## Pick a command family

| Task | Command pattern |
| --- | --- |
| Compile trusted source | `seatd workflow build FILE --spec SPEC -o PLAN` |
| Check the contract | `seatd workflow check PLAN --spec SPEC` |
| Simulate, then replay | `seatd workflow test PLAN CASE --spec SPEC >history.json` then `seatd workflow replay PLAN history.json --spec SPEC` |
| Start an offline run | `seatd workflow run PLAN SUBJECT --spec SPEC --id ID --program-root DIR` |
| Inspect that local run | `seatd workflow show ID --program-root DIR` |
| Inspect a served run | `seatd workflow show ID --root DIR` |
| Read an individual batch item | `seatd workflow show BATCH --slot SLOT --root DIR` |
| Check a seat, not a run | `seatd --json status NAME` |

Uppercase words are placeholders. The singular workflow command is a client. The plural workflows command starts a coordinator. For a real session see [Dispatch](Dispatch.md); for mode selection and lost replies use [Operations](Operations.md).

## Seat commands

The commands and keys you'll use most. Full details: [docs/cli-reference.md](https://github.com/torad-labs/seatd/blob/main/docs/cli-reference.md).
New here? Start with [Quickstart](Quickstart.md). Coming from tmux? See [Migration from tmux](Migration-from-tmux.md).

Command names are case-sensitive camelCase (`readScreen`, not `read-screen`). For machine output, put `--json`
before the command: `seatd --json status worker-1`. Ordinary commands print one envelope; help stays text and
`subscribe` streams. For `type` and `sendMessage`, a separate `--json` after free text is rejected (exit 2) unless it follows the
literal `--`, where it is message text.

## Start

| Task | Command |
|---|---|
| Run a command and attach | `seat htop` |
| Run detached with a name | `seat --name api-server --detach bun run dev` |
| Run in another folder | `seat -C /path/to/project claude` |
| Declare a durable agent seat | `seatd declare worker-1 --provider claude --work-dir "$PWD" --env "PATH=$PATH"` |
| Declare only if the name is free | `seatd declare worker-1 --if-absent --provider claude --work-dir "$PWD"` |
| Start a declared seat | `seatd start worker-1` |
| Start and attach | `seatd start worker-1 --attach` |
| Resume a supported conversation; refuses if the profile's registry finds the selected session held by a live process | `seatd resume worker-1` |
| Restart; resume if the profile supports it | `seatd restart worker-1` |
| Launch from JSON (no shell) | `echo '{"seat":"job-1","argv":["make","test"],"workDir":"/path/to/project"}' \| seatd --json spawn` |
| Try fresh launches for declarations that aren't live | `seatd recover` |

## Stop

| Task | Command |
|---|---|
| Stop (keep declaration) | `seatd stop worker-1` |
| Remove the declaration without stopping the process | `seatd undeclare worker-1` |
| Send Ctrl-C | `seatd interrupt worker-1` |

## Look

| Task | Command |
|---|---|
| List seats | `seatd list` · `seatd list --by work` · `seatd list --by none` |
| Live dashboard | `seatd top` (`j`/`k` move, `Enter` view, `/` filter, `g` grouping, `q` quit) |
| Seat status summary | `seatd status worker-1` |
| Screen now | `seatd readScreen worker-1` |
| Scrollback text | `seatd capture worker-1 --lines 500` |
| Process, viewers | `seatd seatInfo worker-1` |
| Watch live (no typing) | `seatd attach worker-1 --read-only` |
| Wait until the seat reports the target activity state | `seatd wait worker-1 --until idle --timeout 30m` |
| Wait for a seat slot after a spawn refused `SEAT_CAPACITY_EXHAUSTED` | `seatd --json wait --capacity --timeout 30m` |
| Event stream | `seatd --json subscribe worker-1` |
| Told when the host's available memory drops below a level, and when it recovers (Linux) | `seatd --json subscribe --memory-below 14G --memory-recovered 16G` |
| Memory, CPU time and tasks | `seatd seatUsage` |
| Activity history over the last two hours | `seatd activityHistory --since 120` |
| Your own fleet assignment, from inside the seat (read-only) | `seatd fleet current --json` |

## Type and message

| Task | Command |
|---|---|
| Type a line + Enter | `seatd-send worker-1 run the tests` |
| Type text from a file as one paste | `seatd type worker-1 --paste --enter - < brief.md` |
| Send keys | `seatd sendKeys worker-1 Down Down Enter` |
| See the draft in a seat's input box (presses nothing) | `seatd submit-draft worker-1` |
| Submit that exact draft, once you decide it should go | `seatd submit-draft worker-1 --draft <id>` |
| Send one key (+ Enter) | `seatd sendKey worker-1 y` |
| Message an agent (queued, tracked) | `seatd sendMessage worker-1 "Please rebase on main"` |
| …and wait for a delivery verdict | `seatd sendMessage worker-1 --wait "Please rebase on main"` |
| Check a message (set `message_id` to the send result's `messageId`) | `seatd deliveryStatus "$message_id"` |
| Queue a turn safely (turn inbox) | `seatd inbox send worker-1 "Summarize the failures"` |
| Inbox queue / control | `seatd inbox pending worker-1` · `seatd inbox now worker-1 ID` · `seatd inbox cancel worker-1 ID` · `seatd inbox stop worker-1` |
| Resize the seat | `seatd resize worker-1 200x60` (2–1000 columns, 1–500 rows, and at most 200,000 cells) |

Key names: `Enter` `Escape` `Tab` `BTab` `Space` `BSpace` `Up` `Down` `Left` `Right` `Home` `End` `PageUp` `PageDown`
`Delete`, any single character, `C-x` (Ctrl, ASCII `@`–`_`, letters, `?` for DEL), `M-x` (Escape + one printable
ASCII character).

## Attach keys

Default prefix **Ctrl-A** (change with `SEATD_ATTACH_PREFIX`, e.g. `C-b`).

| Keys | Action |
|---|---|
| `Ctrl-A` `d` | Detach |
| `Ctrl-A` `[` | Copy mode (interactive attach): freeze view, select with the mouse, copy with your terminal (Ctrl-Shift-C) |
| `Ctrl-A` `]` | Back to live, paste with your terminal (Ctrl-Shift-V) |
| `Ctrl-A` `Ctrl-A` | Send a literal Ctrl-A |
| `Ctrl-C` | Goes to the program on an interactive attach (it does **not** detach); dropped when read-only |

Any interactive attach can resize the shared terminal to your window.

## Workspaces (tmux-style layouts)

| Task | Command |
|---|---|
| Create | `seatd workspace create dev api-server` |
| Split with another seat | `seatd workspace pane-split dev "$pane_id" worker-1 --axis vertical` |
| Open | `seatd workspace attach dev` |
| List / show ids | `seatd workspace list` · `seatd workspace show dev` |

Set `pane_id` to a pane ID from `seatd workspace show dev`.

Inside: prefix then `%` split right, `"` split below (both prompt for an existing seat), `o` next pane, `h/j/k/l`
focus, `c` new window, `n/p` windows, `z` zoom, `s/r` save/restore layout, `x` close pane (type `yes` to confirm),
`d` detach, `?` help.

## Groups

| Task | Command |
|---|---|
| Put a seat in a group | `--group batch` on `seat`, `declare` or `start` |
| Cap a group | `seatd groupSet batch --memory-max 12G --cpu-quota 400%` |
| Remove the CPU quota if the daemon has no quota ceiling | `seatd groupSet batch --cpu-quota none` |
| See a group | `seatd groupStatus batch` |

## Remote and browser

| Task | Command |
|---|---|
| List seats on another host | `seatd --remote user@host list` |
| Launch on another host | `seat --remote user@host htop` |
| Attach over SSH | `seatd --remote user@host attach worker-1` |
| Browser watch link (60 s, one use) | `seatd-web link` · `seatd-web link --control` allows the role's actions, including typing |
| Revoke browser access | `seatd-web revoke` |

## Diagnose

| Task | Command |
|---|---|
| Health check (lists every failing check) | `seatd doctor` |
| Versions and capabilities | `seatd version` |
| Install the latest release (the holder keeps running) | `seatd upgrade` · `seatd upgrade --check` · `seatd upgrade --rollback` |
| Who am I | `seatd whoami` |
| Help | `seatd help` · `seatd help status` |

More: [Troubleshooting](Troubleshooting.md) · [FAQ](FAQ.md).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK |
| 2 | Bad command line |
| 3 | Unknown seat or message |
| 4 | Refused or daemon unreachable |
| 5 | `wait` timed out; delivery failed, was unverifiable, or did not settle; or inbox send reported `uncertain` |

See also: [Agent Fleet Recipes](Agent-Fleet-Recipes.md) · [Desktop Pipe Seats](Desktop-Pipe-Seats.md) ·
[Agent integration guide](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md)
