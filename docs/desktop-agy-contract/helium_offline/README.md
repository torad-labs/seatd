# Helium Low offline qualification

This fixture launches the installed Linux Claude Desktop on a new private Xvfb display with a disposable managed profile. It can exercise the installed seatd-pipe and screen library with an explicitly synthetic AGY terminal owner. Two additional cases exercise the installed AGY binary with a local stand-in. There is no configuration for a live endpoint, user session or arbitrary prompt.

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

## Real AGY and a private provider stand-in

The independent `native-fresh`, `native-egress` and `native` scenarios use the production owner selector within a test-only managed profile and wrapper. The wrapper selects the pinned installed AGY through the installed pipe. Neither uses a wire override, a custom Claude stream implementation or a precomputed model receipt. The previous `code` case remains a separate synthetic-owner proof.

```bash
out=$(mktemp -d)
for mode in native-fresh native-egress native
do
  seatd-pipe --group checks --kind worker --ephemeral -- ./launcher.py "$mode" >"$out/$mode.log" || exit 1
  grep -v '^SCREEN ' "$out/$mode.log"
done
awk '/^SCREEN / {print $2}' "$out/native.log" | base64 -d > "$out/return.png"
```

The `native-egress` test requires one approved generation and exact native receipt and planner records. It reports the observed return path independently. Only the strict `native` test also requires a correlated terminal outcome and the exact assistant response on the Desktop screen. A missing response fails the strict test even if the provider boundary and planner both passed.

The pinned installed 0.5.1 build produced the native planner reply but missed the Desktop terminal outcome. Expect the strict `native` test to fail on that build. To test a reviewed candidate, copy this fixture to a disposable directory outside the checkout. In the copy of `launcher.py`, change only the pipe executable path and its SHA-256 pin to the verified candidate values. Keep the same pinned screen library beside that executable. Run `native` from the copy with the command above and retain the two-line diff with the result.

All three modes require the pinned `~/.local/bin/agy`. The fresh case starts without any native onboarding record and checks for no ready state, no approved user frame and zero generation receipts. The positive cases additionally require a preexisting, exactly pinned `~/.gemini/antigravity-cli/cache/onboarding.json` containing only three true completion booleans. The launcher verifies the exact 110-byte record, copies it to private memory, verifies the digest and boolean schema again, then mounts only the private copy read-only. It checks for any changes to the copy at exit and independently reports source metadata changes. It cannot create or modify a completion record on the host, accept terms, use a real credential or log in.

The gateway configuration uses AGY's enterprise gateway environment and a dummy placeholder inside the namespace. Both Low and High catalog entries are present to exercise the native effort selector. The application records a distinct model and effort on the wire. The gateway admits only the exact generation route and LOW thinking level. The gateway also requires the original root input, matching native transcript, initial planner labels, settings, tools and normalized context. A request from the same native executable with the same marker and effort can still be an auxiliary request. The fixture checks the difference. The wire model is verified on the request path and LOW in the JSON thinking configuration. The admission point resolves the client end of the established loopback socket through procfs. Its inode must still be held by the pinned AGY process on a PTY below the exact pipe process started by the managed wrapper.

The recorder rejects auxiliary generation, duplicates, forged origins and malformed bodies before calling the local stand-in. It runs in-memory mutations on the captured foreground shape and replays an identical body from a separate Python client to exercise origin verification. The stand-in receives only the verified caller metadata and canonical generation decision. It synthesizes a single SSE response. No header values, requests, system prompts, tool definitions, credentials, transcript bodies or live provider responses belong in committed evidence.

This proof concerns the pinned versions and the private loopback enterprise protocol. It does not cover a signed-in service, another transport or a hostile machine. A remote provider could map the same model identifier to a different backend. This is a qualification fixture, with no production traffic interceptor, proxy, credential handling or live execution switch.
