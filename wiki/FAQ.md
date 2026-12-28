# FAQ

## Choosing a runtime

### When should I use a program instead of a script?

Use a script for a simple pipeline. Use a program when the next action needs evidence, several readers need the history or a restart must not cause a blind retry. [Dispatch](Dispatch.md) shows the difference with two ordinary commands.

### Does a program need a seat or an agent?

No. Build, check, simulate and replay files locally. An offline caller can run a checker directly. A managed endpoint uses the daemon and a registered execution path. A terminal or pipe seat is a way to supervise a process, not a requirement for every decision.

### Can a program start other Seatd programs?

A managed parent can accept a verified child plan on an extension port. That child can have ports of its own within the declared bounds. A reusable fragment instead becomes part of one plan. Neither arrangement schedules machines automatically. See [design recipes](Patterns.md).

### Is Seatd limited to CLI tools or discrete-token RL rollouts?

No. Seatd's Layer-1 kernel (`@seatd/program`) is completely domain-agnostic, and `@seatd/gym` and `@seatd/signals` are open Layer-2 libraries built on top of it. A Seatd program can drive resident GPU trainers (`cap.service`), continuous 50 Hz audio/video/latent distillation stages, sealed benchmark evaluations, conversational agents, custom `@seatd/pipe-adapter` protocols and OS-confined sandboxes in one unified lifecycle. When a stage uses continuous latents or external artifacts rather than discrete `NativeSpan` tokens, keep the whole multi-stage pipeline inside Seatd: use `"outcome"` exports plus typed receipt artifact digests immediately, or extend Layer-2 export schemas directly in `@seatd/signals` rather than wrapping Seatd in an outer Python glue loop. See [Extending Seatd](Extending-Seatd.md) and the [developer guide](https://github.com/torad-labs/seatd/blob/main/docs/development.md).

### Does replay run my commands a second time?

No. Replay recomputes decisions from recorded inputs. It does not reconstruct a missing external receipt. [Investigate a lost reply](First-Run.md).

### Is a verified plan safe to run from anyone?

Verification checks declarations against an objective. Build-time code and native executables still require trust. An ephemeral home is not confinement. See the [Wasm boundary](Portability.md).

## General

### What is a "seat"?

One long-lived program running in its own PTY, managed by seatd: an agent CLI, a dev server, a shell, anything.
seatd keeps a live model of its screen, its process facts, and (for declared seats) a durable record of how to start
it again. A *pipe seat* is the exception: it keeps its caller's stdin/stdout and has no screen (see [Desktop Pipe
Seats](Desktop-Pipe-Seats.md)).

### Is seatd a tmux replacement?

For running long-lived programs, yes: detach/attach, send keys, capture the screen, layouts of several seats
(workspaces). It doesn't try to be a full terminal multiplexer with status lines, hooks and per-pane key bindings. See
[Migration from tmux](Migration-from-tmux.md).

### Do I need Bun or Rust to run it?

No. They're needed only to build. The programs are single compiled files that carry their own runtime, plus one
native screen library (`libseatd_screen.so` / `.dylib`) that sits beside `seatd-daemon`.

### Which platforms are supported?

Linux x86_64 and aarch64 with systemd user sessions (release builds need glibc 2.39+ on x86_64, 2.41+ on aarch64),
and macOS 13+ with launchd. A release also carries an Intel Mac archive, cross-built on Apple silicon and only run
under Rosetta 2 before release, so that one is built but unproven on real hardware. Windows is not supported.

### Does it only work with Claude Code?

No. Any program runs. seatd ships profiles for `claude`, `codex`, `openclaw` and `agy` that add program-specific knowledge
(busy detection, dialogs, resuming sessions, where transcripts are). You can add or override profiles in
`<root>/harness-profiles.json` without a new release; see [Harness
profiles](https://github.com/torad-labs/seatd/blob/main/docs/harness-profiles.md). Unknown programs get a plain
terminal and still have process and output-based activity.

### How many seats can it run?

64 at once by default; `SEATD_MAX_SEATS` raises it up to 256. In practice the limit is your machine's memory and CPU,
which is why each seat is capped.

## Restarts, upgrades and reboots

### What happens to my seats when the daemon restarts or crashes?

With the default separate holder running, nothing: the terminal holder (`seatd-holder`) owns the PTYs, the daemon
hands seats over on a stop, and the next daemon takes them back. Programs never notice. With the holder disabled
(`SEATD_TERMINAL_HOLDER=off`), a daemon stop ends its directly owned PTYs. Pipe seats have no PTY: their launchers
keep the processes running and can re-register them if the daemon admits them. See "Why seats survive" in [Migration from tmux](Migration-from-tmux.md).

### And when the holder restarts?

The PTYs it owns end. That's why the holder is tiny and rarely changes. After a graceful holder restart: Eligible plain programs restart fresh. Automatic recovery of resumable or wake-enabled declarations is off by default. With it on, a resumable seat needs a stored or declared session ID; a wake-only seat starts fresh. To bring one seat back manually, use `seatd resume NAME` for a resumable conversation or `seatd start NAME` for a fresh launch. `seatd recover` attempts fresh starts of all non-live declarations.
After a holder *crash*, nothing restarts on its own.

### How do I upgrade?

`seatd upgrade` installs the latest published release into the folder `seatd` runs from, checking its checksum and
that it runs before anything is replaced, keeps the old build for `seatd upgrade --rollback`, and restarts the daemon
if systemd runs it. `seatd upgrade --check` only says whether a newer release exists. On a build from source, rebuild,
reinstall the programs into `~/.local/lib/seatd`, then restart only the daemon: `systemctl --user restart seatd` or
`launchctl kickstart -k gui/$(id -u)/ai.torad.seatd`. Either way, with the holder running, no seat ends. A new holder
takes effect the next time you choose to restart the holder; `seatd upgrade` never restarts it.

### Why didn't my Claude seat come back after a reboot?

By default (`SEATD_RESUME_AFTER_DRAIN=off`) seats with a conversation stay stopped after a graceful stop or reboot,
because resuming a conversation spends model quota nobody asked for. Eligible plain programs and shells do come
back. Run `seatd resume NAME` for that seat; turning the setting on afterwards doesn't revive it. Set
`SEATD_RESUME_AFTER_DRAIN=on` on the daemon before future recoveries if they should resume conversations
automatically.

### Why did `seatd resume` refuse with `SPAWN_FAILED`?

Read the reason: other launch failures report `SPAWN_FAILED` too. When `resume` knows a concrete session ID and the
provider's configured session registry identifies a matching live process (for example a Claude Code you opened by
hand in another terminal), it refuses with `session ID is already held by live process PID`. Close that process, or
resume a different session with `--session`. This is a point-in-time check, not a lock, and `restart` does not make
it.

### Do seats keep running after I log out?

On Linux, only with lingering: `loginctl enable-linger "$USER"`. On macOS, no: launchd agents live in the login
session, so seats run while you're logged in at the Mac.

## Using it

### How do I detach? Ctrl-C doesn't work.

**Ctrl-A, then d.** Ctrl-C goes to the program, as it would in a plain terminal. Change the prefix with
`SEATD_ATTACH_PREFIX=C-b` if you prefer tmux's.

### How do I copy text from a seat?

While attached: **Ctrl-A [** freezes your view and gives the mouse to your terminal; select, copy with your terminal
(usually Ctrl-Shift-C); **Ctrl-A ]** returns to live. Or read it without attaching: `seatd capture NAME --lines 500`.

### What's the difference between `seat` and `seatd start`?

`seat` is the convenience launcher: it picks a name and folder, declares the seat, starts it, and attaches when run
on a terminal. `seatd declare` + `seatd start` do the same steps explicitly, with full control. `seatd spawn` is a
one-off launch from JSON that leaves no declaration.

### What's the difference between `stop` and `undeclare`?

`stop` ends the process and keeps the declaration, so `seatd start NAME` brings it back. `undeclare` forgets the
declaration.

### Why does `seat "make test"` fail?

seatd never runs a shell for you. Arguments are argv, so that asks for a program literally named `make test`. Write
`seat make test`, or `seat sh -c 'make test && make lint'` when you want a shell.

### Which messaging command should I use?

`type`/`sendKeys` type immediately. `sendMessage` queues a tracked message that the daemon delivers through the
terminal or the program's native messaging channel; `--wait` waits for confirmation. `inbox send` queues a whole turn
until the agent finishes its current one. See [Agent Fleet Recipes](Agent-Fleet-Recipes.md).

### How do I know when an agent is done?

`seatd --json wait NAME --until idle --timeout 30m` blocks until the seat is idle and returns its status, including
the last reply when the profile knows where transcripts live. It observes seat state, not completion of a particular
message: a seat that is already idle returns at once, even before it picks up a message you just queued. For a
specific task, ask the agent to signal a channel unique to that task (`seatd signalChannel CHANNEL`) and wait with
`seatd --json waitFor CHANNEL`. Proceed only when `.ok` and `.result.signaled` are both true; timeout returns exit 0
with `signaled:false`.
`seatd subscribe NAME` streams change events.

### Can I use seatd from a program instead of the CLI?

Yes: put `--json` before the command for JSON envelopes (`seatd --json status NAME`), the TypeScript client `@seatd/client`, or the socket protocol directly (length-prefixed
JSON over a Unix socket). See [Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md).

### Can I watch a seat from my phone or another machine?

Over SSH: `seatd --remote user@host attach NAME --read-only`. In a browser: run the optional `seatd-web` gateway on
loopback behind a private HTTPS reverse proxy, then `seatd-web link` prints a one-use, 60-second watch link
(`--control` allows typing). Browser sessions last at most 8 hours. Don't expose the gateway to the public internet.

### Can I have tmux-style splits?

Yes, with workspaces: `seatd workspace create`, `pane-split`, `attach`. See [Migration from
tmux](Migration-from-tmux.md).

## Security and resources

### Who can control seatd?

The owner-only root (mode 0700) restricts who can reach the socket. Control requires a valid token: host, role, and
seat tokens can drive any seat (every seat gets its own, as a tmux pane can drive another pane). An attach token is
scoped to one seat, not read-only; it can write and resize. For browser viewers who must not type, use a watch-only
invitation (`seatd-web link` without `--control`). Remote access is through SSH or the authenticated web gateway.

### Can a program in a seat escape to become the host?

seatd keeps its own configuration and authority paths (`SEATD_*` variables, the root) out of seats so it doesn't
happen by accident. But seats run as your Unix user, so seatd doesn't promise isolation from a determined program.
For untrusted code, use a separate user, container or VM.

### Can I restrict which programs seatd runs?

Yes: set `SEATD_EXEC_POLICY=profiles` on the daemon. Then you launch an allowlisted bare executable name (a
profile's executable name) installed in a trusted directory, never found through the caller's `PATH`. A terminal
alias or arbitrary program path is not enough. Trusted system shell paths and the configured local harness are
separate exceptions. The default (`any`) runs whatever an authorized caller names.

### Why are `LD_PRELOAD` and similar missing in my seat?

For daemon-launched PTY seats, the default environment denylist strips `LD_*`, `DYLD_*` and `BASH_FUNC_*`. Change
it with `SEATD_ENV_DENYLIST` (a JSON array that replaces the default). The denylist does not apply to pipe wrappers
(`seatd-pipe`), which remove only seatd's own authority and identity variables. See [Troubleshooting](Troubleshooting.md).

### How are seats resource-limited?

On Linux each seat normally runs in a systemd user scope with default caps (memory high 4G, max 6G, swap 1G, CPU 800%, 4096
tasks), all configurable, and seats can share capped groups with `seatd groupSet`. On macOS usage is measured but
not capped. See [Deployment](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md).

### Where is seatd's state?

In one root folder, `~/.local/state/seatd` by default: the socket, `host.token` (rewritten at every daemon start; a
surviving seat keeps its own seat token through takeover), the SQLite
database of declarations and messages, the per-seat inbox sockets and your `harness-profiles.json`. If an older
install left `~/.torad/host.token`, that folder is used instead. The packaged macOS agents write logs under the job's
explicit `SEATD_ROOT`, or `~/.local/state/seatd` if unset; this can differ from the socket root.

### What are the `TORAD_*` variables I see mentioned?

Legacy names. Some settings are also read under an older name, such as `TORAD_FLEET_ROOT` for `SEATD_ROOT`; not
every setting has one, and the suffixes don't always match. Use the `SEATD_*` names. If both names of a supported
alias are set differently, the daemon refuses to start; remove the conflict.
