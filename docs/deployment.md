# Deployment

## Choose what to deploy

| Workload | Long-lived components | State to preserve |
| --- | --- | --- |
| Offline adapter | None between calls | Private program root and destination receipts |
| Interactive terminal | Daemon and independent terminal holder | Daemon root and the running holder for live PTYs |
| Pipe application | Launcher with its child; daemon for seat registration | Stream journal where enabled and the process owner |
| Served program | Daemon; matching scoped launcher for managed work | Program store, endpoint journals and application records |

A surviving process, an accepted operation and a completed business outcome are different recovery questions. For a new program deployment, start with the [private lab](../wiki/Managed-Lab.md), [run recovery](../wiki/Operations.md) and [Developing on and extending Seatd](development.md).

This guide covers running seatd as a long-lived service: the systemd user units on Linux, the launchd agents on
macOS, what survives a restart, a crash or a reboot, resource limits, where state lives, every setting, and the
security model.

If you haven't built and installed the programs yet, start with [getting-started.md](getting-started.md).

## Contents

- [Supported platforms](#supported-platforms)
- [The two processes](#the-two-processes)
- [Linux: systemd user services](#linux-systemd-user-services)
- [macOS: launchd agents](#macos-launchd-agents)
- [Restart, crash and reboot behavior](#restart-crash-and-reboot-behavior)
- [Upgrading or restarting the daemon without losing seats](#upgrading-or-restarting-the-daemon-without-losing-seats)
- [Installing seatd on its own](#installing-seatd-on-its-own)
- [cgroup limits and seat groups](#cgroup-limits-and-seat-groups)
- [Program runtime](#program-runtime)
- [Remote access](#remote-access)
- [Runtime filesystem layout](#runtime-filesystem-layout)
- [Environment variable reference](#environment-variable-reference)
- [Security and permissions model](#security-and-permissions-model)
- [Uninstalling](#uninstalling)

## Supported platforms

| Platform | Release archive | Runtime floor | Service manager | Resource caps |
|---|---|---|---|---|
| Linux x86_64 | `seatd-<version>-linux-x86_64.tar.gz` | glibc 2.39, `libstdc++` | systemd user session | enforced (systemd scopes and slices) |
| Linux aarch64 | `seatd-<version>-linux-aarch64.tar.gz` | glibc 2.41, `libstdc++` | systemd user session | enforced |
| macOS on Apple silicon (arm64) | `seatd-<version>-darwin-arm64.tar.gz` | macOS 13 | launchd (per-user agents) | measured, not enforced |
| macOS on Intel (x86_64) | `seatd-<version>-darwin-x86_64.tar.gz` | unmeasured | launchd (per-user agents) | measured, not enforced |

`<version>` is the release's version, the one `seatd-pipe --version` prints.

The runtime floors are for the release archives. A source build's runtime floor depends on its toolchain and the
library symbols the resulting binaries reference.
The Intel Mac archive is cross-built on an Apple-silicon Mac and its programs are only run under Rosetta 2 before
release; no Intel Mac proves it natively, and nothing measures its macOS floor, so treat that platform as built but
unproven. On a Mac with Apple silicon take the arm64 archive: Rosetta 2 runs the Intel one, more slowly, and
`seatd doctor` then says so and `seatd upgrade` replaces it. Windows and musl Linux are not built. Bun and Rust are only needed to build; the compiled programs carry their own runtime.

On Linux, seatd also uses:

- `systemd-run --user` to start each seat in its own transient scope. If `systemd-run` is not installed, seats
  start only when `SEATD_ALLOW_UNCAPPED=1` is set, and run without caps. If it exists but can't reach your user
  manager, seats are refused: fix the user session, since this setting doesn't bypass it.
- `choom`, optionally, to set each seat's OOM score. Without it, seats are still capped, with no OOM score change.
- `flock` from util-linux, for `seatd-pipe`. It leaves a mark in the scope just before the program runs, so a program
  that exits at once is told from a scope that could not be made. The mark goes in `$XDG_RUNTIME_DIR`, `$TMPDIR` or
  `/tmp`, the first that takes it. Without `flock`, or with none of those folders, `seatd-pipe` takes such an exit as
  the program's own, and never runs the program without a seat for it.
- `taskset` from util-linux, for `seatd-pipe`, only where you name [a group's CPUs](#cgroup-limits-and-seat-groups).

## The two processes

| Process | Job |
|---|---|
| `seatd-holder` | When enabled (the default), owns every terminal seat's PTY and process, and keeps a replay of recent output for each. It parses nothing and knows no commands. |
| `seatd-daemon` | Serves the client socket and every command, parses each terminal seat's screen, stores declarations, messages and history in SQLite, and talks to the holder over `holder.sock`. |

Terminal seats have a PTY and a parsed screen. With the default separate holder running, **its PTYs survive a
daemon restart or crash** (with one exception, for seats an older daemon started: see
[Upgrading or restarting the daemon without losing seats](#upgrading-or-restarting-the-daemon-without-losing-seats)):
the next daemon takes them back. With the holder disabled, a daemon stop ends the PTYs
it owns directly. **Restarting the holder ends the PTYs it owns.** For that reason, the holder is installed and
enabled as a service of its own.

Pipe seats, made with `seatd-pipe`, have no PTY or screen and are not in the holder: their launcher keeps the
program running while the daemon is away and can register it again if the daemon admits it. A holder restart
doesn't end them.

On Linux, seats normally run in a capped systemd scope (uncapped only when `SEATD_ALLOW_UNCAPPED=1` and `systemd-run` is missing). On macOS, launchd manages the services, while seatd tracks seat
processes and measures their usage without enforcing caps.

- A daemon started by hand, outside a service manager, starts a holder itself when it finds none, detached in its
  own session.
- A daemon started by hand from inside one of its own seats isn't part of that seat on macOS, nor on Linux without a
  systemd user manager: stopping the seat ends the seat's own processes, and the daemon and its holder keep running.
  In a systemd scope it is part of the seat, as everything started there is, and ends with it, so start it from
  outside seatd. A daemon started from a seat of another root is part of that seat everywhere.
- A daemon refuses to stop, kill, respawn or restart a seat whose program is the daemon itself (`exec seatd-daemon`):
  stop the daemon instead.
- A daemon run by systemd or launchd never starts a holder. It waits up to 10 seconds for `holder.sock`, then exits
  1 saying the holder service is not running, and its service manager restarts it.
- One daemon and one holder run per root. A second one for the same root refuses to start.
- `SEATD_TERMINAL_HOLDER=off` keeps the PTYs inside the daemon instead. Then a daemon stop ends every terminal
  seat.

## Linux: systemd user services

The units are in [`packaging/systemd/`](../packaging/systemd/), and `bun run build` copies them into `dist/`. Each
expects the programs in `~/.local/lib/seatd` (see
[getting-started.md](getting-started.md#install-the-programs)).

| Unit | Required | What it runs |
|---|---|---|
| [`seatd-holder.service`](../packaging/systemd/seatd-holder.service) | yes | `%h/.local/lib/seatd/seatd-holder`. `Type=notify`, `Restart=on-failure` after 2 s, `KillMode=mixed`, `OOMScoreAdjust=-500`, `CPUWeight=1000`. |
| [`seatd.service`](../packaging/systemd/seatd.service) | yes | `%h/.local/lib/seatd/seatd-daemon` in `WorkingDirectory=%h`. `Type=notify` with `WatchdogSec=60s`, `Restart=on-failure` after 2 s except after exit 73 (`RestartPreventExitStatus=73`, a root another program holds), `OOMScoreAdjust=-400`, `CPUWeight=1000`. `Wants=` and `After=seatd-holder.service`. `ExecReload` sends SIGHUP. |
| [`seatd-web.service`](../packaging/systemd/seatd-web.service) | optional | The browser gateway, `seatd-web serve` on `127.0.0.1:8789`. See [Remote access](#remote-access). |
| [`seatd-agy-mirror.service`](../packaging/systemd/seatd-agy-mirror.service) | optional | `seatd-pipe --sync-agy --watch`, which copies standalone `agy` CLI transcripts into `~/.claude/projects/` so tools that read Claude Code transcripts see them. It copies nothing from a folder that holds a `.seatd-no-mirror` file: a program that runs `agy` for itself writes one in the folder it runs it in. |

All are `WantedBy=default.target`, so an enabled unit starts with your user manager.

### Install

From `dist/` or an unpacked release folder:

```sh
install -d ~/.config/systemd/user
install -m 0644 seatd.service seatd-holder.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now seatd-holder seatd
seatd doctor
```

Enable `seatd-holder` on its own, as above, and not only as a dependency. `seatd.service` uses `Wants=` rather than
`Requires=` on the holder, so starting seatd starts the holder first, restarting seatd leaves the holder running,
and restarting the holder never restarts seatd, which reconnects instead.

Both units use `Type=notify`. The daemon reports ready once it is listening and has written its token files, then
sends a watchdog heartbeat every third of `WatchdogSec`. A daemon whose main thread stalls for 60 seconds is killed
and restarted, and its seats stay in the holder. Keep `WatchdogSec` at 15 seconds or more.

### Settings

Settings are environment variables, given in a drop-in:

```sh
systemctl --user edit seatd
```

```ini
[Service]
Environment=SEATD_MAX_SEATS=32
Environment=SEATD_SEAT_PATH=/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin
```

Then `systemctl --user restart seatd`. That ends no seat. The holder has one setting of its own,
`SEATD_HOLDER_REPLAY_BYTES`, set with `systemctl --user edit seatd-holder`, which takes effect at the holder's next
restart (and that ends every terminal seat).

If you set `SEATD_ROOT` (or `XDG_STATE_HOME`) for one unit, set the same value for both, or the daemon and the holder
look in different folders. The same command, `systemctl --user edit seatd`, changes `ExecStart` if you installed
the programs elsewhere.

`systemctl --user reload seatd` sends SIGHUP, which rereads `harness-profiles.json` and ends no seat. Every other
setting is read once at start and needs a restart. See [harness-profiles.md](harness-profiles.md).

### Logs

The daemon logs one JSON object per line to stderr, which the journal keeps:

```sh
journalctl --user -u seatd -f
journalctl --user -u seatd-holder
```

### After logout

A user service stops when your last session ends, unless lingering is on:

```sh
loginctl enable-linger "$USER"
```

Lingering starts the enabled services at boot and keeps the user manager running after logout. Seats come back
under the [recovery rules](#restart-crash-and-reboot-behavior).

### Reaching the user's systemd

Each seat's scope is made with `systemd-run --user --scope`, which finds your user manager through
`XDG_RUNTIME_DIR` (its `systemd/private` socket) or `DBUS_SESSION_BUS_ADDRESS`. Either one is enough to identify
the user manager, and the user unit gets both from it. A daemon started another way, for example from a script with
a clean environment, needs one of them.
With neither, the daemon uses `/run/user/<uid>` when that folder belongs to its user. With none of these, it says
so once at start and refuses every seat that needs a scope, naming both variables.

## macOS: launchd agents

The agents are in [`packaging/launchd/`](../packaging/launchd/), and a macOS build copies them into `dist/`. Each is
a per-user agent in the `gui/<uid>` domain and expects the programs in `~/.local/lib/seatd`.

| File | Label | Required | What it runs |
|---|---|---|---|
| [`ai.torad.seatd-holder.plist`](../packaging/launchd/ai.torad.seatd-holder.plist) | `ai.torad.seatd-holder` | yes | `seatd-holder`, logging to `holder.log` (see [Logs](#logs-1)) |
| [`ai.torad.seatd.plist`](../packaging/launchd/ai.torad.seatd.plist) | `ai.torad.seatd` | yes | `seatd-daemon` in your home folder, logging to `daemon.log` |
| [`ai.torad.seatd-web.plist`](../packaging/launchd/ai.torad.seatd-web.plist) | `ai.torad.seatd-web` | optional | `seatd-web serve` on `127.0.0.1:8789`, logging to `web.log` |

Each agent starts at login and when bootstrapped (`RunAtLoad`). After an unsuccessful exit (a crash or a signal)
launchd relaunches it, subject to a two-second launch throttle; a stop that was asked for exits 0 and isn't
restarted (`KeepAlive` with `SuccessfulExit=false`, `ThrottleInterval=2`). Each runs
its program through one line of `/bin/sh`, which moves the previous log to `<name>.log.1`. If the program is
missing, it writes a line naming the folder to install into and exits 78. A daemon whose root's socket belongs to
another program refuses to start and, under its agent, exits 0, so launchd leaves it stopped rather than starting it
every two seconds ([Replacing an older daemon](#replacing-an-older-daemon)).

The daemon's 60-second watchdog is a kernel alarm it arms itself from the agent's `WATCHDOG_USEC`, so a hung daemon
ends and launchd starts it again.

### Install

From `dist/` or an unpacked release folder:

```sh
install -d ~/Library/LaunchAgents
install -m 0644 ai.torad.seatd-holder.plist ai.torad.seatd.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd-holder.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd.plist
sleep 1; seatd doctor
```

`launchctl bootstrap` returns at once, so give the daemon a second to listen before `doctor`. launchd keeps no
order between jobs, and none is needed: the daemon waits up to 10 seconds for the holder's socket. Bootstrap the
holder's job too, so its terminals survive a daemon restart or crash.

### Settings

Add each variable to the installed plist's `EnvironmentVariables` dictionary, for example
`<key>SEATD_MAX_SEATS</key><string>32</string>`. Editing by hand keeps the plist's comments; `plutil -insert` works
but drops them. launchd reads a plist only when the job is bootstrapped, so unload the job, wait until launchd no
longer lists it, and load it again:

```sh
launchctl bootout gui/$(id -u)/ai.torad.seatd
while launchctl print gui/$(id -u)/ai.torad.seatd > /dev/null 2>&1; do sleep 0.2; done
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd.plist
```

A bootstrap while the old daemon is still stopping fails with `Bootstrap failed: 5: Input/output error`, which is
why the loop waits. Doing this for the daemon ends no seat. Doing the same for `ai.torad.seatd-holder` ends every terminal
seat. A `SEATD_ROOT` set for one job must be set for both.

To reread `harness-profiles.json` without a restart:

```sh
launchctl kill SIGHUP gui/$(id -u)/ai.torad.seatd
```

### PATH under launchd

launchd gives a job `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. For daemon-launched PTY seats, `PATH` comes from
`SEATD_SEAT_PATH`, then the caller, then the daemon. So a seat started from your shell finds what your shell finds,
and a restored declaration can keep the `PATH` it was saved with. Without `SEATD_SEAT_PATH`, a seat started with
no caller `PATH` gets the daemon's `PATH`, which under launchd is launchd's. Set `SEATD_SEAT_PATH` in the daemon's plist to give every daemon-launched PTY seat one `PATH`, which is
also used to look up bare program names (under the default exec policy). Pipe seats keep their wrapper's `PATH`:

```xml
<key>SEATD_SEAT_PATH</key>
<string>/Users/you/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
```

### Privacy prompts

macOS asks the person at the screen before a program reads `~/Documents`, `~/Desktop`, `~/Downloads` or a removable
disk, and a seat's program is asked about as `seatd-holder`, the job that started it. Until someone answers, the
read waits, and no command can answer it. On a Mac that runs seats unattended, keep seat folders, the `PATH` they
search, and what their shells' startup files touch out of those folders. Or give
`~/.local/lib/seatd/seatd` (which `seatd-holder` links to) Full Disk Access in System Settings, Privacy & Security. Because the programs are
signed ad hoc, that grant holds for one build: grant it again after an upgrade that changes the binary.

### Logs

launchd keeps no journal. The packaged agents write logs to `SEATD_ROOT` when it is set in the plist, otherwise to
`~/.local/state/seatd`. That can differ from the root the program resolves (for example under `XDG_STATE_HOME`), so
set the same explicit `SEATD_ROOT` on every job to keep logs and state together:

```sh
tail -f ~/.local/state/seatd/daemon.log
```

`holder.log` and `web.log` sit beside it. Each start moves the previous file to `.1`, so a
crash's lines are still there after launchd restarts the job.

### Replacing an older daemon

An older daemon may already answer on the socket of the root seatd would use, often `~/.torad`, which seatd picks
when a `host.token` is there. seatd's daemon takes no socket it did not make: it logs `socket lease refused` with
the reason `livePeer` in `daemon.log` and exits 0, so its agent stays stopped, and it changes nothing in that root
itself: not the folder's mode, and it makes no lock, token or database there. (The agent's line of `sh` writes
`daemon.log` into `$SEATD_ROOT`, by default `~/.local/state/seatd`, before the daemon starts.) `seatd doctor` says
the same in its `hello` line. seatd's **holder** is another matter: started on that root, it makes the folder
owner-only and writes `holder.token` and `holder.sock` there, whatever the daemon does. So start neither seatd agent
on a root another daemon uses. Give seatd a root of its own instead. The older daemon's root is never touched, so
going back is only unloading seatd's agents:

1. Put seatd's programs in place as [Install the programs](getting-started.md#install-the-programs) says, if they
   are not there yet, and each launch agent that is not, from `dist/` or an unpacked release folder. A plist already
   there is kept, with any change you made to it:

   ```sh
   install -d ~/Library/LaunchAgents
   for plist in ai.torad.seatd-holder.plist ai.torad.seatd.plist; do
     [ -e ~/Library/LaunchAgents/$plist ] || install -m 0644 $plist ~/Library/LaunchAgents/
   done
   ```

2. Choose a folder no other daemon uses, such as `~/.local/state/seatd`, and set it as `SEATD_ROOT` in both plists'
   `EnvironmentVariables` (see [Settings](#settings-1)) and in your shell's profile, so the CLI finds the same root.
   Without it seatd would choose the older root again, since a `host.token` is there. launchd does not expand `~` or
   `$HOME`, so the plists name the full path, such as `<key>SEATD_ROOT</key><string>/Users/you/.local/state/seatd</string>`
   (`echo ~/.local/state/seatd` prints yours); the profile may use `export SEATD_ROOT=~/.local/state/seatd`.
3. If you are retiring the older daemon, stop it now and keep it from starting at the next login. Seats it runs are
   its own: this ends them, and seatd cannot take them over; declare the ones you want again under seatd. To leave
   it running beside seatd, skip this step.

   ```sh
   root=~/.torad   # the older daemon's root
   label=$(launchctl list | awk -v pid="$(lsof -t -- "$root/seatd.sock" | head -n 1)" '$1 == pid { print $3 }')
   if [ -n "$label" ]; then
     echo "retiring $label"
     launchctl bootout gui/$(id -u)/$label
     launchctl disable gui/$(id -u)/$label
     while launchctl print gui/$(id -u)/$label > /dev/null 2>&1; do sleep 0.2; done
   else
     echo "no job answers on $root/seatd.sock: nothing to stop"
   fi
   ```

   Write down the label it printed: going back needs it. `bootout` returns before the job has ended, which is why the loop waits.
4. Load seatd's agents, holder first, so each reads its plist again. On a first install neither runs yet; a holder
   that already runs ends its terminal seats here.

   ```sh
   for job in ai.torad.seatd-holder ai.torad.seatd; do
     launchctl enable gui/$(id -u)/$job
     launchctl bootout gui/$(id -u)/$job 2> /dev/null
     while launchctl print gui/$(id -u)/$job > /dev/null 2>&1; do sleep 0.2; done
     launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$job.plist
   done
   ```

5. Open a new shell, so `SEATD_ROOT` is set, give the daemon a second to listen, then run `seatd doctor`. It names
   the new root.

To go back, unload seatd's agents and keep them from starting at login (this ends seatd's terminal seats), take
`SEATD_ROOT` out of your shell's profile, and, if you retired the older daemon, start its job again. Its root is as
it left it:

```sh
for job in ai.torad.seatd ai.torad.seatd-holder; do
  launchctl bootout gui/$(id -u)/$job
  launchctl disable gui/$(id -u)/$job
done
label=   # the older job's label, as step 3 printed it; leave it empty if you did not retire it
if [ -n "$label" ]; then
  launchctl enable gui/$(id -u)/$label
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$label.plist
fi
```

seatd's own root stays where you put it, for when you come back.

On Linux the daemon's refusal exits 73, which `seatd.service` does not restart (`RestartPreventExitStatus=73`);
`systemctl --user status seatd` shows it failed with that code until you act, and `systemctl --user start seatd`
tries again. `seatd-holder.service` is started before it and changes the root as on a Mac, so set the same
`SEATD_ROOT` in both units' drop-ins and your shell before either unit starts.

### Login, sleep and containment

- **No lingering.** The agents run in your login session, where keychain items such as an agent CLI's sign-in can be
  read. Seats run while you are logged in at the Mac and stop at logout. To bring seats back after a power cut on an
  unattended Mac, the user must be logged in automatically (System Settings, Users & Groups), which macOS refuses
  while FileVault is on. seatd changes neither setting.
- **Sleep.** A sleeping Mac stops every seat's clock. `sudo pmset -a sleep 0`, or System Settings, Energy, keeps it
  awake.
- **Caps are measured, not held.** macOS has no per-user process grouping like cgroups, so memory, CPU and task
  use are measured but not limited. A spawn's `limits` and `seatd groupSet` are refused, and `seatUsage` labels CPU
  `CPU (LIVE)`. A seat or a managed session may still name a group, which `groupStatus` then reads. Leave
  `SEATD_ALLOW_UNCAPPED` unset.

## Restart, crash and reboot behavior

| Event | What happens to seats |
|---|---|
| Daemon restart (`systemctl --user restart seatd`) | With the separate holder running, the PTYs it owns keep running: the daemon hands them to the holder, exits within 15 seconds, and the new daemon takes them back. Pipe seats' launchers can re-register them if admitted. |
| Daemon crash or watchdog kill | With the separate holder running, the PTYs it owns keep running. systemd restarts the daemon after its configured delay (2 seconds in the shipped unit); launchd relaunches it subject to its two-second launch throttle. The new daemon takes the seats over. |
| Daemon refused at start (another program answers on its root's socket) | The daemon changes nothing in that root: not its mode, and no lock, token or database. seatd's holder, started on the same root, does change it, so give seatd a root of its own before starting either service. The daemon exits 73 on Linux, which the shipped unit does not restart, and 0 under its launchd agent, so neither manager starts it again every two seconds. See [Replacing an older daemon](#replacing-an-older-daemon). |
| Holder restart (graceful stop: `systemctl --user restart seatd-holder`, or `launchctl bootout` / `kickstart -k` of the holder job) | The PTYs the holder owns end: the holder announces its stop, closes each PTY (SIGHUP to each seat), sends SIGKILL to anything left after 10 seconds, and exits. Pipe seats are not affected. Terminal seats are restored as described below once the new holder answers. |
| Holder crash (no announced stop) | The PTYs the holder owns end. Nothing resumes automatically. `seatd recover` attempts a fresh start of every declared seat that isn't live. |
| Holder stalled (its process stopped or wedged, its connection still open) | The seats keep running. A kill still answers: the daemon ends the seat's process itself, and the seat ends once that process is proven dead. If that is not proven after several tries, the seat is `stuck`: it keeps its name and slot, and seatd tries again every 30 seconds. A new terminal seat fails to start after 10 seconds. |
| Reboot or shutdown | On Linux, the daemon detects that the whole user manager is stopping, ends its seats itself, and records the stop. On either platform, the daemon records the kernel boot identity, and a changed boot identity restores eligible interrupted declarations when the next daemon serves. |
| Logout without reboot | On Linux, shutdown recovery applies if the user manager stops; lingering keeps it running, and then nothing stops. On macOS, the daemon can't tell a logout from a daemon restart, so seats are not restored automatically. After logging back in, use `seatd resume NAME` to continue a supported conversation, `seatd start NAME` for a selected fresh launch, or `seatd recover` for bulk fresh launches. |

**What comes back.** Only *declared* seats come back, and managed sessions whose launch
[asked for it](managed-pipes.md#sessions-that-come-back), which have rules of their own. `seat` and `seatd start`
declare the seats they start.

- Eligible plain programs and shells restart fresh from their declarations: same program, arguments and folder.
- A seat with a conversation (a program whose [harness profile](harness-profiles.md) resumes a session, or sets a
  wake text) is controlled by `SEATD_RESUME_AFTER_DRAIN`:
  - `off`, the default: it stays stopped, with its declaration kept, until you bring it back by hand (below). The log
    names each one. A resume continues a conversation with nobody asked, and seatd can't see what that costs, so it
    is opt-in.
  - `on`: a resumable seat resumes in its own session, which needs a stored or declared session ID; one with none
    stays stopped and the log says why. A seat whose profile only sets a wake text starts from its declaration.
- Seats you stopped by hand, failed launches and commands that finished on their own stay stopped.
- Eligible interrupted declarations are restored after a changed boot, even after a forced reboot.
- To bring seats back by hand after an interruption, use `seatd resume NAME` to continue a supported conversation
  (with a known session ID or a profile's configured ID-less continuation; the session-ID requirement applies only
  to automatic recovery), `seatd start NAME` for a selected fresh launch (including a
  wake-only seat), or `seatd recover` for bulk fresh launches of every declared seat that isn't live.
- A busy host or a failed launch retries with waits from 1 second up to 30 seconds. The intent to restore stays in
  the database until the seat runs, or is stopped or undeclared, so a daemon crash in between loses nothing.

## Upgrading or restarting the daemon without losing seats

**Upgrading from 0.4.0 or 0.4.1 to [0.5.0](releases/0.5.0.md).** Check each
root separately. The 0.4.1 daemon already serves programs on `seatd.sock` by
default. If it does and no separate coordinator is running, skip the writer
handoff in step 2, not the backup. For a mixed installation, check the actual
services and launch arguments, not just the CLI version. The 0.4.0 updater
does not check `workflows.sock`; 0.4.1 checks it but does not remove launch overrides.

1. Stop new submissions. Finish any legacy v1 graphs, cleanup and unanswered cases
   with their original coordinator. Ordinary 0.4.x program runs, finished or
   unfinished, can reopen in place. Record their IDs and the output of `seatd list`.
2. If installed, stop the old writer with
   `systemctl --user disable --now seatd-workflows.service` (Linux). On macOS use
   `launchctl bootout gui/$(id -u)/ai.torad.seatd-workflows` and move its plist out
   of `~/Library/LaunchAgents` for safekeeping. Stop any manually started writer
   too. Leave the terminal holder running. Never remove a socket or lock to force a takeover.
3. Keep the installed binaries, service definitions and drop-ins. Make consistent SQLite backups
   of both `seatd.db` and `workflows.sqlite` with the SQLite backup command, not
   a copy of an open database without its WAL. Keep them private and verify that they open.
4. Check `systemctl --user cat seatd.service` for an `ExecStart` override.
   After the separate writer stops, move a dedicated legacy drop-in outside
   `seatd.service.d`, or remove just `--external-workflows` if it also sets
   other options. Run `systemctl --user daemon-reload` and verify the effective
   command with `systemctl --user show seatd.service -p ExecStart`. For launchd
   or a manual launcher, remove the flag from the saved arguments too.
5. Run `seatd upgrade` and check `seatd list` and `seatd show RUN_ID` before resuming work.
   Do not start the old service again. If it still holds the writer, terminals
   remain available; stop it as above and programs will retry automatically.
   For a damaged store, stop the daemon, preserve the database and sidecars and
   repair a copy or restore a verified backup before restarting.

**Rollback:** Pause submissions and reconcile work since the backup first; restoring
an older journal cannot undo external effects. Save the current databases too.
After 0.5.0 writes compact program history, 0.4.x cannot read it. Returning to
0.4.x then requires the pre-upgrade backup, not just a binary rollback.
Use `seatd upgrade --rollback` only if the saved release opens the current schemas.
Rollback preserves absolute and relative links to programs and libraries. It follows them from the installation,
using saved entries for targets replaced by the upgrade. Other targets must still be present and usable.
Undoing an interrupted upgrade restores even broken original links and reports them so the next upgrade can repair them.
Names absent from the incoming release stay in place. Downloaded links must still point to `seatd`.
If it refuses, do not bypass the guard. To restore the pre-upgrade state, stop
both writers, move the current databases with their WAL and SHM files aside,
restore the matched backups, old installation, units and any original drop-ins.
Reload the service manager and start the old daemon first. Only once the integrated writer is gone, re-enable the old service
if previously used (`systemctl --user enable --now seatd-workflows.service` or
restore the plist and use `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd-workflows.plist`).
Verify seats and program IDs before admitting work.

**From 0.2.0 to 0.3.0** a few things need you, before or right after the upgrade:

- **Back up the database first; there is no way back without it.** The 0.3.0 daemon moves `seatd.db` from schema 22 to
  36 when it first starts, and a 0.2.0 daemon refuses it from then on: `seatd upgrade --rollback` and `--to v0.2.0`
  answer `DATABASE_NEWER` and replace nothing. Stop the daemon and copy every `seatd.db*` file from its
  [root](#runtime-filesystem-layout). Terminal seats stay in the holder meanwhile:

  ```sh
  root=~/.local/state/seatd   # or your SEATD_ROOT, $XDG_STATE_HOME/seatd, or ~/.torad
  systemctl --user stop seatd                                # Linux
  launchctl bootout gui/$(id -u)/ai.torad.seatd              # macOS
  while launchctl print gui/$(id -u)/ai.torad.seatd > /dev/null 2>&1; do sleep 0.2; done   # macOS
  mkdir -m 0700 ~/seatd-0.2.0-backup && cp -p "$root"/seatd.db* ~/seatd-0.2.0-backup/
  ```

  Then upgrade. `seatd upgrade` does not start a daemon that was stopped, so start it yourself afterwards:

  ```sh
  systemctl --user start seatd                                                              # Linux
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd.plist              # macOS
  ```

  To go back, stop the daemon, delete every `seatd.db*` file in the root, copy the backup in, and run
  `seatd upgrade --rollback`, or `seatd upgrade --to v0.2.0` if you installed 0.3.0 by hand. Change any `--agy` options
  back to `--acp`, start the daemon, and quit and reopen Claude Desktop. That loses every change since the backup.
- **The first start takes longer**, as it moves the database: about ten seconds for one of 120 MB on a busy disk. The
  unit allows 45 seconds, so for a much larger one set `TimeoutStartSec=infinity` under `[Service]` with
  `systemctl --user edit seatd` before that start.
- **`seatd-pipe --acp` is now `seatd-pipe --agy`.** The old flag is taken as a program's name and exits 127. In your own
  scripts, and in any `translatorArgs` of your `harness-profiles.json`, rename the mode and its options together, as an
  option it does not know is ignored without a word:

  | 0.2.0 | 0.3.0 |
  |---|---|
  | `--acp` | `--agy` |
  | `--acp-bin`, `--acp-prefix`, `--acp-mcp-share`, `--acp-compact-at`, `--acp-own-mcp-config`, `--acp-schedule-owner` | the same names with `--agy-` in place of `--acp-` |
  | `--acp-arg`, `--acp-add-dir-flag`, `--acp-bypass-flag`, `--acp-launch-witness`, `--acp-mcp-folder`, `--agy-reads` | removed: delete them |

  `--agy-reads` was also an option of `seatd-pipe` itself. Before a program's name it is now taken as the program and
  exits 127, so remove it there too, including from Claude Code's `processWrapper` setting.

  This mode drives `agy` alone, so nothing in 0.3.0 replaces `--acp --acp-bin=OTHER` in `translatorArgs`: remove that
  entry. To run another program that speaks ACP by itself, use `seatd-pipe --adapter acp -- PROGRAM`, with
  `--translator acp` where the caller speaks ACP. The closest to what `--acp` did is `--translator desktop`, where the
  caller speaks Claude Desktop's stream; it does not take Claude Code's arguments or pass on its MCP servers
  ([pipe-drivers.md](pipe-drivers.md)).
- **Quit and reopen Claude Desktop after the upgrade**, once the new daemon runs, as a launcher takes its plan from it.
  A session already open keeps the plan its 0.2.0 launcher read, which starts Gemini with `--acp`. Switching it to a
  Gemini model, or typing `/clear` in one already on Gemini, fails and can end the session, on Linux and macOS alike.
- **GPT models stay on Claude Code.** 0.2.0 ran them on Codex when Splice's harness map said so. To have that back while
  the map still says so, put this in `harness-profiles.json`. If the file already has a list, add only the part between
  `[` and `]` to it. Then reload the daemon with
  `systemctl --user reload seatd` (on macOS, `launchctl kill SIGHUP gui/$(id -u)/ai.torad.seatd`). Sessions started
  afterwards use it:

  ```json
  [{ "provider": "claude", "pipeHarnessMap": { "harnesses": { "codex": { "translatorArgs": ["--codex"] } } } }]
  ```
- **`seatd-pipe` keeps a private journal of what passes through each program it runs**, in `.seatd-pipes` under
  `$XDG_STATE_HOME`, else under your home folder, or in `/tmp/seatd-pipes-<uid>` where that folder cannot be used. All
  of them together may use a tenth of the disk space they could have, or `SEATD_PIPE_JOURNAL_BYTES`
  ([pipe-stream.md](pipe-stream.md)).
- **The daemon now deletes its own event records, and finished messages sent without an idempotency key, after 30
  days.** Agent conversations are not touched. Your backup still has what was there.
- **`seatd.service` changed** (Linux). `seatd upgrade` does not install unit files, so take it from the 0.3.0 archive,
  put it in `~/.config/systemd/user/` and run `systemctl --user daemon-reload`. With the old one everything works, but
  systemd keeps restarting a daemon that refused its root, as before.
- **A seat started by a client of your own** may not be carried over: see "One kind of older seat" below.

The holder does not need a restart, and restarting it ends every terminal seat. While it is still the 0.2.0 one, a seat
that has printed more than the holder replays can come back from a daemon restart with an incomplete screen.

**From a release before 0.2.0**, one more thing holds.
A pipe that reconnected **before** the upgrade may have several historical `seat_N` IDs. Those releases
did not record which of those episodes were the same continuous session. After upgrading, use the
current ID from `seatd list` and confirm the worker's identity before directing more input to it.
The daemon does not guess continuity from a reusable name or a matching timestamp.

One kind of older seat is not carried over by a restart:

- **Who:** a terminal seat started through the typed client's `spawn()`, or a raw protocol client, **without**
  `detached`, under a daemon from before a seat outlived the connection that spawned it (every release up to 0.2.0),
  whose spawner has since disconnected while its program kept running. `seatd spawn`, `respawn`, `isolate`, `start`,
  `resume`, `restart` and `seat` always send `detached`, so their seats are not affected, and neither is any seat
  started after the upgrade, whoever spawns it.
- **What happens:** that older daemon recorded such a seat as ended at the disconnect. A daemon restart then releases
  its terminal, which those builds already hung up at every restart; a later build also ends the program and what it
  left in its scope.
- **What to do:** before upgrading, stop or finish such seats, or start them again with the CLI.

From a published release, `seatd upgrade` does steps 1 to 4 for you: it downloads the release for this platform,
checks it against the release's `sha256sums.txt`, runs the new build from its own folder (it must load its screen
library there), refuses a build whose daemon could not open your `seatd.db`, replaces the programs and library in the
folder `seatd` runs from (keeping the old build for `seatd upgrade --rollback`), restarts `seatd.service`, and
`seatd-agy-mirror` and `seatd-web` if they are running and run that folder's programs, then
runs `seatd doctor`'s checks. It never writes units or plists and never restarts the holder. An interrupted
upgrade is settled by the next `seatd upgrade`: back to the old build while that build can open the database,
forward to the new one once a daemon of the new build (started by a reboot or a service restart from the half-replaced
folder) has migrated it, and left untouched, saying where each build is, when neither can. That run stops after
settling; run `seatd upgrade` again for the change you wanted. The database it judges by is the one each running
daemon holds open, your shell's database, and those named by the systemd user manager, `Environment=` and
`EnvironmentFile=` for `seatd.service`, even between daemon restarts. A downgrade checks again after replacing
the files, before rotating the backup. If a migration made the target incompatible, the original build is restored.
Without systemd (macOS), restart the daemon as in step 3. See
[cli-reference.md](cli-reference.md#upgrade). By hand, or for a build from source:

1. Build again, or fetch and unpack the new release.
2. From its folder, reinstall the programs:

   ```sh
   install -m 0755 seatd ~/.local/lib/seatd/
   for app in seatd-daemon seatd-holder seat seatd-attach seatd-send seatd-pipe seatd-web; do
     ln -sf seatd ~/.local/lib/seatd/$app
   done
   install -m 0644 libseatd_screen.* ~/.local/lib/seatd/
   ```

   `install` replaces each file instead of writing into it, so the running processes keep the files they have
   open. These lines copy programs only, never units or plists, so your settings stay.
3. Restart the daemon:

   ```sh
   systemctl --user restart seatd                          # Linux
   launchctl kickstart -k gui/$(id -u)/ai.torad.seatd      # macOS
   ```

   With the separate holder running, none of the PTYs it owns ends: the new daemon takes them back. Pipe seats'
   launchers can re-register them if admitted.
4. Run `seatd doctor`.

The new **holder** takes effect only at the holder's next restart, and restarting the holder ends the PTYs it
owns. Until then `seatd version` and the `build` check of `seatd doctor` show its build as kept by design, which is no
fault; only a daemon a restart missed is warned of. Choose when to do that:

```sh
systemctl --user restart seatd-holder                          # Linux
launchctl kickstart -k gui/$(id -u)/ai.torad.seatd-holder      # macOS
```

Eligible plain programs restart fresh. Automatic recovery of resumable or wake-enabled declarations is off by
default; with `SEATD_RESUME_AFTER_DRAIN=on`, a resumable seat needs a stored or declared session ID, and a wake-only
seat starts fresh. Otherwise use `seatd resume NAME` or `seatd start NAME`, as above.

Fleet supervision, attempt leases and task signals are compiled in, not selected by environment. Verify that the CLI
and daemon both offer `fleet-v1` before using `seatd fleet attention`.
A daemon restart does not upgrade a running pipe launcher. Existing seats can keep running, but only
launchers started with the new build can supply the new usage and prompt counters.

**A known limit with pipe seats running.** On a model switch, a pipe seat's launcher starts its translator from the path
the profile names, by default the `seatd-pipe` you installed. (One started while no daemon answered uses its own
executable on Linux, which an upgrade does not change.) After an upgrade, that path names the new build while the
launcher is still the old one, so the switch starts the new translator under the old launcher. If the two builds
disagree on how they talk, the switch fails and the session it was serving can be lost. End or let finish the pipe
seats whose model you will switch before you upgrade, or start them again after it.

**Rollout and rollback of per-task Stop in Desktop Gemini sessions.** The build in which Stop on a background task
answers only for an end it has seen
([Desktop Pipe Seats](https://github.com/torad-labs/seatd/wiki/Desktop-Pipe-Seats#background-tasks-and-stop-with-agy))
changes `seatd-pipe` alone: the daemon, the database and the wire protocol are as they were, and nothing is
migrated. What changed is what a translator keeps in its private runtime folder: one
`seatd-pipe-launches-<uuid>` folder for each connection to `agy`, in `seatd-pipe-recovery-<uid>` under
`$XDG_RUNTIME_DIR`, else `$TMPDIR`, else `/tmp`, as the translator's own environment has them (each folder mode
0700, each record 0600; the shell shims, which are run, 0700). Where a folder cannot be made there, or its lease
cannot be taken, the connection's folder is temporary: its commands can be stopped while the connection lasts, it
goes with the connection, and nothing of it is carried: a command row still shown when the connection closes is not
dropped, but stays listed as "State unknown", with its Stop signalling nothing, for as long as that translator runs.
Where no folder can be made at all, `agy` is not started, and the session says why. In a folder that is kept:

- The record of each command it launches is now one line, `v1 <pid> <form> <start>`: a version, the shell's pid
  and that pid's start in the host's own form (`ticks`, clock ticks since boot, on Linux; `micros`, microseconds,
  on macOS), where it held the pid and a second. The shim does not write that line. It has `seatd-pipe` itself
  record it (`seatd-pipe --acp-launch-start`), which reads the start from the host; where that cannot be done the
  launch's record names no process, and the command runs all the same. The hook's records and the
  shell's arrival are written under the same private-file rule they are read under, and what cannot be written
  under it is written nowhere else. A command call the hook could not record is denied: `agy` is told nothing was
  started. An arrival that could not be recorded leaves the launch unidentified: a Stop on that command
  signals nothing and asks the person who is to end it.
- New: `owner.json` (the connection the folder was made for, where its launches were recorded (the pid space,
  which on Linux names the machine by its `/etc/machine-id`, and the boot), and, where each is
  known, the session whose commands these are now and the launcher that ran it, as a pid and its exact start), one
  `rows/<row>.json` for each command row Desktop is still shown whose record could be written (with the launch that
  row is bound to, once it is, and whether it may still be found by name), and `signalled/<launch>` for a command a
  Stop has begun to signal: it is written before the signal and completed after it, and a later Stop of a command
  whose mark is there, finished or not, or cannot be read signals nothing until the person was asked and chose a
  signal. A mark that cannot be written stops no Stop: only its record is lost. Until then the command has `unsignalled/<launch>`,
  made by the hook when it announces the launch: a command announced with that record that has neither has lost
  what was done to it, and its Stop asks the person too. A launch announced with no such record, by an earlier build's hook
  or in a folder with no place for one, is read by its mark alone, as before. `disputed/<launch>` says a launch is
  nobody's, because rows of more than one invocation claimed it: it is one record, no row's record is rewritten
  for it, and nothing removes it but the folder's removal. They hold ids alone: no command line, description or
  prompt is written in them.
- Each field of `owner.json` is kept as it was read. A field given as blank text (a boot, a pid space, a session or
  a launcher that is empty or spaces) is unknown wherever it is compared: it matches nothing, another blank
  included, and a folder whose record has one is never removed by a start's cleanup.
- A takeover replaces `owner.json` only if it still says what the takeover read. The record is renamed to
  `owner.json.taken`, read again, and the new record is linked in only if it matched; otherwise the old record is
  put back. Until the new record is linked, readers take the one at `owner.json.taken` as the folder's owner. A record left as `owner.json.taken` by a translator that ended in between is put back by the next
  reader. A folder whose record changed during a takeover is left as it is, and its rows are shown as "State
  unknown": a Stop there signals nothing and asks whether Gemini is to end the command, and the session that holds
  the folder can still stop them.
- Outside the folders, `seatd-pipe-stops` in the same recovery root keeps a stop ledger by launch, not by folder:
  `signalled-<launch>` once a Stop begins on a launch, written after the folder's own mark, and `disputed-<launch>`
  before the folder's own dispute is written. If the folder's marks were lost, or the folder was put back, at its own
  name or another, as it was before a Stop, the ledger still has that Stop. The row is then shown as "State unknown",
  and nothing is signalled a second time unless the person, asked by its Stop, chooses that. A launch's entries go only when its folder is removed
  after every launch of it was verified ended; a folder removed for any other reason leaves them.
- A row's record keeps what a Stop on its connection did, as `stop`. It is `signalled` once that Stop's signal
  reached the command, and `failed` once `agy` reported the command failed after that. If the connection is lost
  and the command is later found gone, the row ends as failed in the first case, and in the second says "No longer
  running; an earlier Stop signalled it, and its outcome is not available on this connection." Neither is told as
  stopped.
- When `agy` leaves two calls running under one task name, the first call keeps the name. The second gets a row of
  its own, recorded as `<task>+<call id>`. Each row's Stop acts only on its own call's launch. A report from `agy`
  that names the shared task ends neither row, because it does not say which call it means; each row ends when its
  own command is seen gone.
- A folder has one holder, the translator that has its lease: on Linux an abstract socket name of the folder's
  path, on macOS a lock on `<folder>.lock` beside the folder. The system gives the lease back when the translator
  ends, however it ends, and never because time has passed. Nothing in a kept folder is written, taken over or
  removed without it, and a folder whose owner record or any of whose rows its holder cannot read whole is kept as
  it is, not removed, one that records no row included. It is held as unproven for as long as that translator
  runs, whatever a later read shows: its rows are shown as "State unknown", and nothing is signalled or removed
  through it. A launch's record that cannot be read has the Stop that needed it signal nothing and ask the person who
  is to end the command, and keeps its folder out of
  the cleanup of folders nobody holds. What cannot be read is never taken for what is not there.
- A folder used to be removed when its connection ended. It now stays while it records a row, with its hook and
  shims removed, and goes with its last row. A later translator may also remove a folder nobody holds, as it
  starts, once every command it records is verified gone and all its records could be read. A folder is
  removed this way only when its launches are proven to be this machine's: recorded on this boot, or, on Linux, on
  an earlier boot under this machine's id. A boot counts only when it is named as the system names one, a UUID, in
  the folder's record and on the host alike: a boot given empty, cut short or in any other words is not another
  boot, proves no reboot, and keeps the folder. After such a reboot a command is said to have ended only when its
  launch was recorded as a Linux machine records one (`v1 <pid> ticks <start>`): a `micros` line, which a
  Mac writes, stays "State unknown" and keeps the folder. So does
  a command whose launch record is no longer there. On macOS the pid space has one name on every Mac, so a folder
  from another boot cannot be told from another Mac's (a runtime folder that is shared, or was moved): it is not
  removed, and its commands are not said to have ended. Such folders stay until you remove them (see "Removing a
  recovery folder by hand" below). That cleanup is opportunistic: at one start it goes through at most 64 of the
  folders nobody holds and reads at most 4096 records of them in all (row records and launch records). A folder's
  records are counted before any is read, and a folder with more than the start has left is not read and is left
  for a later start. It promises no folder's removal by any time. Looking for a session's own folders, to take
  them over or to stop a command, is separate and complete: every folder is looked at, a bounded batch at a time,
  and a root or a folder that cannot be read leaves what was not found unknown, never absent.

So:

- A session open across the upgrade keeps its old translator, and the old Stop, until it has a fresh one: close the
  session and open it again, or quit and reopen Desktop. Until then that translator keeps writing its own older
  records, which hold each command's line as they did before the upgrade.
- Commands the old build's translator left running are not carried into the fresh one: the old build removed its
  records as it closed. A folder a crash of the old build left is directly under the runtime folder, where this
  build does not look: it stays, and a Stop that names one of its rows is answered as no such task, not as an
  older build's record. Under `seatd-pipe-recovery-<uid>`, a folder with no `owner.json` this build reads is not
  taken over and not removed by it.
- A launcher of this build tells the translator it starts which process it is (`--agy-launcher=<pid>.<start>`) and,
  at `/clear`, which conversation the new one succeeds (`--agy-succeeds=<session id>`). A launcher of the previous
  build says neither, and a translator takes over a session's commands only under a launcher it can validate.
  Under a previous build's launcher, then, a translator of this build takes nothing over, at `/clear` or on a
  resume: a command the earlier conversation left running keeps running, and a Stop of its row is refused as
  unknown, started by another session. It also learns of that launcher's death only from its own parent's pid
  changing after its first look at it, which misses a launcher already dead by then and one behind a wrapper that
  lives on. Both end once the session runs under a launcher of this build: quit and reopen Desktop. The
  same holds for a translator started with no launcher at all. A launcher's flag given empty, with no value, or
  twice with two different values is not read as a flag left out: the translator takes nothing over, on a resume
  that names the session too. A translator refused a handover on what it was told says why in one line of its log
  ("no earlier commands of the session are taken over: ..."): no launcher it could validate, a launcher flag it
  could not use, more than one session to resume, a resume together with a session to succeed, or a fork told
  that it succeeds a session. The line names the flag or the reason, and no session, process or command. A plain
  fork, which was told of no session to take over, writes none, and neither does a translator that was free to
  take a session's folders over and found none that was its to take.
- A launch record with no version, in a folder this build reads, is never grounds for a signal, and nothing read
  of its process says its command has ended, after a reboot either: Stop for such a command asks whether Gemini is to
  end it.
- Rolling back is installing the previous build (in the repository, reverting the one pull request). Running
  sessions keep working in both directions, except across 0.2.0 and 0.3.0, where the Gemini mode's name changed
  (above). The previous build does not read a `v1` record, so it refuses Stop for
  a command the newer build launched, and it neither carries nor removes the folders the newer build kept. Leave
  them where they are. Installing the newer build again makes their later cleanup possible and does not promise
  it: a session resumed under it takes up the folders that are its own, and any other is removed only when the
  opportunistic cleanup above reaches it and can prove every command it records gone.

**Removing a recovery folder by hand.** Prefer to leave these folders alone: `seatd-pipe` removes one itself,
under the folder's lease and on proof, and a person can only approximate both. A folder under
`seatd-pipe-recovery-<uid>` can be the only record of which process a still-running command is and whether a Stop
already signalled it. No Desktop session being open is not a reason to remove one: a command can outlive its
session, its translator and its launcher. Remove a folder by hand only when all of the following hold, checked in
this order. On any doubt, leave it.

1. **Nobody holds the folder or can still write to it.** No `seatd-pipe` of yours is running, and no `agy` that
   one of them started. A running translator holds the folders of its connections, one it has just made and that
   is still empty included, and an `agy` that outlived its translator can still have its hook write to one.
2. **The folder was recorded here, on this boot.** Its `owner.json` says where its launches were recorded, as
   `origin.pidDomain` and `origin.bootId`, and both must be this machine's now. On Linux those are
   `linux:<the contents of /etc/machine-id>:<what /proc/self/ns/pid links to>` and the contents of
   `/proc/sys/kernel/random/boot_id`; on macOS, `darwin` and what `sysctl -n kern.bootsessionuuid` prints. A
   folder that is shared between machines, or was moved, can record commands that run where this machine cannot
   see them, and a pid asked of this machine says nothing of those. If `owner.json` is missing, cannot be read or
   names anywhere else, stop here.
3. **Every command it records is verified ended.** Each file in its `launches/` is one command, and each line of
   it reads `v1 <pid> <form> <start>`. That command is over only when the system has no process group of that
   number, which `kill -0 -- -<pid>` says with "No such process". A launch file with no such line, a record of an
   older build, or anything that cannot be read this way is not verified.

Remove the entries of the folder's launches from `seatd-pipe-stops` together with the folder, and never on their
own: without them, a folder put back from a copy would no longer show that a Stop had already signalled its
commands.

One case needs no check of pids: after a reboot of the very machine a folder was recorded on, none of its commands
is left. The first condition still applies, and the machine must be proven. On Linux, `origin.pidDomain` names
this machine's id as above, and the boot id differs, as it should. On a Mac nothing in the folder says which Mac
recorded it, so remove one only if you know the folder never left this Mac. On Linux the build reaches that
conclusion itself, for each launch recorded in the `ticks` form under a boot named by a UUID. On a Mac it cannot
yet, so after a restart it keeps such folders, unresolved, and removing them is yours to do.

What a release proves of this behavior: its workflow runs the Desktop Stop product check
([CONTRIBUTING.md](../CONTRIBUTING.md#tests)) on every platform it builds, against both forms `seatd-pipe` ships
in, and a failure in either stops the release. One form is the `seatd-pipe-<version>-<platform>.tar.gz` archive's
own file. The other is the full archive's `seatd-pipe`, a symlink to the multi-call `seatd`, which is what the
install lines above leave in `~/.local/lib/seatd`. Both are the one multi-call program; under each name it runs
itself again, as its translator and as its launch hook, by a different path, so each is checked as it was
unpacked. The Intel Mac archive's programs run under Rosetta 2 there; no run of them on an Intel Mac is recorded.
Before a tag, the repository's automation runs the check on the two macOS archives alone, for each pull request
(`.github/workflows/macos-packaged.yml`, which publishes nothing). The Linux archives are checked only in the
release workflow, when a tag is pushed, and no run of the `linux-aarch64` archive's check outside it is recorded.
The check proves only the forms it is named: run by hand,
name both. It drives a stand-in `agy` and never Desktop, so it does not prove the live pair: what no recorded run
has observed is listed under
[Known limits](https://github.com/torad-labs/seatd/wiki/Desktop-Pipe-Seats#known-limits). No macOS run of the
revision that last changed this behavior is recorded yet: the whole check on Apple silicon and the packaged check
of both forms, on Apple silicon and of the Intel archive under Rosetta 2, are outstanding, and the macOS runs that
are recorded are of an earlier revision.

## Installing seatd on its own

The steps above, and `seatd upgrade`, are for a seatd you installed yourself, in a folder that is yours: by default
`~/.local/lib/seatd`, from a release archive or `bun run build`, as [getting-started.md](getting-started.md#install-the-programs)
shows. A program that bundles seatd and keeps it up to date itself (Splice keeps its own in
`~/.local/share/splice/seatd/<version>/`) owns its copy; to update seatd yourself, install your own copy this way
rather than changing the program's.

**The `.managed-by` marker.** A program that installs seatd into a folder of its own and updates it itself writes a
file named `.managed-by` into that folder, as Python's `EXTERNALLY-MANAGED` marks an interpreter a package manager
owns. Line 1 is the program's name, line 2 the command that updates this seatd:

```
Splice
splice update seatd
```

In such a folder, every mode of `seatd upgrade` (`--to`, `--rollback`, and `--check`, which still reports the newest
release) replaces nothing, exits 4 with `MANAGED_INSTALL`, and says who updates this seatd and with what command. The
reason is the program's own bookkeeping: it installs the version it pinned, so if seatd replaced the build behind its
back, the program's next update could put an older build back over a database a newer daemon has already migrated.
The marker's text is printed with control and format characters removed and each line cut to 200 characters; a marker
that is empty or cannot be read still marks the folder, with a general message. Any packager may use it.

## cgroup limits and seat groups

On Linux each seat normally runs in its own capped transient systemd scope, made with `systemd-run --user --scope`, with these caps:

| Cap | Default | Setting |
|---|---|---|
| `MemoryHigh` | `4G` | `SEATD_SEAT_MEMORY_HIGH` |
| `MemoryMax` | `6G` | `SEATD_SEAT_MEMORY_MAX` |
| `MemorySwapMax` | `1G` | `SEATD_SEAT_MEMORY_SWAP_MAX` |
| `CPUQuota` | `800%` | `SEATD_SEAT_CPU_QUOTA` |
| `TasksMax` | `4096` | `SEATD_SEAT_TASKS_MAX` |
| OOM score adjust | `300` | `SEATD_SEAT_OOM_SCORE_ADJUST` |
| `CPUWeight` | systemd's default (100) | `SEATD_SEAT_CPU_WEIGHT` |
| `IOWeight` | systemd's default (100) | `SEATD_SEAT_IO_WEIGHT` |

A spawn's own `limits` may ask for less than these caps, never more. The daemon passes `XDG_RUNTIME_DIR` and
`DBUS_SESSION_BUS_ADDRESS` to capped seats itself; a caller can't set them. A program that moves itself to another
scope, as one started with `systemd-run --user --scope` does, leaves these caps for that scope's own; its seat runs on
and shows [`changedScope`](cli-reference.md#list).

**Seat groups** are systemd user slices that hold several seats under shared caps. Put a seat in a group with
`--group` on `seat`, `seatd declare` or `seatd start`, or `group` in a JSON `spawn` or a
[managed launch](managed-pipes.md#groups). Then cap the group:

```sh
seatd groupSet batch --memory-max 16G --cpu-quota 400% --tasks-max 2000
seatd groupSet batch --cpu-quota none      # remove one cap
seatd groupStatus batch                    # usage, caps, and the seats in it
```

Sizes are written like `512M` or `8G`, a quota as a percentage of one CPU, and weights from 1 to 10000. Caps are
runtime properties: they last until the user manager stops, so reapply them after it starts again. Group names nest: `batch-nightly` lives inside `batch`. The operator bounds what `groupSet` may ask for
with the `SEATD_GROUP_*_CEILING` settings; a cap above a ceiling is refused.

**A group's CPUs.** A CPU quota caps a group's time, but its programs still see every processor. One that starts a
thread for each spends a small quota in a moment, then all its threads stop until the next tenth of a second. To give a
group's programs the CPUs its quota is worth, name them in `~/.config/seatd/client.json`
(`$XDG_CONFIG_HOME/seatd/client.json` where that is set):

```json
{ "groupCpus": { "batch": "12-15" } }
```

`seatd-pipe --group batch` then starts its program with that CPU affinity, through util-linux's `taskset`, and what
the program starts inherits it. One that reads its affinity sizes itself to four. A nested group takes the CPUs of the nearest group named. `lscpu -e` shows
which CPUs share a core; pick ones that do not. The file is read at each launch, so a change needs no restart and
leaves running programs as they are. Where the CPUs cannot be set, the program starts without them and one line on
standard error says why.

The setting is for programs `seatd-pipe` starts in a capped seat. It does nothing for seats the daemon starts (`seat`,
`spawn`, `seatd start`), managed launches, `seatd-pipe` with `--adapter` or `--translator`, uncapped seats, or macOS.

On macOS, see [Login, sleep and containment](#login-sleep-and-containment): nothing is capped.

## Program runtime

The daemon owns the program host, journal and recovery loop. Its authenticated control surface is the same one used for seats. Select one private root and keep its store, credentials and managed journals together. Run `seatd doctor`, then `seatd ps` and `seatd inspect ID`. A managed executable also needs the matching pipe launcher.

Check and rehearse trusted programs before admitting them. Keep active work on its original runtime until it has settled. Preserve the store and external receipts before changing versions. Never run two writers against a root or remove a writer lock to force an upgrade. [Private lab](../wiki/Managed-Lab.md) · [Recovery](../wiki/Operations.md)

## Remote access

The daemon's socket is local only. There are two ways to reach seats from another machine.

**Over SSH.** `seatd --remote user@host <command>` and `seat --remote user@host <command>` run the CLI installed on
the remote host through SSH. Attach uses a TTY; other commands use pipes. The root, tokens and launch environment
are the remote host's, and SSH handles authentication and host keys.

**In a browser.** `seatd-web` is an optional gateway that serves a terminal page. It listens on `127.0.0.1:8789` by
default. A slow browser can reconnect the same pane after an output overflow. Only writes accepted by
the terminal count against its pending limit; reconnecting neither charges rejected chunks nor forgets
writes the terminal is still processing.

Install it like the other units:

```sh
install -m 0644 seatd-web.service ~/.config/systemd/user/
systemctl --user edit seatd-web     # set SEATD_ROOT if you changed it, and SEATD_WEB_ORIGIN
systemctl --user enable --now seatd-web
```

Keep it on loopback and put a private HTTPS reverse proxy in front of it, for example
`tailscale serve --bg --https=9443 http://127.0.0.1:8789` with `SEATD_WEB_ORIGIN=https://your-host:9443`. Don't
expose it to the public internet (for example with Tailscale Funnel). The unit passes `SEATD_WEB_ORIGIN` to
`seatd-web serve --public-origin`.

Access is by invitation:

```sh
seatd-web link              # a one-use URL, valid for 60 seconds, watch-only
seatd-web link --control    # one that may also type into seats
seatd-web revoke            # close every browser session; seats keep running
```

Treat an invitation URL as a credential. Browser sessions last at most 8 hours and end when the gateway restarts.
See [cli-reference.md](cli-reference.md#seatd-web).

## Runtime filesystem layout

Everything seatd keeps is in one **root** folder. Each process finds it like this, first match wins:

1. `--root DIR`, where supported: `seatd`, `seat`, `seatd-pipe` and `seatd-web`.
   `seatd-web` requires an absolute path.
2. `SEATD_ROOT` (legacy name `TORAD_FLEET_ROOT`), which must be absolute. Every process honors it.
3. `root` in `$XDG_CONFIG_HOME/seatd/client.json` (default `~/.config/seatd/client.json`), read by the CLI,
   `seatd-pipe` and `seatd-web`, never by the daemon or the holder.
4. The legacy root `~/.torad`, when `~/.torad/host.token` is a regular file.
5. `$XDG_STATE_HOME/seatd`, when `XDG_STATE_HOME` is absolute.
6. `~/.local/state/seatd`.

Steps 3 to 6 need an absolute `HOME`, and the daemon requires `HOME` even with an explicit root. A relative
`SEATD_ROOT` is refused; so are the two root variable names set to different values (`NAME_CONFLICT`). The CLI
exits 4 when it can't place a root. A systemd user service may not see your login shell's `XDG_STATE_HOME`, so the
daemon and your shell can disagree. Set it in `~/.config/environment.d/`, or set `SEATD_ROOT` for both the services and
your shell.

| Path in the root | Mode | What it is |
|---|---|---|
| `./` | `0700` | The root itself, created or tightened before any socket binds. |
| `seatd.sock` | | The client socket. While holding the lease, seatd removes a stale socket it owns when a connection probe is refused. A probe that times out is treated as live, and the socket is left in place. |
| `host.token` | `0600` | The host token: 64 lowercase hex characters, no newline. Rewritten at every daemon start. |
| `<role>.token` | `0600` | One per role named in `SEATD_ROLES`. |
| `holder.sock`, `holder.token` | `0600` token | The holder's socket and the token the daemon uses on it. |
| `seatd.db`, `seatd.db-wal`, `seatd.db-shm` | | SQLite (WAL): declarations, messages, history. The schema is not a public interface. Every hour the daemon deletes journal records over 30 days old, and messages that were over 30 days ago and carry no idempotency key; the file does not shrink, but reuses the space. The `-wal` file is normally a few MiB and can grow past 64 MiB while the disk is slow; the newest data is in it, so never copy or move `seatd.db` without it. |
| `attempt-leases.sqlite` | `0600` | Lazy [attempt authority](agent-integration.md#attempt-leases), opened only on first use. No core migration. Restart quarantines outstanding leases even for adopted terminals. Never discard or restore an old fence database: stop admitting work if lost and reconcile against the environment's independent high-water marks. |
| `seatd.db.fleet` | `0600` | Optional [fleet](cli-reference.md#fleet) task ledger: assignments, outcomes, archived attempts and measured usage. Move or restore it together with the matching seat database, not over another installation. |
| `workflows.sqlite`, `workflows.sqlite-wal`, `workflows.sqlite-shm` | | The daemon’s SQLite program journal. |
| `inbox/`, `inbox/<seat>.sock` | `0700`, `0600` | Each seat's turn-inbox socket. |
| `harness-profiles.json` | yours | Your profile overrides. The daemon only reads it. See [harness-profiles.md](harness-profiles.md). |
| `daemon.log`, `holder.log`, `web.log` and their `.1` | | macOS only, and only when the job's explicit `SEATD_ROOT` (or the default `~/.local/state/seatd`) is this root. |
| `seatd.sock.lock`, `holder.sock.lock`, `workflows.writer.lock` | | macOS only: the daemon, holder and program writer locks. |

On Linux, the daemon, holder and program writer locks are abstract Unix sockets and leave no files.

Unix socket paths are limited to 107 bytes on Linux and 103 on macOS, and the limit applies to each full socket
path. Leave room in `<root>` for `/seatd.sock` and `/holder.sock`; a daemon whose own sockets don't fit refuses to
start. When `<root>/inbox/<name>.sock` leaves less than 64 bytes for a seat name, `<root>/inbox` stays an `0700`
directory and the daemon binds `0600` inbox sockets in an owner-only (`0700`) short directory under the user's private
runtime folder (`$XDG_RUNTIME_DIR` / `/run/user/<uid>` on Linux) or sticky `/tmp` (`/private/tmp` on macOS), recording
`<root>/inbox/.target` and mirroring per-seat `<root>/inbox/<name>.sock` symbolic links so open sessions keep finding
their `<root>/inbox/<name>.sock` path across upgrades and rollbacks while full 64-byte seat names fit `sun_path`. If no
verified short parent is available, the daemon logs the remaining seat-name budget at startup and refuses only seat
names whose `<root>/inbox/<name>.sock` would exceed the host's socket path limit.

### Moving off the legacy root

A daemon that finds the legacy root `~/.torad` (with a `host.token` in it) keeps using it; nothing moves it
automatically. To move to the standard root:

1. Stop both services before backing up or moving data. This ends every terminal seat.
   - Linux: `systemctl --user stop seatd seatd-holder`
   - macOS: `launchctl bootout gui/$(id -u)/ai.torad.seatd` and
     `launchctl bootout gui/$(id -u)/ai.torad.seatd-holder`
2. Back up `~/.torad/seatd.db` and its `-wal` and `-shm` files. If present, include `seatd.db.fleet` and its `-journal` file.
3. Find the new root: `$XDG_STATE_HOME/seatd` when both the daemon and holder jobs see an absolute
   `XDG_STATE_HOME`, else `~/.local/state/seatd`. This holds on both platforms. Check what the jobs see on Linux with
   `systemctl --user show-environment` and `systemctl --user cat seatd seatd-holder` (each unit and its drop-ins:
   look at `Environment=` and `EnvironmentFile=`), or the plists' `EnvironmentVariables` and
   `launchctl getenv XDG_STATE_HOME` on macOS. Confirm that the daemon, the holder and your client (shell
   environment and any `client.json`) will all resolve this same folder. Make sure it holds no `seatd.db`,
   `seatd.db-wal`, `seatd.db-shm`, `seatd.db.fleet` or `seatd.db.fleet-journal`, so nothing is overwritten.
4. Create it with mode `0700` and move the backed-up database files as a set into it.
5. Remove `~/.torad/host.token`, and only that file: other files in `~/.torad` may belong to other programs. Old
   `<role>.token` files there stop working; remove each by name once nothing reads it.
6. Bring both services back, holder first, with the same root: `systemctl --user start seatd-holder seatd` on
   Linux, or `launchctl bootstrap` the installed holder plist and then the daemon plist on macOS. Run
   `seatd doctor`. The daemon writes new token files in the new
   root. Repoint any client configured with the old socket or token paths.

If `SEATD_ROOT` is set, the root is that path and none of this applies. Changing `SEATD_ROOT` does not move an
existing database: it only changes which folder is used.

### Install locations

Programs live in `~/.local/lib/seatd` with links in `~/.local/bin`; units in `~/.config/systemd/user`; agents in
`~/Library/LaunchAgents`.

## Environment variable reference

Daemon settings are read at startup, so change them and restart; the profiles file, `harness-profiles.json`, can
be reloaded with SIGHUP. A blank value counts as unset. Validation is setting-specific: most malformed values stop
the daemon with a message naming the variable, but some (such as `SEATD_ALLOW_UNCAPPED`) simply treat anything
other than the enabling value as off.

Some settings accept a legacy alias, listed under [Legacy aliases](#legacy-aliases). If a setting and its alias are
both set to different values, the daemon refuses to start (the CLI reports `NAME_CONFLICT`, exit 4), naming both.

### Daemon: core

| Variable | Default | Meaning |
|---|---|---|
| `SEATD_ROOT` | see [the root rule](#runtime-filesystem-layout) | Absolute path of the root. Must match the holder's. |
| `HOME` | required | The daemon refuses to start without it. |
| `XDG_STATE_HOME` | | Used by the root rule. |
| `SEATD_MAX_SEATS` | `64` | Most seats running at once, 1 to 256. |
| `SEATD_LOG_LEVEL` | `info` | `info`, `warn` or `error`. |
| `SEATD_ROLES` | none | Comma-separated client roles. Each must match `^[a-z][a-z0-9-]{0,31}$`, be unique, and not be `host`, `seat` or `attach`. Each gets `<role>.token` in the root. |
| `SEATD_TERMINAL_HOLDER` | `on` | `on` keeps PTYs in `seatd-holder`. `off` keeps them in the daemon, so a daemon stop ends every terminal seat. |
| `SEATD_RESUME_AFTER_DRAIN` | `off` | `on` turns on automatic recovery of resumable (with a stored or declared session ID) and wake-enabled declarations that a graceful stop or reboot ended. See [Restart, crash and reboot behavior](#restart-crash-and-reboot-behavior). |
| `SEATD_SCREEN_ENGINE_LIBRARY` | beside `seatd-daemon` | Path to `libseatd_screen.so` / `.dylib`. When set, it is the only place looked. |

### Daemon: launching programs

| Variable | Default | Meaning |
|---|---|---|
| `SEATD_EXEC_POLICY` | `any` | `any`: an authorized caller may run any program on `PATH`, by absolute path, or relative to the requested working folder. `profiles`: only allowlisted provider names resolved in trusted directories, trusted system shell paths, and the local harness. Anything else refuses the start. |
| `SEATD_SEAT_PATH` | the caller's `PATH`, else the daemon's | Overrides the `PATH` of daemon-launched PTY seats, and under `any` the lookup of bare program names (`profiles` resolves executables in trusted directories). A restored declaration otherwise keeps its saved `PATH`. |
| `SEATD_ENV_DENYLIST` | `["LD_*","DYLD_*","BASH_FUNC_*"]` | JSON array of exact names, or prefixes ending in `*`, stripped from the caller's environment of daemon-launched PTY seats. Replaces the default list. |
| `SEATD_ALLOW_UNCAPPED` | off | `1` lets seats start with no scope when `systemd-run` is not installed (Linux). Any other value is off. It does not bypass an unreachable user manager. |
| `SEATD_HARNESS_PROFILES` | none | A JSON array of profiles, applied after the built-ins and before `harness-profiles.json`. Read at start only, and logs a warning while set: prefer the file. |
| `SEATD_LOCAL_HARNESS_BIN` | none | Canonical absolute path of the local-harness executable. Its basename must match the local-harness profile's; with the built-in profiles that is `openclaw`. |
| `SEATD_PROVIDER_BIN_DIR` | none | Under `profiles`, a canonical absolute folder searched first among the trusted directories. Not used under `any`. |

### Daemon: per-seat caps (Linux)

| Variable | Default | Meaning |
|---|---|---|
| `SEATD_SEAT_MEMORY_HIGH` | `4G` | Each seat's `MemoryHigh`. |
| `SEATD_SEAT_MEMORY_MAX` | `6G` | Each seat's `MemoryMax`. |
| `SEATD_SEAT_MEMORY_SWAP_MAX` | `1G` | Each seat's `MemorySwapMax`; `0` is allowed. |
| `SEATD_SEAT_CPU_QUOTA` | `800%` | Each seat's `CPUQuota`. |
| `SEATD_SEAT_TASKS_MAX` | `4096` | Each seat's `TasksMax`. |
| `SEATD_SEAT_OOM_SCORE_ADJUST` | `300` | Each seat's OOM score adjustment (minimum -1000), set through `choom`. |
| `SEATD_SEAT_CPU_WEIGHT` | unset (systemd's 100) | Each seat's `CPUWeight`, 1 to 10000; also the most a spawn may ask for. |
| `SEATD_SEAT_IO_WEIGHT` | unset (systemd's 100) | Each seat's `IOWeight`, 1 to 10000. |
| `SEATD_SCOPE_STOP_ATTEMPTS` | `5` | Attempts to stop a scope. |
| `SEATD_SCOPE_STOP_RETRY_MS` | `2000` | Wait between scope-stop attempts. |
| `SEATD_SURVIVOR_SCAN_TIMEOUT_MS` | `10000` | How long a spawn waits for the scan for seats that outlived a daemon before it is refused. The scan goes on past that, so later spawns join it and are admitted once it answers. The daemon's start waits as long before it reports ready, so keep this below the unit's `TimeoutStartSec` (45 s). |

### Daemon: group ceilings (Linux)

| Variable | Default | Meaning |
|---|---|---|
| `SEATD_GROUP_MEMORY_HIGH_CEILING` | none | Most a group's `MemoryHigh` may be set to. |
| `SEATD_GROUP_MEMORY_MAX_CEILING` | none | Most a group's `MemoryMax` may be set to. |
| `SEATD_GROUP_CPU_QUOTA_CEILING` | none | Most a group's `CPUQuota` may be set to, e.g. `800%`. |
| `SEATD_GROUP_TASKS_MAX_CEILING` | none | Most a group's `TasksMax` may be set to. |
| `SEATD_GROUP_CPU_WEIGHT_CEILING` | `100` | Most a group's `CPUWeight` may be set to. |
| `SEATD_GROUP_IO_WEIGHT_CEILING` | `100` | Most a group's `IOWeight` may be set to. |

### Daemon: screens, delivery and timing

| Variable | Default | Meaning |
|---|---|---|
| `SEATD_SCOPE_STOP_TIMEOUT_SECONDS` | `8` | Grace period when stopping a seat's process group (its scope on Linux, its tracked processes on macOS). |
| `SEATD_SCROLLBACK_LINES` | `10000` | History rows kept per seat (minimum 0). |
| `SEATD_CHECKPOINT_INTERVAL_MS` | `30000` | How often screens are checkpointed to the holder. |
| `SEATD_ACTIVITY_HISTORY_ENTRIES` | `1440` | Activity changes kept per seat. |
| `SEATD_SUBMIT_WAIT_MS` | `2000` | Each wait for the input box to change. |
| `SEATD_SUBMIT_POLL_MS` | `5` | How often the input box is checked. |
| `SEATD_PASTE_CONFIRM_WINDOW_MS` | `180000` | Time to confirm a message in the program's transcript. |
| `SEATD_DIALOG_HOLD_WINDOW_MS` | `20000` | Time a native message the program refused is offered again before it fails. A dialog is waited for without a limit. |
| `SEATD_INPUT_WAIT_WINDOW_MS` | `60000` | Time to recover a missing pipe session. Messages to a known live session keep waiting for its launcher until pickup or withdrawal. |
| `SEATD_DRAFT_WAIT_WINDOW_MS` | `20000` | Time a message waits for text on the screen of a program with no known input box or composer before it fails with nothing typed. Text in a known input is waited for without a limit. |
| `SEATD_WATCHDOG_TIMEOUT_MS` | `15000` | Retry budget for readiness and watchdog notifications (minimum 15000). |

### Holder

| Variable | Default | Meaning |
|---|---|---|
| `SEATD_ROOT` (and the rest of the root rule) | | Must match the daemon's. |
| `SEATD_HOLDER_REPLAY_BYTES` | `1048576` (1 MiB) | Output kept per terminal since its last checkpoint, at most 1 GiB. |

### CLI

| Variable | Meaning |
|---|---|
| `SEATD_ROOT` | The root, below `--root`. |
| `XDG_CONFIG_HOME` | Where `seatd/client.json` is read for a `root`. |
| `SEATD_SEAT_TOKEN` | Token to use instead of `<root>/host.token`. Set inside every seat. |
| `SEATD_ATTACH_TOKEN` | A single-use attach token; `attach` uses it first. |
| `SEATD_ATTACH_PREFIX` | Attach prefix key: `^A`, `C-a` or a raw control character. Default Ctrl-A. |
| `SEATD_ATTACH_SIZE_FILE` | A file containing `COLSxROWS`, `COLS,ROWS` or `COLS ROWS`; a valid file overrides the terminal-reported size. |
| `SEATD_ASCII` | `1` draws ASCII marks instead of Unicode. |
| `NO_COLOR`, `TERM=dumb` | Turn off color under the default `--color auto`. |
| `SEATD_LEGACY_TMUX_BIN` | The `tmux` binary that `seatd legacy` passes through to. Default `tmux`. |
| `SEATD_RELEASE_URL` | The releases base `seatd upgrade` fetches from: `https://`, or plain `http://` from this machine only. Default `https://seatd.torad.ai/releases`; `https://github.com/torad-labs/seatd/releases` has the same files. |
| `COLUMNS`, `LINES` | Fallback terminal size. |

`seatd-web` reads no variables of its own beyond the root rule. The service files pass `SEATD_WEB_ORIGIN` to it as
`--public-origin`.

### Set by the service manager

`NOTIFY_SOCKET`, `WATCHDOG_USEC` and `WATCHDOG_PID` carry readiness and the watchdog. `XDG_RUNTIME_DIR` and
`DBUS_SESSION_BUS_ADDRESS` let `systemd-run --user` reach your user manager. You don't normally set any of them; on
macOS the daemon's plist sets `WATCHDOG_USEC`.

### Set inside every seat

For daemon-launched PTY seats, the daemon controls these identity variables, and a caller can't set or override
them:

| Variable | Value |
|---|---|
| `SEATD_SEAT` | The seat's name. |
| `SEATD_SEAT_TOKEN` | The seat's token, minted at spawn and revoked when the process exits. |
| `SEATD_SEAT_MODEL` | The seat's model, when one was given. |

`PATH` is resolved by the daemon: `SEATD_SEAT_PATH`, then the caller's `PATH`, then the daemon's.

The seat identity is also set under the legacy names `TORAD_SEAT`, `TORAD_SEAT_TOKEN` and `TORAD_SEAT_MODEL`.
`TERM` and `COLORTERM` are overridable defaults: `xterm-256color` and `truecolor` unless the caller sets its own.
A caller's `TERM=dumb`, or an empty `TERM`, is not carried into a seat: it describes the caller's own output, and
the seat's PTY is a full terminal. A program told `dumb` draws no styles, and seatd tells a dim suggestion in the
input box (and, where a profile says its placeholder is dim, the placeholder) from typed text by its styles. A
program that draws them without styles for any other reason, which `NO_COLOR` may cause, cannot have a suggestion
told from a draft. To start a program on a dumb terminal on purpose, make `env TERM=dumb` the start of the seat's
command: the seat's program is then `env`, so no harness profile applies to it, and under
`SEATD_EXEC_POLICY=profiles` `env` has to be allowed.

A seated pipe wrapper (`seatd-pipe`) handles its own environment: it removes inherited seatd authority and identity
variables (`SEATD_*`, `TORAD_FLEET_*`, the legacy seat identity names), then overlays the new seat identity and any
containment variables the daemon supplies.

### Legacy aliases

These older names are still read. Use the current name in new configuration.

| Current name | Legacy alias |
|---|---|
| `SEATD_ROOT` | `TORAD_FLEET_ROOT` |
| `SEATD_MAX_SEATS` | `TORAD_SEATD_MAX_SEATS` |
| `SEATD_LOG_LEVEL` | `TORAD_SEATD_LOG_LEVEL` |
| `SEATD_ROLES` | `TORAD_SEATD_ROLES` |
| `SEATD_HARNESS_PROFILES` | `TORAD_SEATD_HARNESS_PROFILES` |
| `SEATD_LOCAL_HARNESS_BIN` | `TORAD_SEATD_LOCAL_HARNESS_BIN` |
| `SEATD_PROVIDER_BIN_DIR` | `TORAD_SEATD_PROVIDER_BIN_DIR` |
| `SEATD_SEAT_MEMORY_HIGH` | `TORAD_SEAT_MEMORY_HIGH` |
| `SEATD_SEAT_MEMORY_MAX` | `TORAD_SEAT_MEMORY_MAX` |
| `SEATD_SEAT_MEMORY_SWAP_MAX` | `TORAD_SEAT_MEMORY_SWAP_MAX` |
| `SEATD_ALLOW_UNCAPPED` | `TORAD_SEATD_ALLOW_UNCAPPED`, `TORAD_SEATD_ALLOW_UNCAPED` |
| `SEATD_SCREEN_ENGINE_LIBRARY` | `TORAD_SEATD_SCREEN_ENGINE_LIBRARY` |
| `SEATD_HOLDER_REPLAY_BYTES` | `TORAD_SEATD_HOLDER_REPLAY_BYTES` |
| `SEATD_SEAT_TOKEN` | `TORAD_SEAT_TOKEN` |
| `SEATD_ATTACH_TOKEN` | `TORAD_ATTACH_TOKEN` |
| `SEATD_ATTACH_PREFIX` | `TORAD_ATTACH_PREFIX` |
| `SEATD_ATTACH_SIZE_FILE` | `TORAD_ATTACH_SIZE_FILE` |

## Security and permissions model

seatd is a local, single-user daemon. Its design rests on two checks: the socket's permissions decide **who can
reach** the daemon, and a valid token decides **what a connection may do**. A host, role or seat token may launch
programs; an attach token may not.

### Who can reach the daemon

The root folder is created or tightened to `0700` before any socket binds, so only the user the daemon runs as can
reach `seatd.sock`, whatever the socket file's own mode. The socket is never exposed on a network; remote access
goes through SSH or the authenticated web gateway.

Reaching the socket is not enough: every connection must present a valid token in its first frame, within 5
seconds, and at most 32 connections may be unauthenticated at once. An unknown token is refused with
`PRINCIPAL_DENIED`.

### Tokens and what each may do

| Principal | Token | May |
|---|---|---|
| host | `<root>/host.token`, rewritten at every daemon start | Everything. |
| role | `<root>/<role>.token`, for each name in `SEATD_ROLES` | Everything the host may. Use a role to give a client its own token. |
| seat | `SEATD_SEAT_TOKEN` in the seat's environment, minted at spawn and revoked at exit | Everything the host may, **on any seat**. Like tmux, one seat can drive the others. |
| attach | single-use, minted on request | Only `attach`, `readScreen`, `write`, `resize`, `watch`, `watchResize` and `activityHistory`, and only on **its own seat**. |

A seat's token is minted by its own daemon. A command a seat sends to another root (`--root`) reaches a daemon that
does not know that token, so the command connects with that root's own `host.token` instead. That happens only for a
live seat: the root the command finds without `--root` is another one, and its daemon takes the seat's token. A
token no daemon knows is refused on every root.

The same holds for the programs under a root (`seatd run`, `inspect`, `choose`, `reconcile` and the rest): the host
and a seat may drive every run. `seatd inspect` names the seat and episode that started a run (`startedBy`) and
each seat that stopped, answered or changed it (`seatActions`: the request, the seat and episode, how often, and
when first and last). It is a record only. What the host or a role did is not in it. A role's token sent without `--role` lists runs, stops them and starts a plain command, and nothing
else.

A seat a program itself started (a terminal a run opened, the plain command of `seatd run -- argv` included) drives
the runs it starts itself. On every other run, the one that started it too, it lists, stops and starts a plain
command as before, and is told whose run it is when it asks for more. So an agent a run seated does not answer that
run's own decisions or supply its receipts by asking. This is a convention between a program and its seats, not
confinement: such a seat runs as the daemon's user. Only a child a program confined or managed is refused at the
socket whatever credential it presents.

An attach token must be presented within 60 seconds and works once. At most 2 may be outstanding per seat, 64 in
all, and minting is rate-limited.

Seats run as the same Unix user as the daemon, so seatd doesn't promise that a seat can't act as the host. What it
guarantees is that seatd's own authority isn't handed to seats by accident; see below.

### What gets run

- **Argv, never shell source.** A launch is a program and an argument vector, passed as is. seatd never evaluates a
  command string, never interprets an argument as shell text, and never loads runtime code. A NUL in the program is
  refused. To run a pipeline, launch a shell and pass it the script as an argument, for example
  `seat -- sh -c 'make 2>&1 | tee build.log'`, which makes the shell's role explicit.
- **Exec policy.** By default (`SEATD_EXEC_POLICY=any`) an authorized caller may run any program: on `PATH`, by
  absolute path, or relative to the requested working folder. No profile is needed, and a program with no
  profile gets a plain terminal. `SEATD_EXEC_POLICY=profiles` opts into an allowlist: allowlisted provider names (from the
  [harness profiles](harness-profiles.md)) resolved in trusted directories, trusted system shell paths, and the
  local harness.
- **Arguments can be seen.** Other local processes can read a process's arguments. Don't pass secrets in `--env` or
  argv on a shared machine.

### What a seat's environment holds

This section is about seats the daemon launches in a PTY. A seated pipe wrapper manages its own caller's
environment: it removes inherited seatd authority and identity variables, then overlays the new seat identity and
any containment variables the daemon supplies.

A PTY seat starts from its caller's environment. The daemon sets the seat identity and the resolved `PATH` itself;
`TERM` and `COLORTERM` are overridable defaults, except a `TERM` of `dumb` or empty. It strips from the caller's
environment:

- **The denylist** (PTY seats only; it doesn't apply to pipe wrappers), by default every variable beginning with `LD_`, `DYLD_` or `BASH_FUNC_`, which could inject code
  into the program or its shell. `SEATD_ENV_DENYLIST` replaces this list.
- **seatd's own authority, always**: every `SEATD_*` and `TORAD_FLEET_*` variable, including `SEATD_ROOT` and
  `TORAD_FLEET_ROOT`. Changing the denylist can't let them through, so the daemon's root and settings never reach a
  seat from a caller.
- **Seat identity, always**: `SEATD_SEAT`, `SEATD_SEAT_TOKEN`, `SEATD_SEAT_MODEL` and their legacy names
  `TORAD_SEAT`, `TORAD_SEAT_TOKEN`, `TORAD_SEAT_MODEL`. The daemon sets these itself.
- **The service manager's variables** that the platform recognizes, such as `NOTIFY_SOCKET`, `WATCHDOG_*`, `INVOCATION_ID`, `JOURNAL_STREAM` and
  `LISTEN_*`.
- **A calling agent session's own identity**, such as `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID` and `ANTHROPIC_MODEL`,
  so a seat started from inside an agent session doesn't inherit that session.
- Malformed entries: an empty name, or a name containing `=` or NUL.

For capped seats, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` come from the daemon, not the caller.

### Protocol limits

Frames are a 4-byte big-endian length followed by JSON:

| Limit | Value |
|---|---|
| Frame body | 256 KiB |
| JSON nesting depth | 64 |
| JSON nodes per frame | 100,000 |
| Time to finish a partial frame | 5 seconds |
| Authenticated idle connection, excluding streams | 300 seconds, re-armed by traffic either way |
| Inbound buffer | 2 MiB total, 256 KiB of it reserved for authenticated peers |
| Outbound buffer | 4 MiB per connection |
| Queued verb frames | 256 per connection |

Input that contains the bracketed-paste end marker (`ESC [ 201 ~`) is refused by message submission and turn entry,
and by `seatd type --paste`, so pasted text can't break out of a paste and be read as typed keys.

### Files

The root is `0700`, which keeps everything inside it private to the daemon's user. Token files are written through
`0600` temporary files and renamed into place. Other objects inside the root, such as the socket and the database,
need not themselves be `0600`; the root's mode is what protects them.

## Uninstalling

Stop and remove the services, then remove the files. The root, with its database, stays until you remove it too.

Linux. First disable each optional unit you installed, then the daemon and the holder:

```sh
systemctl --user disable --now seatd-web            # if installed
systemctl --user disable --now seatd-agy-mirror     # if installed
systemctl --user disable --now seatd seatd-holder
```

Then delete `~/.local/lib/seatd`, the links in `~/.local/bin` (`seat`, `seatd`, `seatd-attach`, `seatd-send`,
`seatd-pipe`, `seatd-web`), and the seatd units in `~/.config/systemd/user`, and run
`systemctl --user daemon-reload`.

macOS. First unload the optional agents you installed, then the daemon and the holder:

```sh
launchctl bootout gui/$(id -u)/ai.torad.seatd-web         # if installed
launchctl bootout gui/$(id -u)/ai.torad.seatd
launchctl bootout gui/$(id -u)/ai.torad.seatd-holder
```

Then delete `~/.local/lib/seatd`, the links in `~/.local/bin`, and the `ai.torad.seatd*.plist` files in
`~/Library/LaunchAgents`. Afterwards `launchctl list | grep ai.torad.seatd` prints nothing.

See also: [Troubleshooting](../wiki/Troubleshooting.md), [FAQ](../wiki/FAQ.md),
[architecture.md](architecture.md).

### Keeping an existing workflow coordinator during a staged rollout

If a separate legacy workflows service still owns this root, start only the feature daemon with
`seatd-daemon --external-workflows`. It leaves the workflow database and lease alone. Keep the
matching legacy workflows client and service together. Session commands stay available and the
terminal holder can keep running. New program commands require the bundled coordinator. Remove
the flag when the old service has drained and relinquished its lease. The normal upgrade still
checks for active legacy runs before changing the installation.
