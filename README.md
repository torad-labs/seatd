# seatd

**seatd is an agent-native PTY and pipe session daemon. It is written in Bun, uses a Rust rio-vt screen engine, and
replaces tmux for long-lived terminals and AI coding-agent fleets.**

Seatd is built by [Torad Labs](https://torad.ai/). The [Seatd project page](https://torad.ai/seatd) shows how seats run on Linux and macOS.

Each program runs in a named *seat*. Terminal seats have a PTY and a parsed screen. Pipe seats keep the caller's
standard streams and have no PTY or screen.
You can start, type into, read, watch, attach to and stop seats from the `seatd` CLI, from your own code over a
Unix domain socket, or from a browser. seatd is built to run dozens of agent CLIs (Claude Code, Codex and others)
side by side. With the separate holder running, the PTYs it owns survive a daemon restart or upgrade. Pipe seats'
launchers keep their processes running and can re-register them, if admitted, when the daemon returns.

## Why seatd instead of tmux

| | tmux | seatd |
|---|---|---|
| Screen | Pane text you scrape with `capture-pane` | Terminal seats have a PTY and a native VT screen model (rio-vt, in Rust), readable as plain or styled text with a change hash. Pipe seats have no PTY or screen |
| Programmatic access | Shell out and parse text | Structured JSON protocol over a Unix domain socket, a TypeScript client (`@seatd/client`), and `--json` on most non-interactive commands (not on interactive attach) |
| Containment | Child processes of the server | Linux: each seat runs normally in a capped systemd scope, with optional group slices (memory, CPU and task caps). macOS: seatd tracks seat processes and measures usage without enforcing caps |
| Daemon restart | Restarting the server kills every session | With the separate holder (`seatd-holder`) running, the PTYs it owns survive a daemon restart or crash. Pipe seats' launchers keep their processes running and can re-register if admitted |
| Launching | A single command string goes through a shell; launch commands also accept direct argv | argv only, with zero shell evaluation. Programs on `PATH`, absolute paths and relative paths just work |
| Program knowledge | None | Reloadable JSON harness profiles (`SIGHUP`, no restart) that describe how to resume, read and message each agent CLI |
| Agent awareness | None | Per-seat `working` / `idle` / `waiting` / `dead` / `unknown` state, `seatd wait`, event streams, and a tracked message queue (`sendMessage`, turn inbox); [waits](docs/cli-reference.md#wait) follow activity and delivery changes on supporting daemons |

You also get tmux-style workspaces (split panes, windows, saved layouts), a live roster (`seatd top`), remote use over
SSH (`--remote user@host`), and a loopback browser gateway (`seatd-web`) for watching a seat from your phone.

## Status and platforms

seatd is **pre-1.0** (version 0.3.0). Wire protocol 1 is kept backward-compatible. The CLI and configuration may still change between
releases.

The runtime floors below are for the release archives. A build from source depends on its own toolchain and the
library symbols the resulting binaries reference.

| Platform | Supported | Runtime requirements |
|---|---|---|
| Linux x86_64 | Yes | glibc ≥ 2.39, libstdc++, a systemd user session for capped seats |
| Linux arm64 (aarch64) | Yes | glibc ≥ 2.41, libstdc++, a systemd user session for capped seats |
| macOS arm64 (Apple silicon) | Yes | macOS 13 or newer. Runs under launchd. Group caps are measured, not enforced |
| macOS x86_64 (Intel) | Built, unproven | A release archive is built for it, cross-built on Apple silicon and only run under Rosetta 2 before release. No Intel Mac has proven it, and its macOS floor is unmeasured |
| Windows | No | |

The compiled programs carry their own Bun runtime. You only need Bun (1.4.5) and Rust (1.94.1, which rustup installs
automatically from the pinned toolchain) to **build** seatd. On macOS the build also needs the Xcode Command Line Tools.

## 60-second quickstart

Here's the Linux path with systemd. For macOS, use the launchd steps in [docs/deployment.md](docs/deployment.md).

```sh
# 1. Build (makes the programs, the screen library and the service files in dist/)
git clone https://github.com/torad-labs/seatd.git && cd seatd
bun install --frozen-lockfile --ignore-scripts
bun run build
```

Then install and start the services in one step. It runs in a subshell with `set -e`, so a failed copy stops
everything before any service is enabled, without closing your terminal:

```sh
(
  set -e
  cd dist
  # Multi-call seatd binary, its applet symlinks, and the screen library beside it
  install -d ~/.local/lib/seatd ~/.local/bin ~/.config/systemd/user
  install -m 0755 seatd ~/.local/lib/seatd/
  for app in seatd-daemon seatd-holder seat seatd-attach seatd-send seatd-pipe seatd-web seatd-workflows; do
    ln -sf seatd "$HOME/.local/lib/seatd/$app"
  done
  install -m 0644 libseatd_screen.* ~/.local/lib/seatd/
  for bin in seat seatd seatd-attach seatd-send seatd-pipe seatd-web seatd-workflows; do
    ln -sf "$HOME/.local/lib/seatd/$bin" "$HOME/.local/bin/$bin"
  done
  # The terminal holder and the daemon as user services
  install -m 0644 seatd.service seatd-holder.service ~/.config/systemd/user/
  systemctl --user daemon-reload
  systemctl --user enable --now seatd-holder seatd
  ~/.local/bin/seatd doctor
)
export PATH="$HOME/.local/bin:$PATH"   # add this line to your shell profile too
```

To try seatd without services, run `~/.local/lib/seatd/seatd-daemon` in a terminal. It starts a holder for itself.
On Linux without `systemd-run`, start the daemon with `SEATD_ALLOW_UNCAPPED=1` to allow uncapped seats. If
`systemd-run` exists but can't reach your user manager, fix the user session: this setting doesn't bypass it.

Now run something in a seat. A seat starts in your current folder, so go to one of your own projects first. `seat` is
the quick launcher: it attaches when stdin is a terminal unless you pass `--detach`. The second example needs Claude
Code's `claude` on your `PATH`; any other program works the same way.

```console
$ cd ~/projects/shop
$ seat --name demo --detach -- top
✓ started demo
  pid   48213
  wake  not sent

$ seatd start worker-1 --provider claude --work-dir "$PWD"
✓ started worker-1
  pid   48297
  wake  not sent

$ seatd list --by none
SEAT      REPO       WORK  ACTIVITY   STATE    PID    EPISODE  RECENT
demo      acme/shop  main  ● working  running  48213  -        ·····························●
worker-1  acme/shop  main  ◐ waiting  running  48297  -        ·····························◐

$ seatd readScreen demo
top - 14:02:11 up 3 days,  2:41,  1 user,  load average: 0.42, 0.37, 0.31
Tasks: 312 total,   1 running, 311 sleeping,   0 stopped,   0 zombie
…

$ seatd attach worker-1          # Ctrl-A then d detaches. Ctrl-C goes to the program.
$ seatd stop demo
✓ stopped demo
```

`seatd start` stores a durable *declaration* (program, folder, environment), so `seatd start worker-1`,
`seatd resume worker-1` and `seatd recover` can bring the seat back later. Arguments after `--` are passed to the
program as argv. Most non-interactive commands take `--json` and print one success or error envelope,
`{"ok":true,"command":…,"result":…}`, with stable exit codes. `subscribe --json` prints the acknowledgement and then
one JSON line per event, as do `subscribe --group <group>` and `subscribe --all` for group-scoped and daemon-wide
streams. Interactive attach doesn't accept `--json`.

With a matching CLI and a daemon advertising `fleet-v1`, use `seatd fleet attention` to find open
questions, permission requests, blocked work and results awaiting review. Use `seatd version --json`
to check the connected daemon's capabilities first.
[Manage assignments](docs/cli-reference.md#fleet) separately from starting seats and sending prompts. A worker can
report a result without marking its own work verified. Use `seatd fleet changes --repo PATH` to inspect
reported commits together, and `fleet review` to check a specific result. A seat that lost its context can run
[`seatd fleet current --json`](docs/cli-reference.md#fleet-current) to read its own active assignment, including
a task-local revision and counts of unverified and failed prerequisites. It sends or wakes nothing.
[Measure a private fleet](docs/fleet-reliability.md)
without involving real agents.

[Attempt leases](docs/cli-reference.md#attempt-leases) (`attempt-leases-v1`) let a local host
reserve isolated environments for live seat generations. The environment enforces the write fence.

[Task signals](docs/cli-reference.md#task-signals) are separate, local and off by default. The host can opt a
running seat into an episode and report structured outcomes without streaming terminal content. Disable with
`seatd task-signals SEAT disable`; nothing is inherited by a child, restart or later run.

In an interactive attach, `Ctrl-A` `[` enters copy mode (select with your terminal) and `Ctrl-A` `]` returns to live.
Copy mode isn't available in `--read-only` attaches or when Escape is the prefix. `Ctrl-A` `Ctrl-A` sends a literal
Ctrl-A only outside copy mode.

## Disposable seats

```sh
seatd isolate launch scratch --mode ephemeral -- /bin/sh
seatd attach scratch
seatd stop scratch
seatd isolate status scratch --json
```

Use **ephemeral only for trusted commands**. An empty work directory, private home and clean environment
make independent runs convenient, not secure: the same user can still reach host files, sockets and the
network. Nothing is copied from your project. For a separate workload boundary an operator can configure
[NVIDIA OpenShell](docs/cli-reference.md#isolate). Neither mode falls back to a native launch.

## Architecture at a glance

```mermaid
flowchart LR
  cli["seatd / seat CLI<br/>seatd-send · seatd-attach"]
  agents["Agents and scripts<br/>(@seatd/client)"]
  browser["Browser"]
  web["seatd-web gateway"]
  pipe["seatd-pipe<br/>(pipe seats, e.g. Claude Desktop sessions)"]

  subgraph daemon["seatd-daemon"]
    verbs["Verbs · declarations · status<br/>messaging · SQLite"]
    engine["rio-vt screen engine<br/>(Rust cdylib via bun:ffi)"]
  end

  holder["seatd-holder<br/>(owns PTYs + output replay)"]
  seats["PTY seats<br/>(Linux: normally capped systemd scopes / macOS: tracked processes)"]

  cli -->|"seatd.sock · wire protocol 1"| daemon
  agents -->|"seatd.sock · wire protocol 1"| daemon
  browser -->|"HTTP / WebSocket"| web
  web -->|"seatd.sock"| daemon
  pipe -->|"register + report"| daemon
  verbs --- engine
  daemon -->|"holder.sock"| holder
  holder --> seats
```

`seatd-daemon` serves the length-prefixed JSON protocol on `seatd.sock` and handles every verb. It feeds each
PTY seat's output through the Rust rio-vt engine to keep a live screen model. `seatd-holder` is a deliberately small
second process that only owns PTYs and a replay of recent output. With the separate holder running, a daemon restart
or crash ends none of the PTYs it owns: the next daemon adopts them. Restarting the holder ends the PTYs it owns.
If the holder reports lost output, `seatd --json capture SEAT` reports `isTruncated` until a complete replay.
If the daemon knows it cannot queue a terminal write, it refuses the write rather than silently dropping it.
Pipe seats (`seatd-pipe`) keep their caller's stdin and stdout, with no PTY or screen. Their wrapper owns the program,
keeps it running through a daemon restart and can re-register it, if admitted, when the daemon returns. They are listed and stoppable like any other seat,
which is how Claude Desktop's Code sessions become seats. The target launcher handles messages, questions and
model changes without borrowing another session. After a rewind, switching from `agy` back to Claude Code
continues the current conversation without repeating the rewind. Desktop receives the program's task list
together with any child seats launched from it.
Each launch uses one child stream. [Adapters and translators](docs/pipe-adapters-v2.md) preserve native
Desktop messages byte for byte and translate AGY’s session records into Desktop replies. A model change
transfers control only when the replacement is accepted. If AGY shuts down without confirming it read an
inbox message, the message stays unconfirmed rather than being sent again.
[Pipe Stream v2](docs/pipe-stream-v2.md) journals stdout, stderr, observed process events and action receipts
for replay after exit. Keep the state directory private: it holds raw program data and a control token.
Use `seatd-pipe --sources-v2` to discover recordings and `--stream-v2 NEW_DIR` to select a directory.
For sessions using `agy`, see [Desktop permissions](docs/architecture.md#desktop-permissions)
for the difference between a permission mode, a launch rule and a one-time approval.
If `agy` gives a turn up on a [temporary backend failure](docs/architecture.md#recovering-an-interrupted-agy-turn),
the launcher keeps the turn open and asks the same conversation to continue. Stop cancels the wait.

## Project workflows

On a fresh daemon root, run `seatd workflows --programs` from your login shell. It creates a private program
store once and reopens it on restart. In another terminal run `seatd workflow list`. No token export, role
or repeated root flag is needed. Existing graph coordinators still use `seatd workflows`. For a trusted native
command, run `seat --name demo --detach -- /bin/sh`; no workflow service, profile or WebAssembly module is required.

[Compose portable programs](examples/workflows/portable/README.md) with build-only libraries, then run the verified plan without them.

A [confined transform](docs/workflow-sdk.md#confined-transforms) accepts a bounded input without giving the guest access to host services.

[Field-granted subscribers](docs/workflow-sdk.md#program-observations) read independently of the programs they follow.

Use [extension ports](docs/workflow-sdk.md#attached-programs) to request a dependency without letting its producer approve the result.

Build a TypeScript workflow into a portable plan, verify it without executing project code, and simulate
its recorded cases before launching workers. The optional `seatd-workflows` service stores each live
run in SQLite and uses the daemon's [managed pipes](docs/managed-pipes.md) for its sessions.
It can also [watch a pipe it doesn't own](docs/workflow-sdk.md#observing-pipes) without sending input or
claiming it. Each workflow chooses which extra facts reach its decisions.
A [managed program endpoint](docs/workflow-sdk.md#managed-program-endpoints) can serve several actions on one assignment.
Submit a [bounded worklist](docs/workflow-sdk.md#bounded-program-items) to share capacity without sharing a worker lifetime.

```sh
seatd workflow build examples/workflows/closeout.ts -o closeout.json
seatd workflow check closeout.json
seatd workflow test closeout.json
```

Only build plans from trusted projects. Live activities execute as the coordinator user. See the
[workflow SDK](docs/workflow-sdk.md) and [deployment guide](docs/deployment.md#workflow-coordinator).
[Subscription programs](docs/workflow-sdk.md#subscription-programs) use a private workflow root
for durable requests, recovery and replay. They do not take over the live graph coordinator.
For unattended runs, the [optional resolver pool](docs/workflow-sdk.md#unattended-recovery)
bounds recovery attempts. Use `recovery: "retry-only"` on a review that must produce its own verdict.
Hosts can follow case openings and expirations with `seatd workflow case-event ID CURSOR`.
The [research](integrations/research/README.md) and [Campaign](integrations/campaign/README.md)
integrations include observation and rollback. Neither changes an existing project when seatd starts.

## Documentation

| Guide | What's in it |
|---|---|
| [Getting started](docs/getting-started.md) | Requirements, building, installing from a release, your first seats |
| [Deployment](docs/deployment.md) | systemd and launchd services, configuration reference, state files, seat groups and limits, upgrades, reboot behavior, remote and browser access, security |
| [CLI reference](docs/cli-reference.md) | Every `seat`, `seatd`, `seatd-send`, `seatd-attach`, `seatd-pipe`, `seatd-web` and `seatd-workflows` command, option and exit code |
| [Agent integration](docs/agent-integration.md) | Driving seats from programs: JSON output, events, `wait`, messaging, the turn inbox, the socket protocol |
| [Harness profiles](docs/harness-profiles.md) | `harness-profiles.json`: teaching seatd about an agent CLI, field by field |
| [Architecture](docs/architecture.md) | Processes, the wire protocol, the screen engine, the code layout, developing seatd |

The [wiki](wiki/Home.md) has task-oriented pages:

- [Programming handbook](wiki/Programming.md) · [Offline HTML](docs/handbook.html) (download the raw file and open locally)
- [Quickstart](wiki/Quickstart.md): Linux and macOS, start to finish
- [Migration from tmux](wiki/Migration-from-tmux.md): the tmux → seatd command map
- [CLI cheat sheet](wiki/CLI-Cheat-Sheet.md): the commands and keys you'll use most
- [Agent fleet recipes](wiki/Agent-Fleet-Recipes.md): running and coordinating many agents
- [Desktop pipe seats](wiki/Desktop-Pipe-Seats.md): making Claude Desktop sessions into seats
- [Troubleshooting](wiki/Troubleshooting.md) and [FAQ](wiki/FAQ.md)

With a supporting daemon, `seatd-pipe` protects launch reports, input retrieval and metering independently of
the program's seat token. See [launcher control](docs/architecture.md#launcher-control) for reconnect behavior
and legacy compatibility.

A supporting holder verifies the controller before handing over terminals. A daemon can still reconnect to a
legacy holder and will identify that mode in its log. Let existing terminals drain before changing holders.

## Contributing, security and license

- **Contributing:** see [CONTRIBUTING.md](https://github.com/torad-labs/seatd/blob/main/CONTRIBUTING.md). To develop
  from source, run `bun install --frozen-lockfile --ignore-scripts`, `bun run build-native`, then
  `bun apps/feature-daemon/src/main.ts`. Check a finished change once with `bun run check:changed`, which covers only
  the files that changed; CI runs the whole suite on Linux and macOS. No Node binary is needed or used.
- **Security:** please report vulnerabilities privately as described in
  [SECURITY.md](https://github.com/torad-labs/seatd/blob/main/SECURITY.md).
- **Code of conduct:** [CODE_OF_CONDUCT.md](https://github.com/torad-labs/seatd/blob/main/CODE_OF_CONDUCT.md).
- **License:** see [LICENSE](https://github.com/torad-labs/seatd/blob/main/LICENSE). The vendored
  [rio-vt](packages/screen-engine/native/vendor/rio-vt) terminal crate is MIT-licensed.
