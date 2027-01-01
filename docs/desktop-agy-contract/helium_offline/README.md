# Helium Low offline qualification

This fixture launches the installed Linux Claude Desktop on a new private Xvfb display with a disposable managed profile. It can exercise the installed seatd-pipe and screen library with an explicitly synthetic AGY terminal owner. There is no configuration for a live endpoint, user session, real AGY binary or arbitrary prompt.

Run from this directory on the machine that owns the pinned installations. Save output outside Git. Each command gets its own namespaces and fresh profile.

```bash
out=$(mktemp -d)
for scenario in checks desktop broken code
do
  seatd-pipe --group checks --kind worker --ephemeral -- ./launcher.py "$scenario" >"$out/$scenario.log" || exit 1
  grep -v '^SCREEN ' "$out/$scenario.log"
done
awk '/^SCREEN / {print $2}' "$out/code.log" | base64 -d > "$out/return.png"
```

The checks require a non-root Linux user with working nested user namespaces, private mount propagation, util-linux, iproute2, Python 3.11 or newer with Pillow X11 support, Xvfb, xauth, xdotool, Tesseract English, installed fonts and the pinned Desktop package. The launcher resolves the installed pipe at `~/.local/bin/seatd-pipe` and its sibling library. GUI cases require the CLI binary and both installation markers in `~/.config/claude-splice/Claude-3p/claude-code/2.1.358/b6c7bb2d1f4e`. Only those three files are mounted from that tree. The local gateway gets a fixed dummy value. No actual account, existing profile, display, trust or permissions changes are required.

## What each run proves

- `checks` sends the only admissible synthetic HTTP body and conflicting variants to a disposable IPv4 loopback listener. It replays the incident tuple of `/setup-claude`, Opus 5.6 and High, plus the same command on Helium Low. It checks refusal after listener shutdown. A separate direct probe verifies the executable and mapped library in procfs, interactive model selection, terminal bytes, input receipt and returned stream result.
- `desktop` launches the real app in the single-model synthetic profile and completes the role screen with Other. No Code prompt is entered. It records the observed startup window only. No observed setup request is evidence of a quiet startup, insufficient to establish the behavior of other profiles.
- `broken` closes the loopback listener before launching Desktop. The foreground launch must fail its readiness probe and leave no native transport, bytes or exchange database.
- `code` opens a new scratch session and sends only `PRIVATE_HELIUM_CHECK`. The managed wrapper verifies launch arguments, settings, initialization, identity and both content blocks before forwarding approved data. Mutation tests run on the actual observed shapes. The installed pipe receives the model and effort, a stripped initialization without tools or plugins and the validated message. The process wrapper deliberately replaces the CLI at this boundary. The approved native invocation addresses only `native.py`. Its PTY answers a synchronized repaint query and checks every expected byte. Its synthetic USER_INPUT, planner row and Stop hook are consumed by the installed translator. The test independently checks SQLite correlation and the distinct `OFFLINE_RETURN_973` on the actual X11 screen.

## Boundary and limitations

The launcher clears the environment, closes inherited descriptors and enters new user, network, mount, IPC, PID and UTS namespaces before any test application runs. It switches to a temporary filesystem root with read-only system and executable mounts, detaches the old root, drops capabilities and requires no-new-privileges. Only loopback is up. Xauthority, X11 sockets, home, work directory and runtime files are private. Each GUI test requires a fresh window and profile lock, renderer seccomp filters and an unmodified Chromium sandbox command line. The screenshot line contains only this disposable test display. Shutdown of the namespace removes the fixture and child processes.

The listener can return a local empty HTTP success for one exact synthetic body shape. It cannot forward any request. Background traffic is classified from bounded request bytes. A title mention is an observation of the payload, not a guarantee of caller intent. The code path projects only the fixture contract and rejects later setting changes. Any alias, effort, tool or profile expansion requires a fresh review. The fixed model tier metadata enables Desktop's effort UI. The actual launch pair must be `claude-antigravity--gem-helium` and `low`, and the native owner must confirm `gemini-helium-low`.

These tests rely on specific package hashes, settings, English UI text, 1500×1000 geometry and render timing. An assertion or nonzero exit means qualification failed. Review the installed builds and the evidence before updating pins or coordinates. The short observation window cannot establish an absence of future requests. The real provider, account, signed-in onboarding, background paths of other builds and native model execution remain untested. This fixture does not deploy or enforce a live policy.
