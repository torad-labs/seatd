# Getting started

Choose the smallest setup for your goal. Seatd is a general program platform — **Layer 0** persistent terminal/pipe seats and sandboxes, **Layer 1** reactive multi-stage programs (`@seatd/program`), and **Layer 2** evaluation and causal training libraries (`@seatd/gym`, `@seatd/signals`). **To build or extend multi-stage systems**, see the [developer guide](development.md) and [Program SDK](program-sdk.md). **To orchestrate two commands offline**, run the [Dispatch lab](../wiki/Dispatch.md) with Bash, Bun, `tr` and `grep` (no running service needed). **To supervise a managed application or shared service**, use [the isolated service lab](../wiki/Managed-Lab.md). **To install and run persistent terminal seats**, follow this page.

Install only into a fresh destination. For a machine already running Seatd, read [deployment and upgrades](deployment.md) first. See also [program recovery](../wiki/Operations.md).

This walkthrough takes about ten minutes. You will build seatd from source, start its two processes, run a
first seat, look at its screen, attach to it and detach, type into it from another terminal, and stop it.

For running seatd as a service that starts at login and survives restarts, see [deployment.md](deployment.md).
For every command and flag, see [cli-reference.md](cli-reference.md).

## Contents

- [What you are installing](#what-you-are-installing)
- [Prerequisites](#prerequisites)
- [Build from source](#build-from-source)
- [Install the programs](#install-the-programs)
- [Start the holder and the daemon](#start-the-holder-and-the-daemon)
- [Check it with seatd doctor](#check-it-with-seatd-doctor)
- [Your first seat](#your-first-seat)
- [List seats](#list-seats)
- [Read the screen](#read-the-screen)
- [Send input](#send-input)
- [Attach, detach and copy mode](#attach-detach-and-copy-mode)
- [Stop the seat](#stop-the-seat)
- [Troubleshooting](#troubleshooting)
- [Where next](#where-next)

## What you are installing

seatd runs long-lived terminal programs, such as shells, editors and AI coding agents, each in its own
pseudo-terminal (PTY). Each of these terminals is a **seat**. Programs and people drive seats through one
Unix-domain socket with a JSON protocol, and through the `seatd` command line built on it.

Two processes support this terminal path:

- **`seatd-holder`** keeps every terminal seat's PTY and process, plus a replay of recent output. It parses nothing.
- **`seatd-daemon`** serves the socket and every command, keeps a parsed screen of each terminal seat, and stores
  state in SQLite.

With the default separate holder running, restarting or upgrading the daemon ends no terminal seat. (Pipe seats,
made with `seatd-pipe`, have no PTY or screen: their own launcher keeps the process running and can register it
again if the daemon admits it.)

## Prerequisites

You need these to **build**. The compiled programs carry their own Bun runtime, so a machine that only runs seatd
needs neither Bun nor Rust.

| What | Version | Notes |
|---|---|---|
| Bun | 1.4.5 | Pinned in `.tool-versions`. |
| Rust | 1.94.1 | Pinned in `packages/screen-engine/native/rust-toolchain.toml`. With rustup, the pinned toolchain installs itself on the first build. Edition 2024 needs at least Rust 1.85, and vendored dependencies use newer APIs, so build with the pinned 1.94.1. The first build also fetches crates from crates.io. |
| Xcode Command Line Tools | any | macOS only: cargo links with Apple's `cc`. Install with `xcode-select --install`. |

Supported platforms:

| Platform | Service manager | Notes |
|---|---|---|
| Linux x86_64 | systemd user session | Release archives need glibc 2.39 or newer. |
| Linux aarch64 | systemd user session | Release archives need glibc 2.41 or newer. |
| macOS on Apple silicon (arm64), 13 or newer | launchd | Resource caps are measured, not enforced. |
| macOS on Intel (x86_64) | launchd | A release archive is built for it, cross-built on Apple silicon and only run under Rosetta 2 before release. No Intel Mac has proven it. |

On Linux the built daemon needs glibc and `libstdc++`, which the screen library links. Seats run in transient
systemd scopes made with `systemd-run --user`, so you need a systemd user session. If `systemd-run` is not
installed, start the daemon with `SEATD_ALLOW_UNCAPPED=1` to permit uncapped seats. If `systemd-run` exists but
cannot reach your user manager, fix the user session: this setting does not bypass it. See
[deployment.md](deployment.md#cgroup-limits-and-seat-groups).

## Build from source

```sh
git clone https://github.com/torad-labs/seatd.git seatd
cd seatd
bun install --frozen-lockfile --ignore-scripts
bun run build
```

`bun install --ignore-scripts` is deliberate: the project trusts no dependency's install scripts.

`bun run build` runs `scripts/build.ts`. It:

1. builds the Rust screen library (`cargo build --release` in `packages/screen-engine/native/`) when the library
   is missing or older than its sources. `CARGO_BUILD_JOBS` limits how many jobs cargo runs;
2. compiles the programs into one self-contained multi-call `seatd` executable with `bun build --compile` and
   links the remaining entrypoints (`seatd-daemon`, `seatd-holder`, `seat`, `seatd-attach`, `seatd-send`,
   `seatd-pipe`, `seatd-web`) to `seatd` so only one Bun runtime is shipped. Compiled programs never pick up a
   `.env` or `bunfig.toml` from the folder they run in;
3. copies the platform's service files beside the programs.

Everything lands in `dist/`, which git ignores:

| File | What it is |
|---|---|
| `seatd-daemon` | the daemon |
| `seatd-holder` | the terminal holder, which keeps every terminal seat's PTY and process while the daemon restarts |
| `seatd` | the command-line client: `seatd doctor`, `seatd list`, `seatd attach` and the rest. `seatd help` lists every command |
| `seat` | launches any command in a durable seat, and attaches to it by default |
| `seatd-attach` | a minimal standalone attach program |
| `seatd-send` | types a line into a seat |
| `seatd-pipe` | runs a program as a *pipe seat*, which keeps its caller's stdin and stdout and has no PTY |
| `seatd-web` | the optional loopback browser gateway |
| `libseatd_screen.so` (Linux) or `libseatd_screen.dylib` (macOS) | the Rust screen library. The compiled daemon looks for it in its own folder |
| `seatd-window` (macOS) | shows a program's windows to `seatd-pipe --window`, which looks for it in its own folder |
| `seatd.service`, `seatd-holder.service`, `seatd-web.service`, `seatd-agy-mirror.service` (Linux) or `ai.torad.seatd.plist`, `ai.torad.seatd-holder.plist`, `ai.torad.seatd-web.plist` (macOS) | the service definitions; see [deployment.md](deployment.md) |

The compiled `seatd` binary is roughly 110 MB because it carries the Bun runtime; the other program names in `dist/` are relative symlinks to `seatd`.

Build variations:

- `bun scripts/build.ts --out /absolute/folder` writes somewhere other than `dist/`.
- Program names (after `--out` and its folder, if given) build only those programs, for example
  `bun scripts/build.ts seatd seat`. An unknown name exits 2 and lists the names it knows.
- `scripts/build-pinned.sh [--archive NAME] [PROGRAM ...]` fetches the pinned Bun and Rust into `.toolchain/`
  (git-ignored), changes nothing else on the machine, and builds into `dist/rig-build/`. With `--archive` it also
  writes `dist/rig-archive/NAME.tar.gz` and its `.sha256`. It builds on Linux x86_64, Linux aarch64 and macOS
  arm64. In a shell that Rosetta 2 translates, where `uname -m` says `x86_64`, it still builds for Apple silicon;
  `--arch darwin-x86_64` asks for an Intel build.

### Running from the source tree

While developing, you can skip compiling:

```sh
bun run build-native                    # the screen library, into packages/screen-engine/native/target/release/
bun apps/daemon/src/main.ts             # the daemon, in the foreground
```

A daemon run from source loads the library from `target/release/`.

## Install the programs

The service definitions expect the programs in `~/.local/lib/seatd`. Put the commands you type on your `PATH`
with links in `~/.local/bin`:

```sh
cd dist
install -d ~/.local/lib/seatd ~/.local/bin
install -m 0755 seatd ~/.local/lib/seatd/
for p in seatd-daemon seatd-holder seat seatd-attach seatd-send seatd-pipe seatd-web; do
  ln -sf seatd ~/.local/lib/seatd/$p
done
install -m 0644 libseatd_screen.* ~/.local/lib/seatd/
[ ! -f seatd-window ] || install -m 0755 seatd-window ~/.local/lib/seatd/
for p in seat seatd seatd-attach seatd-send seatd-pipe seatd-web; do ln -sf ~/.local/lib/seatd/$p ~/.local/bin/; done
```

Keep `libseatd_screen.*` beside `seatd-daemon`. The compiled daemon looks only there, unless
`SEATD_SCREEN_ENGINE_LIBRARY` names another path. If it cannot open the library, it stops at start with one line
naming the place it looked.

Make sure `~/.local/bin` is on your `PATH` (`command -v seatd` should print it).

### Installing from a release archive

Instead of building, you can download a release from `https://seatd.torad.ai/releases`. Each release holds the
same files, built, as one archive per platform, named by the release's version: `seatd-<version>-linux-x86_64.tar.gz`,
`seatd-<version>-linux-aarch64.tar.gz`, `seatd-<version>-darwin-arm64.tar.gz` and
`seatd-<version>-darwin-x86_64.tar.gz`. One `sha256sums.txt` covers every archive in the release. Download the
archive you want and that file into an empty folder, check it, and unpack it. For the latest release on an
Apple-silicon Mac:

```sh
latest=https://seatd.torad.ai/releases/latest/download
curl -fsSLO "$latest/sha256sums.txt" &&
  archive=$(grep -o 'seatd-[0-9].*-darwin-arm64\.tar\.gz' sha256sums.txt) &&
  curl -fsSLO "$latest/$archive" &&
  shasum -a 256 --ignore-missing -c sha256sums.txt &&
  tar -xzf "$archive" &&
  cd "${archive%.tar.gz}"
```

The project's [GitHub releases](https://github.com/torad-labs/seatd/releases) hold the same files, as a backup.

The release also holds `seatd-pipe-<version>-<platform>.tar.gz`, which carries `seatd-pipe` alone for a program
that embeds it; the archives above hold every program. The pattern `seatd-[0-9]` takes the full archive and leaves
that one alone.
`--ignore-missing` checks the one archive you downloaded and skips the rest of the release. On Linux, pick
`linux-x86_64` or `linux-aarch64` in the pattern and check with `sha256sum --ignore-missing -c` instead.

Then run the same `install` lines from that folder. The macOS programs are signed ad hoc, not with a Developer ID.
If a browser downloaded the archive, Gatekeeper refuses them until you clear the quarantine mark with
`xattr -dr com.apple.quarantine <folder>`. Downloads made with `curl` carry no such mark.

## Start the holder and the daemon

For a first try, run the daemon in the foreground in its own terminal:

```sh
~/.local/lib/seatd/seatd-daemon
```

When a daemon starts outside a service manager and finds no holder, it starts `seatd-holder` itself, detached in
its own session. You don't need to start the holder by hand. The daemon logs one JSON object per line to stderr.
It needs `HOME` set. The folder you start it in is where a seat starts when nothing names a folder.

Leave this terminal open and use another one for the rest of the walkthrough. Press Ctrl-C to stop the daemon.
With the separate holder running, the PTYs it owns keep running, so your terminal seats survive.

To have seatd start at login and restart on failure, install the services instead:

- Linux: `systemctl --user enable --now seatd-holder seatd` after copying the units. See
  [deployment.md, Linux](deployment.md#linux-systemd-user-services).
- macOS: `launchctl bootstrap` the two agents. See [deployment.md, macOS](deployment.md#macos-launchd-agents).

The daemon keeps its state in a **root** folder, by default `~/.local/state/seatd` (or `$XDG_STATE_HOME/seatd`).
The socket, tokens and database are there. [deployment.md](deployment.md#runtime-filesystem-layout) lists the
whole layout.

## Check it with seatd doctor

```sh
seatd doctor
```

`doctor` runs eight checks in order: the socket exists, a token is readable, the daemon answers the protocol 1
handshake, it advertises every capability this CLI needs, the harness profiles load, the terminal holder answers, this
shell reaches the user's systemd where seats need it, and the daemon is this seatd's build. An installed `seatd` with
`seatd-pipe` beside it adds its `pipe-builds` line after these, and counts it in the last line. A healthy install
prints something like this:

```
✓ socket        /home/you/.local/state/seatd/seatd.sock
✓ token         /home/you/.local/state/seatd/host.token
✓ hello         protocol 1
✓ capabilities  <n> advertised, every required one present
✓ profiles      the daemon would load 0 configured profile(s) from /home/you/.local/state/seatd/harness-profiles.json
✓ holder        /home/you/.local/state/seatd/holder.sock
✓ systemd       user manager at <bus>
✓ build         the daemon and this seatd are one build, <version> (<commit>, Bun <bun>, build <id>)
✓ all 8 checks passed
```

`<n>` is the number of capabilities your daemon build advertises. With no daemon running, each failing check says what to do,
and the checks that depend on it are skipped (`○`). Exit status is 4:

```
✗ socket        no socket at /home/you/.local/state/seatd/seatd.sock; is the daemon running?
    → start the daemon, holder first: systemctl --user enable --now seatd-holder seatd; or pass --root the folder it runs in
✗ token         no host token at /home/you/.local/state/seatd/host.token
    → start the daemon, which writes host.token; run as the user it runs as, or set SEATD_SEAT_TOKEN to a seat's token
○ hello         needs the socket
○ capabilities  needs the hello
✓ profiles      built-in profiles (no harness-profiles.json) (read here: no daemon answered to judge them)
✗ holder        no holder at /home/you/.local/state/seatd/holder.sock; seatd-holder starts first, then seatd-daemon
    → start the terminal holder before the daemon: systemctl --user enable --now seatd-holder
✓ systemd       user manager at <bus>
○ build         needs the hello
✗ 3 of 8 checks failed
```

Where the service is not installed, the step under `socket` and `holder` says so and points at
[deployment.md](deployment.md) instead of naming a unit or launch agent that is not there. Every other command that
finds no daemon ends with a next step too: on a Mac it looks for the launch agents first, and names them only once
both are there; on Linux it names the units, and `doctor` is what asks systemd whether they are installed.

Most non-interactive commands accept `--json` before the command (`seatd --json doctor`) and print one success or
error envelope. `seatd --json subscribe` prints an acknowledgement and then one JSON line per event. Interactive
attach does not accept `--json`. Set `SEATD_ASCII=1` for ASCII marks, or
`NO_COLOR=1` to turn off color.

## Your first seat

`seat` launches any command in a seat. The command and its arguments are passed as an argument vector (argv),
exactly as given. seatd never runs them through a shell. A program on your `PATH`, an absolute path, or a path
relative to the working folder all work, and no configuration is needed for any of them.

Start a shell in a seat named `demo`, without attaching to it:

```sh
seat --name demo --detach bash
```

```
✓ started demo
  pid   48213
  wake  not sent
```

The seat starts in your current folder unless you pass `--work-dir DIR`. Without `--name`, `seat` names the seat
after the repository, the branch and the program, for example `myproject-main-bash`, and adds `-2`, `-3` for
more seats of the same program.

`seat` is shorthand for a **declared** seat. It records a declaration (program, folder, arguments) and starts it.
The declaration is what lets seatd start the seat again after a reboot. The long form is
`seatd start demo --provider bash --work-dir "$PWD"`.

Run `seat` without `--detach` in a terminal and it attaches to the new seat at once.

## List seats

```sh
seatd list
```

The default view groups seats by repository and work (branch or label) under a totals line. Each seat line shows
its activity (`●` working, `○` idle, `◐` waiting, `✗` dead, `?` unknown), its process state, its pid, and a strip of the last 30 minutes of
activity. `seatd list --by none` prints one flat table instead, which is easier to cut with scripts:

```
SEAT  REPO           WORK  ACTIVITY  STATE    PID    EPISODE  RECENT
demo  ~/projects/x   main  ○ idle    running  48213  -        ····························○○
```

`--by` takes one or two of `repo`, `work` and `group`, joined by a comma, or `none`. `seatd --json list` prints the
daemon's full list.

## Read the screen

The daemon parses each seat's output into a screen, the way a terminal emulator would. You can read it without
attaching:

```sh
seatd readScreen demo          # the visible screen, as plain text
seatd capture demo --lines 200 # scrollback plus screen (default 1000 rows, at most 128 KiB)
seatd status demo              # what the seat is doing: working, idle, waiting, dead or unknown, with sources
```

`seatd --json readScreen demo` puts `{frame, hash}` in its `result`. With `--since HASH`, an unchanged screen
returns `{unchanged: true, hash}`, which makes polling cheap. To avoid polling, use `seatd wait` to wait for an
activity state, or `seatd subscribe` for change notifications; see [agent-integration.md](agent-integration.md).

## Send input

Type into a seat from any terminal without attaching:

```sh
seatd type demo --enter 'echo hello from seatd'
seatd readScreen demo
```

```
you@host:~/projects/x$ echo hello from seatd
hello from seatd
you@host:~/projects/x$
```

Other ways to send input:

```sh
seatd sendKey demo Enter                    # one key, then Enter unless the key is Enter
seatd sendKeys demo Up Up Enter             # several keys, in order, nothing added
seatd interrupt demo                        # one Ctrl-C
seatd type demo --paste --enter < note.txt  # bracketed paste from stdin, then Enter
seatd-send demo 'ls -la'                    # type one line and press Enter
```

Key names include `Enter`, `Escape`, `Tab`, `BSpace`, `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PageUp`,
`PageDown`, `Delete`, `C-x` (Ctrl-x) and `M-x` (Alt-x). For agent CLIs, `seatd sendMessage` queues a message for
delivery; add `--wait` to wait for a delivery verdict. See [agent-integration.md](agent-integration.md).

## Attach, detach and copy mode

```sh
seatd attach demo
```

You now see the seat's terminal, with its scrollback, and your keys go to its program. Several people or programs
can attach to one seat at once. The most recent interactive attach sets the seat's size.

Attach keys use a **prefix**, Ctrl-A by default, as in GNU screen:

| Keys | What they do |
|---|---|
| Ctrl-A `d` | Detach. The seat keeps running. Works in copy mode too. |
| Ctrl-A `[` | Enter copy mode: your view freezes and mouse reporting is switched off, so you can select text with the mouse and copy it with your terminal's own shortcut (often Ctrl-Shift-C). Keys don't reach the seat in copy mode. |
| Ctrl-A `]` | Leave copy mode and return to the live screen. |
| Ctrl-A Ctrl-A | Send one literal Ctrl-A to the program. |

A lone prefix forwards itself after one second. Ctrl-C is not a detach key: it goes to the program, as in any
terminal. Set `SEATD_ATTACH_PREFIX` to choose another prefix (`^B`, `C-b` or a raw control character).

Copy mode applies only to your own view. Other viewers and the program are not affected. It is available in
interactive attachments whose prefix is not Escape, and not with `--read-only`. The doubled prefix sends a literal
prefix only outside copy mode.

Useful attach options:

- `seatd attach demo --read-only` watches without sending input, in your own viewport. It never resizes the seat.
- `seatd attach demo --safe` sanitizes the output stream.

## Stop the seat

```sh
seatd stop demo
```

```
✓ stopped demo
```

`stop` ends the process but keeps the declaration, so `seatd start demo` starts it again in the same folder with the
same arguments. To forget the seat entirely:

```sh
seatd undeclare demo
```

```
✓ undeclared demo
```

## Troubleshooting

Start with `seatd doctor`. Each failing check prints the next step under it. Common cases:

| Symptom | Cause and fix |
|---|---|
| `socket` fails: `no socket at ...; is the daemon running?` | The daemon isn't running, or it uses another root. Start it, or check that the daemon and the CLI see the same `SEATD_ROOT` / `XDG_STATE_HOME`. A systemd user service may not have your login shell's `XDG_STATE_HOME`: set it in `~/.config/environment.d/`, or set `SEATD_ROOT` for both. |
| `token` fails | You are running as a different user from the daemon, or the root is wrong. Tokens are owner-only files. |
| `socket` or `holder` says the seatd service is not installed | The holder's or the daemon's unit (Linux) or launch agent (macOS) is not there. Install them as [deployment.md](deployment.md) says, holder first. |
| `hello` fails: `a daemon that is not seatd ... answers on this root's socket` | Another program holds the socket in the root the CLI chose, for example an older daemon in `~/.torad`. Give seatd a root of its own (`SEATD_ROOT`, set alike for the services and your shell), or retire that program ([on a Mac](deployment.md#replacing-an-older-daemon)), then install or start the seatd service. |
| `capabilities` fails: `missing ...` | The daemon is older than the CLI. Install the new daemon and restart it. |
| `profiles` fails | `harness-profiles.json` in the root has a JSON or field error. Fix it, then reload; see [harness-profiles.md](harness-profiles.md). |
| The daemon exits at start naming `libseatd_screen` | The library is not beside `seatd-daemon`. Copy it there, or set `SEATD_SCREEN_ENGINE_LIBRARY`. |
| A seat refuses to start because no scope can be made | `systemd-run --user` cannot reach your user manager. Run from a login session, or see [deployment.md](deployment.md#cgroup-limits-and-seat-groups). |
| A seat can't find a program | The seat uses the `PATH` of the command that started it. Under a service manager, set `SEATD_SEAT_PATH`. |

The daemon's log is on its stderr when run by hand, in `journalctl --user -u seatd` under systemd, and on
macOS in `daemon.log` under the job's explicit `SEATD_ROOT`, or `~/.local/state/seatd` if unset (this can differ
from the socket root).

More cases are in [Troubleshooting](../wiki/Troubleshooting.md) and the [FAQ](../wiki/FAQ.md).

## Where next

- [deployment.md](deployment.md): services, restart and reboot behavior, resource limits, configuration and security.
- [cli-reference.md](cli-reference.md): every command and flag.
- [agent-integration.md](agent-integration.md): driving seats from programs and AI agents.
- [harness-profiles.md](harness-profiles.md): teaching seatd about a program's UI, sessions and transcripts.
- [architecture.md](architecture.md): how the pieces fit.
- [Migration from tmux](../wiki/Migration-from-tmux.md) and the [CLI cheat sheet](../wiki/CLI-Cheat-Sheet.md).
