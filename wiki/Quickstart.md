# Quickstart

Choose what you want to run first. A Seatd program can make decisions without a terminal, and a terminal seat can run without a workflow.

| First result | What to prepare | Where to go |
| --- | --- | --- |
| See one valid label and one rejection | Current package on PATH, Bun 1.4.5, Bash, tr and grep | [Dispatch](Dispatch.md) — no services |
| Build a plan and recover a missing reply | Current package and Bun, fresh private directory | [Offline lab](First-Run.md) |
| Dispatch work to a managed endpoint | Linux user systemd, matching scoped launcher, separate service root | [Managed lab](Managed-Lab.md) |
| Keep a shell or server running | A new installation of the daemon and holder | Continue below |

**Already running Seatd?** Skip installation. Use [Operations](Operations.md) to check the active root. Do not replace an existing service or reuse a live root to try a lab.

## Terminal service path

The steps below install one daemon for programs and terminals. For an existing installation use the deployment guide's upgrade procedure.

Build seatd, install it as a user service, run a program in a seat, attach to it, and stop it. About five minutes on
a machine that already has Bun and Rust. Full details (release archives, pinned builds, every option) are in
[Getting started](https://github.com/torad-labs/seatd/blob/main/docs/getting-started.md) and
[Deployment](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md).

## 1. Build

You need **Bun 1.4.5** and **Rust** (the repo pins 1.94.1; rustup installs it on the first build). On macOS, also the
Xcode Command Line Tools (`xcode-select --install`).

```sh
git clone https://github.com/torad-labs/seatd.git && cd seatd
bun install --frozen-lockfile --ignore-scripts
bun run build
```

`dist/` now holds the executables, the screen library and the service files for your platform:

```
dist/
  seatd-daemon  seatd-holder  seat  seatd  seatd-attach  seatd-send  seatd-pipe  seatd-web
  libseatd_screen.so                       # .dylib on macOS
  seatd-window                             # macOS only
  seatd.service  seatd-holder.service ...  # Linux; ai.torad.*.plist on macOS
```

## 2. Install

The service files expect the programs in `~/.local/lib/seatd`. The library must sit beside `seatd-daemon`.

```sh
cd dist
install -d ~/.local/lib/seatd ~/.local/bin
install -m 0755 seatd ~/.local/lib/seatd/
for bin in seatd-daemon seatd-holder seat seatd-attach seatd-send seatd-pipe seatd-web; do
  ln -sf seatd "$HOME/.local/lib/seatd/$bin"
done
install -m 0644 libseatd_screen.* ~/.local/lib/seatd/
[ ! -f seatd-window ] || install -m 0755 seatd-window ~/.local/lib/seatd/
for bin in seat seatd seatd-attach seatd-send seatd-pipe seatd-web; do
  ln -sf "$HOME/.local/lib/seatd/$bin" "$HOME/.local/bin/$bin"
done
```

Make sure `~/.local/bin` is on your `PATH`.

## 3. Start the services

Two services: the **holder**, which owns the terminals, and the **daemon**, which serves the socket. Enable both, so a
daemon restart leaves your seats running.

**Linux (systemd user services):**

```sh
install -d ~/.config/systemd/user
install -m 0644 seatd.service seatd-holder.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now seatd-holder seatd
```

To keep seats running after you log out: `loginctl enable-linger "$USER"`.

**macOS (launchd agents):**

```sh
install -d ~/Library/LaunchAgents
install -m 0644 ai.torad.seatd-holder.plist ai.torad.seatd.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd-holder.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd.plist
sleep 1     # launchd returns at once; give the daemon a second to listen
```

## 4. Check it

```sh
seatd doctor
```

```
✓ socket        ~/.local/state/seatd/seatd.sock
✓ token         ~/.local/state/seatd/host.token
✓ hello         protocol 1
✓ capabilities  41 advertised, every required one present
✓ profiles      the daemon would load 0 configured profile(s) from ~/.local/state/seatd/harness-profiles.json
✓ holder        ~/.local/state/seatd/holder.sock
✓ systemd       not needed: seats here run in session containment
✓ build         the daemon and this seatd are one build, <version> (<commit>, Bun <bun>, build <id>)
✓ all 8 checks passed
```

(Paths are shown with `~` here; yours are absolute. Counts vary by version. With `seatd-pipe` installed beside
`seatd`, its `pipe-builds` line follows these and is counted in the last line.) If a check fails, the line under it says
what to do next, and [Troubleshooting](Troubleshooting.md) explains each one.

## 5. Run something

Use a project with a `dev` script in `package.json` for the API example. Install `htop` and Claude Code first, or
substitute programs already on your `PATH` (`top` and `bash` work everywhere).

Go to the project folder. `seat` runs any command in a new seat, named after the folder and program unless you
name it. On a terminal it attaches at once:

```sh
cd /path/to/project
seat htop
```

Press **Ctrl-A, then d** to detach. `htop` keeps running.

Run a command detached, with a name:

```sh
seat --name api-server --detach bun run dev
```

Run an agent CLI (any program works):

```sh
seat --name reviewer --detach claude
```

## 6. Look at it

```sh
seatd list
```

```
3 seats: 2 working, 1 idle, 0 waiting, 0 exited
└─ project  3 seats · 2 working
   └─ main  3 seats · 2 working
      ├─ ● api-server         working  running  pid 48211
      ├─ ● project-main-htop  working  running  pid 48190
      └─ ○ reviewer           idle     running  pid 48302
```

```sh
seatd readScreen api-server            # the visible screen as text
seatd capture api-server --lines 200   # recent scrollback
seatd status reviewer                  # activity, process, last reply
seatd top                              # live dashboard; q quits
```

## 7. Attach, type, detach

```sh
seatd attach reviewer              # interactive; Ctrl-A d detaches
seatd attach reviewer --read-only  # watch without typing or resizing
seatd-send reviewer "summarize the open TODOs in src/"
```

While attached, **Ctrl-A [** freezes the view so you can select text with the mouse and copy with your terminal;
**Ctrl-A ]** goes back to live. **Ctrl-C goes to the program**; it doesn't detach.

## 8. Stop

```sh
seatd stop api-server        # ends the program, keeps its declaration
seatd undeclare api-server   # optional: remove the saved declaration
```

```
✓ stopped api-server
```

To keep it and start it again later with the same command and folder, skip `undeclare`:

```sh
seatd start api-server
```

## Next

- Coming from tmux? [Migration from tmux](Migration-from-tmux.md).
- Running agents at scale? [Agent Fleet Recipes](Agent-Fleet-Recipes.md).
- All the commands on one page: [CLI Cheat Sheet](CLI-Cheat-Sheet.md).
