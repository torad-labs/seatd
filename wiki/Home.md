# seatd

[Programming handbook](Programming.md) · [Offline HTML](https://github.com/torad-labs/seatd/blob/main/docs/handbook.html) (download the raw file and open locally)

**seatd is a session daemon for long-lived terminal programs, built for fleets of AI coding agents.** Think of it as
tmux with an API: each program runs as a *seat*, normally in its own PTY with a live model of its screen, and one
Unix socket lets people and programs start, stop, type into, read, watch and attach to seats.

```sh
seat --name api-server --detach bun run dev     # run anything, detached, with a name
seatd list                                      # group by repository and work label (or checked-out ref); includes retained exits
seatd readScreen api-server                     # the screen as text, without attaching
seatd attach api-server                         # interactive; Ctrl-A d detaches
```

## What makes it different

- **Seats survive daemon restarts and upgrades.** By default a separate process, the terminal holder
  (`seatd-holder`), owns the PTYs. Terminal seats have a PTY and a parsed screen. With the default separate holder running, its PTYs survive a daemon restart or crash; with the holder disabled, a daemon stop ends its directly owned PTYs. Restarting the holder ends the PTYs it owns. Pipe seats have no PTY or screen: their launchers keep the processes running and can re-register them if the daemon admits them.
- **Agent-native API.** A JSON protocol over a Unix socket, a `--json` envelope mode for ordinary commands, a typed
  TypeScript client, readable screens, activity states (`working`, `idle`, `waiting`, `dead`), event streams,
  `seatd wait`, and two ways to deliver a message to an agent safely: a tracked outbox and a per-seat turn inbox.
- **Argv, never a shell.** Programs and arguments are passed as argv. A message inside an argument is data, not shell
  source.
- **Contained.** Linux normally uses a systemd user scope per seat with memory, CPU and task caps, and seats can
  share capped groups. On macOS launchd manages the services, while seatd tracks seat processes and measures usage
  without enforcing caps.
- **Durable.** Declarations are stored in SQLite, and eligible interrupted seats are restored after a reboot.
  `resume` refuses if it has a concrete session ID and the provider's configured registry identifies a matching live
  process. This is a point-in-time check, not a lock; `restart` does not perform it.
- **Program knowledge is data.** What seatd knows about a particular program (how it shows it's busy, how it resumes a
  session) lives in reloadable JSON *harness profiles*. Unknown programs get a plain terminal.

seatd is written in TypeScript on Bun, with the terminal emulated natively by
[rio-vt](https://github.com/raphamorim/rio) through a small Rust library. Bun and Rust are needed to build it, not to
run it: the programs are single compiled files. It runs on Linux (x86_64, aarch64) with systemd user sessions and on
macOS 13+ on Apple silicon with launchd.

## Who it's for

- **People running many agent CLIs** (Claude Code, Codex and the like) at once who want each one durable,
  inspectable and resource-capped.
- **Orchestrators and agents** that launch, supervise and message other agents. Inside a seat, `seatd` is already
  authorized, so an agent can drive other seats exactly as tmux lets one pane drive another.
- **Anyone who uses tmux to keep programs alive** and wants a scriptable API, readable screens, and a daemon that can
  be upgraded without killing anything.

## Pages

| Page | What's in it |
|---|---|
| [Quickstart](Quickstart) | Build, install, run, attach, stop: the five-minute path. |
| [CLI Cheat Sheet](CLI-Cheat-Sheet) | The commands and keys you'll use most, on one page. |
| [Migration from tmux](Migration-from-tmux) | tmux → seatd command map, the conceptual differences, and why seats survive restarts. |
| [Agent Fleet Recipes](Agent-Fleet-Recipes) | Parallel workers, capped groups, remote seats, waiting for idle, messaging, idempotent launches, JSON loops. |
| [Desktop Pipe Seats](Desktop-Pipe-Seats) | Making Claude Desktop's Code sessions visible to seatd with `seatd-pipe`. |
| [Troubleshooting](Troubleshooting) | Symptom → cause → fix, and what every `seatd doctor` failure means. |
| [FAQ](FAQ) | Short answers to common questions. |

## Reference documentation

The wiki is the friendly tour. The reference lives in the repository:

- [Getting started](https://github.com/torad-labs/seatd/blob/main/docs/getting-started.md): requirements, building, release archives.
- [Deployment](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md): systemd and launchd services, configuration reference, state files, security, upgrades.
- [CLI reference](https://github.com/torad-labs/seatd/blob/main/docs/cli-reference.md): every command and option.
- [Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md): `--json`, the TypeScript client, wire protocol 1, messaging.
- [Harness profiles](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md): teaching seatd about a program.
- [Architecture](https://github.com/torad-labs/seatd/blob/main/docs/architecture.md): how the daemon, holder and screen engine fit together.
