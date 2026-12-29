# Troubleshooting

## Locate the failure first

| Symptom | First evidence | Avoid |
| --- | --- | --- |
| Build fails before a run exists | Check imports, source, spec and the version of the packaged client. | Restarting a daemon cannot fix a local type or contract mismatch. |
| Inspection fails or the writer is busy | Compare the root, daemon version and credentials with [Operations](Operations.md). | Never remove a lease or initialize over an existing database. |
| A worker did not start | Inspect the run, launcher stderr, registration and catalog. Compare [the managed lab](Managed-Lab.md). | Do not substitute a terminal for a missing scoped launcher. |
| Worker accepted input but the run waits | Match the application receipt to the original request; check required observations and policy menus. | Transport acceptance is not completion. |
| A reply was lost | Look up the original run and operation in the destination ledger. [Recover with evidence](First-Run.md). | Do not issue a fresh ID to force a retry. |
| A finished item still occupies a slot | Inspect retirement and quarantine in [Concurrency](Concurrency.md). | Do not stop a shared provider to evict one client. |
| Screen missing | Check whether the program is a pipe seat. Inspect its stream instead. | A pipe seat has no terminal to attach to. |

## Diagnose the terminal service

Start with **`seatd doctor`**. It checks the local installation and service connections and, under every failed one, prints the next step. Then
look at the daemon's log:

| Platform | Daemon log | Holder log |
|---|---|---|
| Linux | `journalctl --user -u seatd` (`-f` to follow) | `journalctl --user -u seatd-holder` |
| macOS | `daemon.log` (previous start: `daemon.log.1`) | `holder.log` |

`seatd doctor` shows the CLI's socket root. On macOS the shipped launchd jobs write logs under their explicit
`SEATD_ROOT`, or under `~/.local/state/seatd` if it is unset; that directory can differ from the discovered socket
root (for example with a legacy `~/.torad` or `XDG_STATE_HOME`). Log lines are JSON objects, one per line.

**Contents:** [`seatd doctor` checks](#seatd-doctor-checks) · [Can't reach the daemon](#cant-reach-the-daemon) ·
[CLI and daemon use different roots](#cli-and-daemon-use-different-roots) · [Holder problems](#holder-problems) ·
[Seats won't start](#seats-wont-start) · [Exec policy refusals](#exec-policy-refusals) ·
[Environment surprises](#environment-surprises) · [Attach and keys](#attach-and-keys) · [macOS](#macos) ·
[After reboot or restart](#after-a-reboot-or-restart) · [Messaging](#messaging)

---

## `seatd doctor` checks

```
✓ socket        /home/you/.local/state/seatd/seatd.sock
✓ token         /home/you/.local/state/seatd/host.token
✗ hello         PRINCIPAL_DENIED: invalid or missing token
    → check that the socket belongs to a seatd daemon, and read its log
○ capabilities  needs the hello
✓ profiles      …
✓ holder        /home/you/.local/state/seatd/holder.sock
✓ systemd       user manager at …
○ build         needs the hello
✗ 1 of 8 checks failed
```

A check that depends on a failed one is **skipped** (`○`), not failed: fix the first ✗. Exit code is 0 when all pass,
4 otherwise. A `seatd-pipe` installed beside `seatd` adds its agent check lines after these and counts them in the last
line. `seatd --json doctor` puts the checks at `.result.checks[]`; each has `name`, `status`, and
`detail`. A failed check makes the envelope `ok:false` with `error:"DOCTOR_FAILED"` (and exit 4).

| Check | What it verifies | When it fails, it means | Fix |
|---|---|---|---|
| `socket` | The root can be found and `<root>/seatd.sock` exists and is a socket. | `no socket at …; is the daemon running?`: the daemon isn't running, or it runs on a different root. `… exists but is not a socket`: a stray file. A root error (e.g. `NO_ROOT`, a relative `SEATD_ROOT`, an unreadable `client.json`) also lands here. | Start the daemon, or point the CLI at its root (`--root`, `SEATD_ROOT`). See [different roots](#cli-and-daemon-use-different-roots). |
| `token` | The credential the CLI would use exists and is readable. It names the source (`$SEATD_SEAT_TOKEN` or the `host.token` path), never the token. | `no host token at …`: the daemon hasn't written one there (not running, or another root). Unreadable: you're a different user. Both `SEATD_SEAT_TOKEN` and `TORAD_SEAT_TOKEN` set differently: conflict. | Run as the daemon's user, or set `SEATD_SEAT_TOKEN`. Unset the conflicting variable. |
| `hello` | Connects and authenticates with protocol 1. | `PRINCIPAL_DENIED`: the token is stale or belongs to another daemon. (A live seat that names another root with `--root` is not refused: its command uses that root's `host.token`.) `host.token` is rewritten at every daemon start; a surviving seat keeps its seat token through takeover, but a token copied from an ended seat no longer works. A transport error: the socket is dead or not seatd's. `a daemon that is not seatd answers on this root's socket, …`: another program holds this root's socket, often an older daemon in a root such as `~/.torad` that the CLI picks because a `host.token` is there. | Re-run; if a stale `SEATD_SEAT_TOKEN` is exported in your shell, unset it. Check the daemon log. For a daemon that is not seatd: give seatd a root of its own (`SEATD_ROOT`, set alike for the services and your shell), or retire that program, then install or start the seatd service ([deployment.md](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md)). A seatd daemon started on that root refuses to start. `PROTOCOL: unsupported protocol version: N`: the CLI and the daemon come from different releases; install both from the same one. |
| `capabilities` | The daemon advertises every capability this CLI needs. | `missing …`: the daemon is older than the CLI. | Restart the daemon on the new build (`systemctl --user restart seatd`, or `launchctl kickstart -k gui/$(id -u)/ai.torad.seatd`). |
| `profiles` | `harness-profiles.json` (and `SEATD_HARNESS_PROFILES`) would load. Asks the daemon when possible; otherwise reads them locally and says `read here: no daemon answered`. | The file is invalid JSON or a field is wrong; the detail names it. | Fix the file, then reload: `systemctl --user reload seatd` or `launchctl kill SIGHUP gui/$(id -u)/ai.torad.seatd`. A missing file is fine. |
| `holder` | The terminal holder answers at `<root>/holder.sock`. | `no holder at …`: it fails when no daemon answers either. With a daemon answering it only warns: that daemon runs without a holder, and its seats end when it stops. | Start the holder before the daemon (`systemctl --user enable --now seatd-holder`, or bootstrap `ai.torad.seatd-holder`). Where `doctor` says its service is not installed, install it first ([deployment.md](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md)). |
| `systemd` | On Linux, this shell reaches the user's systemd, which every seat's scope is started through. A Mac needs none. | It only warns: `systemd-run is not installed` (seats cannot be capped), or this shell cannot reach the user's systemd. The daemon starts scopes from its own environment, so this matters only if `seatd start` fails. | Run from a login session, or see [deployment.md](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md#reaching-the-users-systemd). |
| `build` | The daemon that answers is this `seatd`'s own build. Skipped without a hello. | A warning names both builds: the daemon still runs an older install. A holder of another build is only noted: it is kept across daemon upgrades by design. | Restart the daemon on the new build, as its step says. |

`doctor` doesn't spawn a test seat. `seatd version` shows the CLI build and the daemon's protocol and capabilities
(or why it's unreachable).

## Can't reach the daemon

**Symptom:** a command that connects exits 4 with `NO_ROOT`, `NO_TOKEN`, or `UNREACHABLE`, depending on where setup
failed (`seatd attach` exits 1 on setup failure). Start with the `socket`, `token`, and `hello` lines from
`seatd doctor`.

| Cause | Fix |
|---|---|
| The daemon isn't running. | Linux: `systemctl --user status seatd`, then `systemctl --user enable --now seatd-holder seatd`. macOS: `launchctl print gui/$(id -u)/ai.torad.seatd`; bootstrap it if missing (see [Quickstart](Quickstart.md)). If `doctor` says the seatd service is not installed, install the units or launch agents first ([deployment.md](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md)). When `doctor` cannot ask the service manager (no user bus, no `systemctl`, no `HOME`), it prints the start commands as before. |
| It's crash-looping. | Read the log. Common startup refusals are below. |
| The daemon and CLI use different roots. | See [next section](#cli-and-daemon-use-different-roots). |
| You're a different Unix user (or `sudo`). | The root is mode 0700 and tokens are 0600: only the daemon's user can connect. Run as that user. |
| Logged out on Linux and the user manager stopped. | `loginctl enable-linger "$USER"` keeps user services running without a session. |

**Daemon refuses to start**: the log says why, naming the variable. Common ones:

| Log says | Fix |
|---|---|
| `HOME is not set` | The service needs `HOME`. |
| A variable is malformed (e.g. `SEATD_MAX_SEATS`) | Fix the value in the drop-in (`systemctl --user edit seatd`) or plist. |
| Both names of one setting set differently | Some settings have legacy names, such as `TORAD_FLEET_ROOT` for `SEATD_ROOT`. If both names for a supported alias are set differently, remove the conflict. |
| It can't open the screen library | `libseatd_screen.so` (`.dylib` on macOS) must sit beside `seatd-daemon` in `~/.local/lib/seatd/`, or `SEATD_SCREEN_ENGINE_LIBRARY` must name it. Reinstall both together. |
| A bad `harness-profiles.json` | At start, a bad file refuses the start, naming the file and the profile. Fix or move it. (On reload, a bad file is ignored and the last good profiles stay.) |
| The socket path is too long | Socket paths are limited to 107 bytes (Linux) / 103 (macOS). Use a shorter root. |
| `a live program that is not seatd answers at …/seatd.sock` | Another program holds this root's socket. The daemon removed nothing and left the root folder as it was; seatd's holder, if it started on this root, did not, since it makes the folder owner-only and writes its own socket and token there. The daemon exits 73 on Linux, which `seatd.service` does not restart, and 0 under its launchd agent, so it stays stopped rather than looping. Give seatd a root of its own (`SEATD_ROOT`, alike for both services and your shell), retiring that program too if you like, as [Replacing an older daemon](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md#replacing-an-older-daemon) shows; then start the services again. |
| `seatd-holder.service is not running` (Linux) / `ai.torad.seatd-holder is not loaded` (macOS) | See [Holder problems](#holder-problems). |

## CLI and daemon use different roots

**Symptom:** the daemon is running, but `seatd doctor` says `no socket at …` or `no host token at …`, at a path that
isn't where the daemon is.

Both find the root with the same rule, first match wins: `--root` (CLI only) → `SEATD_ROOT` or `TORAD_FLEET_ROOT`
→ `root` in `$XDG_CONFIG_HOME/seatd/client.json` (CLI only; default `~/.config/seatd/client.json`) → legacy
`~/.torad` if its `host.token` exists → absolute `$XDG_STATE_HOME/seatd` → `~/.local/state/seatd`.

| Cause | Fix |
|---|---|
| **Two environments.** Your shell exports `XDG_STATE_HOME` but the systemd user manager doesn't, so the daemon uses `~/.local/state/seatd` while the CLI looks in `$XDG_STATE_HOME/seatd`. | Set `XDG_STATE_HOME` where the user manager reads it too (a file in `~/.config/environment.d/`), or set `SEATD_ROOT` in both the service and your shell. |
| `SEATD_ROOT` set in your shell but not the service (or vice versa). | Set it identically in both, or put `{"root": "/absolute/path"}` in `~/.config/seatd/client.json` for the CLI. |
| `SEATD_ROOT` set for the daemon but not the holder. | **The daemon and the holder must use the same root.** Put it in both units' drop-ins (or both plists). |
| A leftover `~/.torad/host.token` from an older install. | That folder wins over the default. Keep the legacy root, or follow the "Moving off the legacy root" procedure in [Deployment](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md), which stops both services and preserves the database and any WAL sidecars. Changing `SEATD_ROOT` alone does not move an existing database. |
| A relative path in `SEATD_ROOT`. | It must be absolute; the CLI reports `NO_ROOT`. |

One daemon runs per root. A second daemon on the same root refuses to start.

## Holder problems

Terminal seats have a PTY and a parsed screen. With the default separate holder running, its PTYs survive a daemon restart or crash; with the holder disabled, a daemon stop ends its directly owned PTYs. Restarting the holder ends the PTYs it owns. Pipe seats have no PTY or screen: their launchers keep the processes running and can re-register them if the daemon admits them. The daemon talks to the holder over `<root>/holder.sock`.

| Symptom | Cause | Fix |
|---|---|---|
| Daemon exits saying `seatd-holder.service is not running` (or `ai.torad.seatd-holder is not loaded`). | A daemon run by systemd/launchd never starts a holder itself; it waits 10 s for one, then exits. | Linux: `systemctl --user enable --now seatd-holder`. macOS: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd-holder.plist`. Check their roots match. |
| A daemon you run by hand starts a holder on its own. | Expected: an unmanaged daemon that finds no holder starts one, detached. | Nothing to fix. Stop it as any process when you're done. |
| Every seat ended at once. | The holder restarted or crashed. Restarting the **holder** ends the PTYs it owns; restarting the **daemon** (with the default holder running) ends none. | Use `seatd start NAME` for selected plain programs and `seatd resume NAME` for conversations. Use `seatd recover` only to start all non-live declarations fresh; it exits 4 if any row fails. Look at the holder log for why it stopped. |
| A new holder build "didn't take effect". | Reinstalling the holder binary does nothing until the holder restarts, which ends every PTY seat it holds. | Restart it when you're ready to lose running seats: `systemctl --user restart seatd-holder` / `launchctl kickstart -k gui/$(id -u)/ai.torad.seatd-holder`. |
| You want PTYs inside the daemon (no holder). | | `SEATD_TERMINAL_HOLDER=off`. Then a daemon stop ends the PTYs it owns. |

## Seats won't start

| Symptom | Cause | Fix |
|---|---|---|
| `systemd-run unavailable; refusing uncapped seat spawn` | Linux without a usable `systemd-run --user` (containers, minimal systems). | Run a systemd user session, or set `SEATD_ALLOW_UNCAPPED=1` on the daemon to run seats without caps (logged as a security warning). |
| `systemd-run --user cannot reach the user's systemd: XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS …` | The daemon's environment can't find the user manager. | Run the daemon as a systemd user service (it gets both), or set `XDG_RUNTIME_DIR=/run/user/$(id -u)`. |
| `BACKEND_DENIED` about capacity | `SEATD_MAX_SEATS` (default 64) seats already run. | Stop some, or raise `SEATD_MAX_SEATS` (max 256) and restart the daemon. |
| `BACKEND_DENIED` about a cap above a ceiling | A spawn's `limits` or a `groupSet` asked more than the operator allows. | Ask for less, or raise `SEATD_GROUP_*_CEILING` / the per-seat caps. |
| `SPAWN_FAILED: seat already spawned: NAME` | A seat by that name is running. | Use another name, or `seatd stop NAME` first. |
| `start` refuses a new name | A new declaration needs both `--provider` and `--work-dir`. | Pass both, or use `seat`, which fills them in. |
| `DECLARATION_EXISTS` | `declare --if-absent` found the name taken. | Expected: pick another name or use the existing seat. |
| Seat exits at once | The program itself failed. | `seatd status NAME` (exit code, signal), and `seatd capture NAME` if it was kept. For a one-off spawn, set `"remainOnExit": true` to keep its screen. |
| Seat waits forever on a macOS privacy prompt | See [macOS](#macos). | |

### Why a session has no seat

The daemon's log answers it. A refused or failed spawn that explains a missing seat writes one warning,
`a spawn was refused`, with the `kind` (`capacityExhausted`, `providerUntrusted`, `capAboveCeiling`, `capNotHeld`,
`nameRefused`, `shuttingDown`, `launchFailed`, and `adoptInUse`, `adoptNoScope` or `adoptKilled` for a pipe launcher's
registration refused), the `requester`, and for `capacityExhausted` the `occupancy` as `N/M`. `launchFailed` is a seat
admitted but not started in it: the program could not be started, its launcher never reported, or the launcher had
already run it without a seat because seatd admitted it after 5000 ms. `adoptKilled` is a launcher whose seat was killed
while it switched its program: the program it started is ended, and the launcher ends with it. A name or label already in
use, which the caller is told of, and a malformed request write no line. The same requester and kind write no second
line for 60 seconds; `spawns were refused and their lines held back` then says how many it held back. A line holds no
command, argument, environment, folder or message.

A `seatd-pipe` launcher that runs its program without a seat says so once on its own error output, for example
`seatd-pipe: seatd is not reachable (...); the program runs without a seat`, and the program runs all the same. It
names the reason: seatd refused the seat or the request for it failed (with the reason given), seatd did not admit it
within 5000 ms, seatd could not be reached, or an older seatd runs no pipe seats. A launcher
that could not reach seatd leaves no line in the daemon's log, since the daemon never heard of it.

## Exec policy refusals

By default (`SEATD_EXEC_POLICY=any`) seatd runs any program the caller names: a name on `PATH`, an absolute path, or a
path relative to the requested working directory. Refusals look like `SPAWN_FAILED` with a reason
`provider <class>: <program>`:

| Reason | Cause | Fix |
|---|---|---|
| `provider not-resolvable: foo` | No executable `foo` on the seat's `PATH`, at that path, or relative to the working directory. | Use an absolute path, fix the working directory, or fix `PATH` (see [environment](#environment-surprises)). Note: `seat shell` runs an executable literally named `shell`. |
| `provider not-allowlisted: foo` | The operator set `SEATD_EXEC_POLICY=profiles`. | Under `profiles`, launch an allowlisted bare executable name (a [harness profile](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md)'s executable name) installed in a trusted directory (or `SEATD_PROVIDER_BIN_DIR`). A terminal alias or arbitrary program path is not enough. Trusted system shell paths and the configured local harness are separate exceptions. Or have the operator use the default policy `any`. |
| `provider login-shell: …` | Under `profiles`, a would-be agent resolves to a login shell. | Use the trusted system shell path (e.g. `/bin/bash`) for a shell seat. |

Arguments are always argv. A command string is never run through a shell, so `seat "make test"` looks for a program
literally named `make test`. Write `seat make test`, or `seat sh -c 'make test && make lint'` if you want a shell.

## Environment surprises

Seats don't inherit everything. On purpose:

| What you saw | Why | What to do |
|---|---|---|
| `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_*` or exported bash functions are missing in the seat. | The default denylist strips `LD_*`, `DYLD_*` and `BASH_FUNC_*`. | Set `SEATD_ENV_DENYLIST` on the daemon to a JSON array of exact names or `prefix*` patterns (it **replaces** the default), e.g. `["DYLD_*","BASH_FUNC_*"]`. |
| Every `SEATD_*` variable (e.g. `SEATD_ROOT`) is missing in the seat. | seatd's own configuration never reaches a seat, whatever the denylist says. The seat gets its own `SEATD_SEAT` and `SEATD_SEAT_TOKEN` instead. | A seat finds the daemon through its token and the default root. If you use a custom root, put it in `~/.config/seatd/client.json`. |
| `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `ANTHROPIC_MODEL` and similar are missing. | A harness session's own identity variables are stripped so a seat started from inside an agent doesn't think it *is* that agent. | Pass a model with `--model`. |
| `NOTIFY_SOCKET`, `WATCHDOG_*`, `INVOCATION_ID`, `JOURNAL_STREAM` are missing. | Service-manager variables belong to the daemon, not its seats. | Expected. |
| A declared seat lost `HOME`/`PATH`/`CLAUDE_CONFIG_DIR` you set earlier. | `start` (or `declare`) without `--env` forwards your whole current environment, which overwrites stored values. | Always pass the variables you care about with `--env`; with at least one `--env`, only those are forwarded. |
| The seat can't find `claude` (or another program). | A seat uses its caller's `PATH`. A seat started with no caller `PATH` (e.g. by `recover` or under launchd) gets the daemon's. | Pass `--env "PATH=$PATH"` when declaring, or set `SEATD_SEAT_PATH` on the daemon to one PATH for every seat. |
| `TERM` is `xterm-256color`. | Seats get `TERM=xterm-256color` and `COLORTERM=truecolor` unless set. | Pass `--env TERM=…`. |

## Attach and keys

| Symptom | Cause | Fix |
|---|---|---|
| Ctrl-C doesn't detach. | Ctrl-C goes to the program, as in any terminal. | Detach with **Ctrl-A, then d**. |
| Ctrl-A doesn't reach the program (e.g. shell "beginning of line"). | It's the prefix. | Press Ctrl-A twice, or change the prefix: `export SEATD_ATTACH_PREFIX=C-b` (also accepts `^B` or a raw control character). An invalid value falls back to Ctrl-A. |
| You use tmux inside a seat, or a seat inside tmux. | Both prefixes compete. | Give them different prefixes; e.g. `SEATD_ATTACH_PREFIX=C-g seatd attach NAME`. `C-` notation accepts letters only; anything else falls back to Ctrl-A. |
| `Ctrl-A [` does nothing. | Copy mode isn't available in `--read-only` viewers, or when the prefix is Escape. | Use an interactive attach and a non-Escape prefix. |
| Can't select text with the mouse. | The program asked for mouse reports, so drags go to it. | Ctrl-A `[` freezes the view and gives the mouse to your terminal; Ctrl-A `]` returns. Many terminals also select with Shift-drag. |
| The program's window changed size. | The latest interactive attach (or `resize`) makes the program fit that window. | Attach with `--read-only` to watch without resizing. |
| `attach` refuses `--json`. | Interactive commands (`attach`, `start --attach`, `workspace attach`, `top`) have no JSON mode. | Use `readScreen`/`capture` for machine reads. |
| `seatd-attach` rejects `--read-only` or `--root`. | `seatd-attach` is the older, narrower attach command. | Use `seatd attach`. |
| The size is wrong over a link that can't report terminal size. | | Set `SEATD_ATTACH_SIZE_FILE` to a file containing e.g. `120x40`. |

## macOS

| Symptom | Cause | Fix |
|---|---|---|
| `Bootstrap failed: 5: Input/output error` | You bootstrapped while the old job was still stopping. | Wait until `launchctl print gui/$(id -u)/ai.torad.seatd` fails, then bootstrap again. |
| A setting you added to the plist has no effect. | launchd reads a plist only when bootstrapped. | `launchctl bootout gui/$(id -u)/ai.torad.seatd`; wait until `launchctl print` fails; `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd.plist`. Doing this to the **holder** job ends every PTY seat. |
| Seats can't find `claude`, `bun`, Homebrew tools. | launchd gives jobs `PATH=/usr/bin:/bin:/usr/sbin:/sbin`; seats started without a caller PATH get it. | Add `<key>SEATD_SEAT_PATH</key><string>/Users/you/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>` to the daemon plist's `EnvironmentVariables` and re-bootstrap it. |
| A seat hangs on its first file access. | macOS privacy (TCC): reads of `~/Documents`, `~/Desktop`, `~/Downloads` or removable disks are asked about as `seatd-holder`, and wait until someone answers at the screen. | Keep seat folders, their `PATH` and their shell startup files out of those folders; or give `~/.local/lib/seatd/seatd` (which `seatd-holder` links to) Full Disk Access (System Settings → Privacy & Security). The grant holds for one build; repeat after upgrading `seatd`. |
| "cannot be opened because the developer cannot be verified" | A browser-downloaded release archive is quarantined. | `xattr -dr com.apple.quarantine /path/to/unpacked-folder` |
| Job keeps restarting; `daemon.log` says the program is missing. | The plist points at `~/.local/lib/seatd/seatd-daemon` and it isn't there. | Install the programs there. launchd relaunches subject to its two-second launch throttle. |
| `groupSet` or spawn `limits` refused. | macOS has no process grouping for caps; usage is measured only. | Expected. Leave `SEATD_ALLOW_UNCAPPED` unset. |
| Seats stop when you log out. | macOS: launchd agents live in the login session and there is no lingering. (On Linux, shutdown recovery applies if the user manager stops; lingering keeps it running.) | Stay logged in (automatic login requires FileVault off), or accept it. |
| Seats freeze when the lid closes. | Sleep stops every seat's clock. | `sudo pmset -a sleep 0`, or Energy settings. |

## After a reboot or restart

| Symptom | Cause | Fix |
|---|---|---|
| A Claude/Codex seat didn't come back after a reboot, but plain programs did. | Eligible plain programs restart fresh. Automatic recovery of resumable or wake-enabled declarations is off by default. With it on, a resumable seat needs a stored or declared session ID; a wake-only seat starts fresh. To bring one seat back manually, use `seatd resume NAME` for a resumable conversation or `seatd start NAME` for a fresh launch. `seatd recover` attempts fresh starts of all non-live declarations. With the default off, the skipped seats' pending restoration is cancelled (resuming spends model quota nobody asked for); the daemon log names them. | Run `seatd resume NAME` for this seat. Turning the setting on afterwards does not revive it. Enable `SEATD_RESUME_AFTER_DRAIN=on` before future recoveries if they should resume conversations automatically. |
| A seat stayed stopped after reboot. | Seats stopped by hand, never started, failed launches and programs that finished on their own are not restored. | `seatd start NAME`. |
| Every PTY seat is stopped after a holder crash. | A holder crash ends the PTYs it owns; nothing resumes on its own. | Use `seatd start NAME` for selected plain programs and `seatd resume NAME` for conversations. Use `seatd recover` only to start all non-live declarations fresh (including ones you left stopped on purpose); it exits 4 if any row fails. |
| `seatd resume` refused with `SPAWN_FAILED … already held by live process <pid>`. | `resume` knew the session ID and the provider's session registry shows a live process holding it (another terminal, another seat). This is a point-in-time check; `restart` doesn't make it. | Close the other one, or `resume --session` a different conversation. |
| `restart` started a fresh conversation. | The program has no profile with resume arguments, and no `--session` was given. | Configure a profile with a resume template first. Use `restart --session ID` only for a provider that supports resuming; otherwise it is refused before the seat is stopped. |

## Messaging

| Symptom | Cause | Fix |
|---|---|---|
| `sendMessage` exited 0 but nothing arrived. | Without `--wait`, 0 means accepted or deduplicated, not delivered. | `seatd deliveryStatus ID`, or use `--wait`. |
| `sendMessage --wait` exited 5 (or 4). | 5: failed or not confirmed in time (it may still be moving). 4: the connection or request failed. | Check `deliveryStatus` before sending again; it may still land. Use `--idempotency-key` so a retry can't duplicate. |
| `inbox send` fails with a missing-inbox error (exit 4). | The seat isn't live, or its program's profile describes no input box. | Use `sendMessage` or `type` for that seat. `seatd resolve --seat NAME` shows whether it has an inbox. |
| Text with `ESC[201~` is refused. | The paste-end marker can't appear inside a paste; it would end the paste early. | Remove it from the text. |
| `seatd-send` uses the host token even inside a seat. | Direct `seatd-send` reads `host.token`; `seatd-send --inbox` uses the target's inbox socket. | Use `seatd type` or `seatd sendMessage` to authenticate with the caller seat's token. |

Still stuck? Collect `seatd --json doctor`, `seatd --json version`, and the last lines of the daemon and holder logs
(with tokens and personal paths removed) and open an issue.
