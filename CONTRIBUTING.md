# Contributing to seatd

Thanks for your interest in seatd. This guide covers setting up a development
checkout, running the checks, and the conventions a pull request is held to.

## What seatd is

Seatd is a general, expandable program runtime and process supervisor — a program for any program — organized into three cooperating layers:

- **Layer 0 — Process, terminal, stream & sandbox supervision (`apps/daemon`, `apps/holder`, `apps/pipe`, `apps/web`, `@seatd/host`, `@seatd/screen-engine`, `@seatd/pipe-adapter`):** Gives PTY and pipe processes a durable identity, native `rio-vt` terminal screens across daemon restarts, lossless Pipe Stream v2 journals, `systemd` resource slices, and `bwrap` / Seatbelt OS confinement (`isolate` + single-turn `SEATD_BROKER_FD` grants).
- **Layer 1 — Universal reactive program kernel (`@seatd/program`, `apps/programs`, `@seatd/client`):** Compiles declarative TypeScript specifications into pure `ProgramPlan` JSON data, driving commands, persistent services, conversational agents, human policy choices, batches, and child Seatd programs through a domain-agnostic SQLite journal (`workflows.sqlite`) with verified receipts, read-only `tap` projections, and zero-dispatch replay.
- **Layer 2 — Open domain libraries (`@seatd/gym`, `@seatd/signals`, and domain extensions):** Compiles multi-role environments, sealed `examiner` evaluations, interactive and native lessons, and repeatable `trials` down to Layer-1 plans and batches, and projects `tap` deltas into a separate `SqliteSignalStore` (`signals.sqlite`) for causal model credit, exports, and idempotent optimizer consumption.

Start with [`docs/development.md`](docs/development.md) for how to build on and extend every layer of Seatd, [two ordinary executables](wiki/Dispatch.md) for a quick rehearsal, or the [technical index](docs/README.md) to find a specific contract.

seatd is written in TypeScript on [Bun](https://bun.sh). The terminal screen
is parsed natively by [rio-vt](https://crates.io/crates/rio-vt) through a
small Rust library with a C ABI, loaded via `bun:ffi`. Clients speak wire
protocol 1 over the socket. An optional browser frontend lives in `apps/web`.

Layout at a glance:

```
apps/
  daemon/            seatd-daemon: the seat socket, lifecycle and supervision
  cli/               seat, seatd, seatd-attach and seatd-send
  pipe/              seatd-pipe: program streams, drivers, translators and actions
  programs/          program host, CLI client, journals and confined execution
  holder/            seatd-holder: keeps PTYs alive across daemon restarts
  web/               seatd-web: the optional browser gateway and frontend
packages/
  protocol/          wire protocol 1: framing, frames, verbs, error codes
  client/            the TypeScript client for seats and programs
  screen-engine/     rio-vt behind a C ABI, loaded through bun:ffi
  host/              host platform contracts and OS confinement (Linux and macOS)
  holder-protocol/   the daemon-to-holder protocol
  pipe-adapter/      the types, runner and build of a TypeScript pipe driver
  pipe-plan/         the pure pipe model-switch plan
  program/           the program authoring SDK, compiler and plan verifier
  gym/               evaluation exercises, multi-turn episodes and trial manifests
  signals/           read-only post-commit tap subscribers, credit and export leases
scripts/             the check, the builds, the parity corpus, the hooks
fixtures/            the frozen tmux parity screens and screen recordings
```

The full developer and extension manual is in [`docs/development.md`](docs/development.md), and the runtime architecture is documented in [`docs/architecture.md`](docs/architecture.md);
read both before building anything non-trivial. The PTY server security contract is
in [`SECURITY.md`](SECURITY.md), the client, CLI and wire-protocol contracts are
in [`docs/agent-integration.md`](docs/agent-integration.md) and
[`docs/cli-reference.md`](docs/cli-reference.md), and the root configs govern how
code is written and checked:

- [`.dependency-cruiser.mjs`](.dependency-cruiser.mjs): layer boundaries, module
  isolation, and which runtime APIs may be used where.
- [`biome.jsonc`](biome.jsonc), [`knip.json`](knip.json) and
  [`sgconfig.yml`](sgconfig.yml) (`ast-grep/rules/`, `ast-grep/utils/`): formatting, lint, unused
  code, role suffixes and naming conventions.

## Prerequisites

| Need | Version | Where it is pinned |
|---|---|---|
| Bun | 1.4.5 | `.tool-versions` |
| Rust | 1.94.1 | `packages/screen-engine/native/rust-toolchain.toml` |
| Git | any recent version | |

Supported development and runtime platforms:

- **Linux** with a systemd user session. Seats run in transient scopes made
  with `systemd-run --user`, and the daemon runs as a `Type=notify` user
  service. Running the built daemon also needs glibc and `libstdc++`, which
  the screen library links.
- **macOS 13 or newer on Apple silicon**, where launchd runs the daemon and
  the terminal holder for the logged-in user. A release also carries an Intel
  Mac archive, cross-built on Apple silicon. The workflows run it
  only under Rosetta 2, and no run of it on an Intel Mac is recorded;
  develop on Apple silicon.

Bun and Rust are needed to build, not to run the compiled programs. Build
the Rust crate with the pinned 1.94.1 toolchain from
`packages/screen-engine/native/rust-toolchain.toml`; that is the toolchain
the crate is built and tested with. With rustup, it installs itself on the
first Cargo run in `packages/screen-engine/native/`. The first native build
also fetches the crate's dependencies from crates.io. No Node.js
installation is required or used at any point.

## Setup

Install the toolchain, then clone and install dependencies. Linux and macOS
use the same commands after the first two steps.

### 1. Install Bun 1.4.5

The installers in this section need `curl`. Bun's installer also needs
`unzip`, which minimal Linux installations often lack; on Debian and Ubuntu,
install both first:

```sh
sudo apt-get install curl unzip
```

Linux and macOS, using Bun's installer:

```sh
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.5"
```

The installer puts Bun in `~/.bun/bin` and offers to add it to your shell's
startup file. Start a new shell afterwards, or add `~/.bun/bin` to `PATH`
in the current one, then confirm the install before going on:

```sh
command -v bun
bun --version   # 1.4.5
```

On macOS, Homebrew also works (`brew install oven-sh/bun/bun`), but check
that `bun --version` prints 1.4.5, the version this repository pins.

### 2. Install Rust with rustup

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

rustup puts `cargo` and `rustc` in `~/.cargo/bin` and offers to add it to
your shell's startup file. Start a new shell afterwards, or run
`source "$HOME/.cargo/env"` in the current one, and confirm
`command -v cargo` finds it.

You do not need to select a toolchain by hand. The first Cargo command run
inside `packages/screen-engine/native/` installs the pinned 1.94.1 toolchain
from that directory's `rust-toolchain.toml`, and that pin is the toolchain
the crate is built and tested with.

On macOS you also need the Xcode Command Line Tools (`xcode-select --install`)
for the system linker. On Linux, use your distribution's usual C toolchain
package (for example `build-essential` on Debian and Ubuntu).

### 3. Clone and install

```sh
git clone https://github.com/torad-labs/seatd.git
cd seatd
bun install --frozen-lockfile --ignore-scripts
```

`--ignore-scripts` is deliberate: no dependency is trusted to run install
scripts. One tool's postinstall would need Node.js, and seatd runs no Node
binary, ever (see the architecture rules below).

### 4. Build the native screen library

```sh
bun run build-native
```

This runs `scripts/build-native.ts`, which builds
`packages/screen-engine/native/` with `cargo build --release`. The result is
`libseatd_screen.so` on Linux (`.dylib` on macOS) under
`packages/screen-engine/native/target/release/`, where the `bun:ffi` binding
loads it from. Integration tests and the parity check load this library, so
build it before running tests. The full check and `bun run build` build it
for you when it is missing or older than its sources.

### 5. Build everything (optional)

```sh
bun run build
```

This compiles each program into a single file in `dist/`, with the screen
library beside it. [`docs/deployment.md`](docs/deployment.md) covers
installing the daemon `seatd-daemon`, the holder `seatd-holder` and the
commands as systemd user services on Linux or launchd agents on macOS.

### 6. Install the pre-commit hook

```sh
ln -sf ../../scripts/pre-commit.sh .git/hooks/pre-commit
```

The hook runs Biome and ast-grep on the staged files alone, so a commit stays
fast. It installs nothing: when either tool is missing from
`node_modules/.bin`, it says the staged files went unchecked and lets the
commit through, since CI runs the whole check on every pull request. When both are there it runs them through `bun`, so it
then needs `bun` on `PATH`.

## Running the checks

Everything below runs on your own machine. Each JavaScript tool runs through
the project's runner, `bun --bun x --no-install <tool>`, so a package's `node`
shebang runs on Bun and a tool missing from `node_modules` fails instead of
being fetched at an unpinned version.

### The one local check

Write all the code first. Then run this once:

```sh
bun run check:changed
```

It runs Biome, ast-grep and dependency-cruiser on the files that differ from
`main`, committed or not, and the tests of those files: each changed test file,
and the `*.test.ts`, `*.integration.test.ts` and `*.e2e.test.ts` files named
after each changed source. It never follows a change to the files that import
it, and no kind of change makes it check the whole tree. The type check is the
one step that reads the whole program, since a changed type can break a file
that didn't change; it is incremental, so it repeats only what the change
reaches.

To check only some of what a branch holds, name the files:

```sh
bun run check:changed apps/pipe/src/drivers/agy/agy-sign-in.service.ts
```

If something fails, fix it and run the command again. A test file that passed
isn't run again until it or its source changes. Knip, tests elsewhere,
the native build and the other platform are CI's.

The changed-file check is offline with respect to Gemini. Run `bun run check:agy-live` explicitly only when you intend to use the signed-in account and its quota. So does `bun run check:agy-use-cases --pipe <built seatd-pipe>`: it takes one chat through every use case Claude Desktop has of AGY, and writes a report of what works and what fails, with the logs.

### The full check

```sh
bun run check
```

This is what CI runs. Use it only to reproduce a CI failure that nothing
smaller shows. Don't run it before opening a pull request: the two required CI checks run the suite on both
platforms, less the command-ownership tests when the change reaches none of
them. While editing, use the individual tools and focused tests below.
After the frozen install,
`scripts/check.ts` overlaps independent checks: Biome, dependency-cruiser,
knip, ast-grep, the workspace and package declaration type checks, and the
native build. The full test suite and tmux parity corpus use the native
library. A failed install stops the check. If the library fails to build,
the independent tools still report their findings, but tests and parity
do not run against a missing or stale library.

`bun run build` and `bun run check` run only on the Bun `.tool-versions` pins: on
any other each stops before doing anything, names both versions and says how to
install the pinned one, since a compiled program carries the Bun that compiled it
and a pass on another Bun clears nothing. `bun run check:changed` needs nothing
installed: on another Bun it fetches the pinned one into your cache, once, and
goes on with it. Every bun they start is the one running them, never another found
on `PATH`.

CI (`.github/workflows/ci.yml`) runs the same gates on Linux and macOS,
with whole-tree Biome on both. Each platform splits the suite across runners.
Every shard checks its own JUnit report for skipped and todo tests. Pull
requests whose entire diff against their merge base touches only unconsumed
prose guides validate the prose diff and satisfy both required `Check (…)`
verdicts without launching the matrix; Markdown files read by tests
or packed into archives (`README.md`, `SECURITY.md`, `THIRD_PARTY_NOTICES.md`,
`docs/harness-profiles.md`) and any ambiguous diff keep the full matrix.
Both platform checks must pass before merging.

The command-ownership tests (`acp-ownership-*` and `acp-carried-matrix` in
`apps/pipe/src/acp`) take about a third of CI's test time. A pull request
runs them only when it would bring to `main` a change to something they load,
something the launch hook they start loads, or the settings every test runs
under (`scripts/ci-ownership-tests.ts`). A push to `main` leaves no file out,
and neither does `bun run check` or `bun run test`. When several pushes land
close together, GitHub runs the newest and drops those still waiting, so a
failure on `main` can come from any of them.

A push to `main` skips the matrix when a pull request's run already passed all
of it, with no file left out, on exactly the same content (the same git tree).
That run leaves an artifact named after the workflow and the tree, and the scope
job on `main` looks it up and names the run in its summary. Without such a
record, or with any doubt about it, everything runs. It also runs while `main`
lacks one of the caches that pull requests read.

The macOS packaged check (`.github/workflows/macos-packaged.yml`) runs on
pull requests that can affect shipped macOS archives or the Desktop Stop
product check, and by hand (`workflow_dispatch`). Pull requests confined to
documentation, non-product tests, lint rules, CI tooling, or Linux systemd
units skip the archive builds. On `macos-15` it builds the
`darwin-arm64` and `darwin-x86_64` archives with the release's own
`scripts/build-pinned.sh`, unpacks them, and runs the Desktop Stop product
check (see [Tests](#tests)) through `scripts/product-check.ts` against both
forms of each archive's `seatd-pipe`, the Intel programs under Rosetta 2. It
builds the pull request's head commit and publishes nothing: its logs and
the archives it checked are the run's artifacts.

The native runner tests both launchers locally. The Intel build uploads both
archives once; two fresh macOS runners each download that artifact by ID.
Both verify the head commit and the two SHA-256 digests supplied separately
by the build before extraction. One runs the slim launcher, the other the
full archive's symlink. The Intel check requires both distinct passing
verdicts. A transfer failure fails that check, unlike a log upload failure.
This split is for pull-request and manual checks only, not release builds.

The full test suite needs two more programs installed:

- **tmux**, found on `PATH`. The legacy compatibility integration tests
  drive a real tmux server. CI installs it with `apt-get install tmux` on
  Linux and `brew install tmux` on macOS. `SEATD_LEGACY_TMUX_BIN` names a
  nondefault tmux executable.
- **Chrome or Chromium**, launched by absolute path, not looked up on
  `PATH`. The browser end-to-end tests in `apps/web` drive a real browser
  through Playwright and launch it from `/usr/bin/google-chrome` on Linux
  or `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on
  macOS (`apps/web/e2e/_browser-lifetime.adapter.ts`). When your browser
  lives elsewhere, including a Chromium build installed off the default
  path, set `SEATD_WEB_TEST_CHROMIUM` to its full executable path.

On Linux the scope and daemon suites also need a running systemd user
manager with its bus variables set. A normal desktop login provides one. In
a bare shell or container, copy what CI does: install `dbus-user-session`,
run `loginctl enable-linger` for your user, start `user@$(id -u).service`,
and export `XDG_RUNTIME_DIR=/run/user/$(id -u)` and
`DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus`.

### Individual tools

While you work, run the scoped form of each tool on what you changed:

```sh
# Biome: formatting and lint, on the files you touched
bun --bun x --no-install biome check path/to/file.ts

# Biome's fixes written to those files, or to every file the branch changed when none is named.
# Use this, not `biome check --write`: Biome's --write never ends on some files that do not parse,
# so this reads each file for syntax first, leaves a broken one as it is and says where it breaks.
bun run fix path/to/file.ts

# ast-grep: the structural rules Biome cannot express
bun --bun x --no-install ast-grep scan path/to/file.ts
bun --bun x --no-install ast-grep scan apps packages scripts

# dependency-cruiser: every import rule
bun --bun x --no-install depcruise --config .dependency-cruiser.mjs apps packages scripts

# knip: unused files, exports, types and dependencies
bun --bun x --no-install knip

# TypeScript: the whole tree, then the packages' isolated declarations
bun --bun x --no-install tsc --noEmit -p tsconfig.json
bun --bun x --no-install tsc --noEmit -p packages/tsconfig.json
```

### Tests

`bun scripts/worth-check.ts` refuses a new test that asserts nothing, expects back only
what it handed over, counts calls on its own stand-in, or never enters the product by a
request, a socket, a process or a command. It also refuses a new message that turns the
person away or leaves the next step to them; one that names the `--flag` which does it
anyway passes. `--list` names the older ones, and their baseline only shrinks
(`--shrink`). It runs in `check:changed`, `check` and CI.

`bun run check:changed` runs the tests a change needs. To run the whole suite without
the static checks, as when reproducing a CI failure, use the command below; it builds the native library itself, before the workers start, so that
a stale library does not have each of them start cargo on the same folder:

```sh
bun run test
```

The local check and test commands run as many Bun workers as the machine holds:
its CPUs less four, between four and eight (`scripts/host-sizing.ts`). The
static checks run as many at a time on the same basis. Only the CPUs are read,
and Bun reports a CPU quota as the CPU count, so a run inside a seatd group or
a systemd scope is sized to its cap without being told. `SEATD_TEST_WORKERS=n`
pins the worker count where a run has to be reproduced. Each worker shares its
module registry across files, as the serial runner does. Under `--parallel` a
preload's `afterAll` hook runs after every file, not once per worker, with or
without `--no-isolate`; and Bun runs no exit handler in a test process. So
`bunfig.toml` registers no preload, and the browser worlds build their programs
once per test process and leave a small watcher to remove the folder when the
process ends (`apps/web/e2e/_browser-build.adapter.ts`). CI uses two workers
per shard. `scripts/test-timings.json` helps Bun start long files
early and balance the shards. Its values are scheduling hints in milliseconds,
not a list of tests to run. New files participate through normal discovery.

The hints are CI's own measurements. Each shard prints every file's time, and
this rewrites the file from a run that left no file out (a push to `main` that
ran the matrix, or the pull request's run its summary names), whose
every shard passed on both platforms, keeping each file's longest time on
either. Several runs' logs may be joined. Every file is listed, because Bun
weighs a file without a time as a middling one among those that have one:

```sh
gh run view <run id> --log | bun run test-timings
```

Refresh them when one shard takes much longer than the others; a stale hint
unbalances the shards but leaves no test out.
Each shard summary compares measured file-seconds with the sum of its recorded
hints and names the time spent in files with no hint. Compare those totals
across shards of the same platform. They are not elapsed seconds: workers run
in parallel. If the slowest shard repeatedly has substantial unhinted work,
refresh from complete runs before adding more runners.

A job's log carries each test's own time as well, and it is attributable: the
logs show a file's finished tests arriving in `##[group]<file>:` blocks that
each run to their `##[endgroup]`, never nested, with no pass or fail line
outside one, so every line belongs to its block's header. A file's header
appears several times because its tests arrive in pieces, each piece in a block
of its own carrying tests of its own. That was checked on the Bun pinned in
`.tool-versions`, 1.4.5 at the time, so re-check it after a bump: no pass or
fail line sits outside a block, and no file's summed test time exceeds
`--max-concurrency` times its own file time.

What the blocks will not give is a file's setup time by subtraction, because
tests inside one file overlap up to `--max-concurrency` — about 120 macOS files
in a run sum to more than their own file time, up to 3.97x — so
`file time − Σ tests` is the non-test time only for a file whose tests do not
run concurrently, and it holds module load, the world's start and its teardown
as well as `beforeAll`. Be careful what you expect to find there: a browser
journey launches Chrome on its first `newBrowserContext` and loads every page
inside a test, so the browser's own start and its page loads are in the bodies,
not the remainder. Which phase inside either is expensive is not in the log at
all and is answered by instrumenting a run on a machine.

Read a shard's cost over several runs, never two. A shard is its own job on its
own VM and the VM is the largest single source of variation: the same files in
one macOS shard ran about 1.8x slower in one run than in five others, and files
that stayed put across a pair of runs moved 1.33x up in one shard while moving
0.84x down in another. Over six green runs on one cut, the slowest leg's job
time ranged 213 s to 358 s. So two runs cannot show that a change helped or
that a set of files is volatile — pick a pair out of eight and the same set's
mean per-file change reads as 1.96x or as 1.40x. Judge a change by the slowest
leg across runs, and refresh the hints when a shard is reliably the long one
rather than once.

A hint is worth less for a file whose own cost swings. Over eight runs the
`apps/web/e2e` journeys averaged 2.17x between their own fastest and slowest on
macOS and 2.35x on ubuntu, against 1.82x and 1.41x for the `apps/pipe/src/acp`
suites over five seconds — while both sets' totals varied alike, because small
files average out. So an unstable file is worth making stable for the sake of
the cut, whatever the shards do.

Ubuntu runs seven test shards and macOS nine. With six macOS shards the
ownership tests could land six heavy files on one runner, while other runners
finished minutes earlier. Splitting the ranges gives those files separate
workers without increasing the number of simultaneous tests on any runner.
Watch queue time alongside the longest leg: more jobs only help when runners
are available.

What leaves tests out is a matrix that no longer runs every shard of a platform.
Bun's `--shard=i/n` cuts the discovered files into n ranges that hold each file
once, so dropping `9/9` from macOS would leave a ninth of the suite unrun with
both required checks still green. `scripts/ci-shards.ts` reads the workflow and
refuses that, taking each platform's n from the matrix itself rather than from a
number kept beside it, and expanding `include` and `exclude` as GitHub does --
an entry is matched against the product's own values and merged into every leg
it belongs on, so an entry that silently overwrites another's `part` is read as
the one job GitHub would run rather than as two. It also refuses the ways a
complete matrix still leaves files unrun: a `--shard=` given a shard outright, a
shard named in a step's `if`, `continue-on-error`, a `--shard=` whose argument is
not the leg's own part, and a `--path-ignore-patterns` other than the scope
job's answer on a pull request, each of which would keep the required checks
green over files that never ran. It runs in `bun run check` and in CI's static
part, which always runs, as well as in its own tests.

What it reads is the workflow, so what it proves is that the workflow names
every shard and wires each leg's part to Bun. It cannot prove that a leg ran:
a step skipped by a condition it does not recognise, or a script that exits
before `bun test`, leaves its leg green either way. Proving that needs each leg
to leave a marker for the aggregator to count, which is not built.

For a serial comparison, use `bun test --timeout=30000` instead.

Run the test files that cover your change by naming them:

```sh
bun test path/to/file.test.ts
bun test path/to/file.integration.test.ts
bun test path/to/file.e2e.test.ts
```

The suffix says how much of the world a test touches: `*.test.ts` is a unit
test over in-memory ports, `*.integration.test.ts` touches a real edge (a
socket, a database, a process), and `*.e2e.test.ts` drives the daemon end to
end. Tests must not be skipped or left as todo: the full check fails on any
test that did not run, because a test that does not run checks nothing.
Integration and end-to-end tests spawn real processes, so they need the
supported platform from the prerequisites above: a systemd user session on
Linux, launchd on macOS.

One group of integration tests is a product check: what Stop on a background
task does in a Claude Desktop session on `agy`.

```sh
bun test acp-stop-product acp-desktop-gemini-transport
```

The delivery scenarios cover the original and translated routes. They check
that each message reaches agy once, including long and multiline input, and
that replies arrive intact while a background job runs. A message sent
during a reply gets its own answer in order. The launcher must keep the
same owner while the job runs. The check runs
`acp-desktop-gemini-transport.integration.test.ts` and the
`acp-stop-product*.integration.test.ts` files in
`apps/pipe/src/acp/`. They start the packaged `seatd-pipe` the way Desktop
starts a session, with a stand-in `agy` first on `PATH` and real shell jobs,
and no daemon. What each Stop did is read from the process table and what
Desktop was told from the stream, neither on the other's word. Without
`SEATD_PIPE_UNDER_TEST` each file builds the launcher once; set it to the path
of a built `seatd-pipe` to check that program instead. The stand-in is not
`agy` and nothing here starts Desktop, so a pass proves neither. Run it after
changing what Stop does there; CI runs it with
every other test. The behavior it holds is described in the wiki's
[Desktop Pipe Seats](https://github.com/torad-labs/seatd/wiki/Desktop-Pipe-Seats#background-tasks-and-stop-with-agy).

A release ships `seatd-pipe` in two forms, and `bun test` alone checks
neither: the slim archive holds it as a file named `seatd-pipe`, and the
full archive holds `seatd-pipe` as a symlink to the multi-call `seatd`. In
a release both are the one multi-call program, which runs its translator
and its launch hook again by a different path under each name. To check
both as a release does, build the two archives, unpack them, and name each
form's `seatd-pipe` by a label:

```sh
scripts/build-pinned.sh --archive seatd-full --pipe-archive seatd-pipe-slim
proof="$(mktemp -d)" && mkdir "$proof/slim"
tar -xzf dist/rig-archive/seatd-full.tar.gz -C "$proof"
tar -xzf dist/rig-archive/seatd-pipe-slim.tar.gz -C "$proof/slim"
".toolchain/bun-$(sh scripts/bun-pin.sh)/bin/bun" scripts/product-check.ts \
  "slim=$proof/slim/seatd-pipe" "full=$proof/seatd-full/seatd-pipe"
```

`scripts/build-pinned.sh` fetches the pinned Bun and Rust into `.toolchain/`
in the tree and replaces `dist/rig-archive/`.

`scripts/product-check.ts` runs the same files once for each form named,
in separate Bun processes with separate JUnit reports. The two forms run
serially on a host: each already runs concurrent Stop scenarios, and two
such sets under Rosetta can exceed a real Stop deadline. It prints one line
per form in argument order after all finish, even when one fails. It
exits 1 unless, for every form, the launcher named is there, each of the
check's files is, and exactly its 43 scenarios ran, all passing and none
skipped. Name the full archive's `seatd-pipe` as it was unpacked: a copy or
a renamed `seatd` is the other form. The script checks only the forms it
is named and refuses to run with none; it does not itself require both, so
name both: a pass with one named says nothing of the other, and a
`SEATD_PIPE_UNDER_TEST` set around the script names none.

### The session model

`seatd-pipe`'s `agy` translator has three generated checks in `apps/pipe/src/acp`.

- `acp-session-model.service.test.ts` drives the real `runAcpSession`, with
  steering on as in production, through random orderings of what Desktop and
  `agy` can do, `agy` exiting, relaunching, failing to start and refusing
  prompts included. Its `agy` handles prompts as agy 1.5.17 was seen to
  (`_acp-model-launch.ts`): a steered prompt is taken and the one before it
  answered at once, a prompt is refused at the door while `agy` waits on a
  question or is stopping, and its answers reach the translator in the order
  written, possibly after the translator has acted. Everything that crosses an
  edge is logged in order in the run's trace (`_acp-model-trace.ts`). After every operation, and again once
  Desktop's input closes, the invariants in `_acp-session-invariants.ts` are
  checked over that trace: the protocol ones (each request answered once,
  every frame in the contract, a clean close) and the data-flow ones (every
  Desktop message reaches `agy` once and in order unless Desktop withdrew it,
  was told it could not run, or stopped it before `agy` was given it, in
  which case it has one result saying so, owed when nothing of `agy`'s ran,
  and never reaches `agy`
  (`_acp-session-stop-checks.ts`), each turn ends with one result naming its
  message once `agy` has answered every prompt of the turn, that result is an
  error exactly when `agy` refused, lost or stopped the turn's messages and
  none was given again, a message `agy` was lost holding is given again only
  if none of its turn's work reached Desktop, and every text `agy` streams
  reaches Desktop once, in order). The headers of
  `_acp-session-flow-checks.ts` and `_acp-session-outcome-checks.ts` say which
  rules come from Desktop's side and which two restate the translator.
  Each run is launched with a drawn `--model` and `--effort`, and Desktop's
  model and effort pickers act at any point: before `initialize`, during an
  open (the model's `agy` can be slow to answer one), mid-turn, after `agy`
  exited and after an open failed, with `set_model` to a model the roster
  offers or one it does not, `apply_flag_settings` with an `effortLevel` the
  model may not offer, alone or with Desktop's `ultracode` beside it, and
  `get_settings`. Its `agy` takes or refuses each
  model and level as `_acp-model-config.ts` says, in agy's words for a level.
  The picker's invariants (`_acp-session-config-checks.ts`) hold that a model
  the roster offers is taken whenever `agy` can be started, that what Desktop
  is shown names the model the running `agy` holds (read from the agent's side
  of the trace) and, once Desktop's choice is taken, that one, that no answer
  claims a model or effort `agy` refused or does not hold, and that a refused
  change's error carries `agy`'s own reason. A request counts as an open's
  when it comes right after `agy` answers the open, as the open's first for
  its option (`_acp-session-config-opens.ts`); an `agy` that refuses the model
  its open asked for counts as not started. Desktop also withdraws a message
  it sent or presses Send now on one (`update_queued_message`) at any point,
  and `_acp-session-join-checks.ts` holds that a message that can join the
  running turn (no question open and no change unanswered ahead of it) is
  given to `agy` before that turn's result. A
  second test counts, over a fixed seed, how many runs reach each interleaving
  the model names (`_acp-session-model-coverage.ts`), and fails if one is never
  reached.
- `acp-turn-background-model.service.test.ts` drives the real `runAcpSession`
  through one person's turn in which `agy` makes a step of calls, some sent to
  the background in words the translator knows or not, in the orders `agy`'s
  loop allows (`_acp-background-turn-model.ts`). It holds that the turn ends
  once `agy` replied with no card open, whatever is still running, and not
  before, that the next message is given to `agy`, and that every call's card
  is answered once. Replay a failure with
  `ACP_BACKGROUND_MODEL_SEED=<seed>`. The law the end rests on, that `agy`
  writes no step while a call of the step before has no result, is checked
  against the conversations `agy` recorded on a machine by
  `bun scripts/agy-reply-law.ts [brain folder]`, which prints counts and exits
  non-zero on a breach. Run it after `agy` updates.
- `acp-session-model-checks.service.test.ts` tests the checker alone: for each
  invariant, a hand-built trace that breaks it and nothing else, and for the
  exceptions, that each excuses only the request or message it concerns.
- `acp-agent-surface.service.test.ts` sends the translator each kind of news its `agy` driver can give
  once. Its table (`_acp-agent-surface-table.ts`) says what Desktop must be sent
  for it, and what `agy` must be told when it asked something.

**Replaying a failure.** fast-check shrinks a failing run to its shortest
sequence, and the failure ends with the command that replays it:
`ACP_MODEL_SEED=<seed> ACP_MODEL_PATH=<path> bun test apps/pipe/src/acp/acp-session-model.service.test.ts`.
The seed and the number of orderings are also in the property's name, which
the runner prints whether the test passes, fails or times out. Every runner
checks the same 5,000 orderings, with no time budget, so a pass covers that
many whatever the machine's speed. A single run that hangs fails as itself
after 10 seconds. At the default count the whole property, generation and
shrinking together, ends by a ten-minute deadline, inside CI's 20-minute leg:
reaching it fails the property, and if an ordering had failed, prints the
smallest one found so far. A count asked for with `ACP_MODEL_RUNS=<n>` is a
sweep and is not held to that deadline. A seed draws the same orderings only
on the same tree: a change to an arbitrary draws others, and a change only to
the code under test may fail one it drew before. The quiet model
(`ACP_QUIET_RUNS`, 5,000 sessions with the transcript watched and without) and
the background-turn model (`ACP_BACKGROUND_MODEL_RUNS`, 200) work the same
way.

**Sweeping before a release.** One check draws a few thousand orderings, and the
defects the model has found showed up about once in several hundred thousand.
A change to the session model, or to anything under `apps/pipe/src/acp` that
it drives, is swept once before the next release, not on each pull request:
`bun run sweep:acp-model` runs 20 fresh
seeds of 50,000 orderings each (`ACP_SWEEP_SEEDS` and `ACP_SWEEP_RUNS` change
them). It runs independent seeds in
parallel, bounded by the host's CPU count and the test worker budget.
It prints the failing seeds and replay commands and exits non-zero on
failure. Preserve that exit status; piping the run into a log filter can
hide a failure. It is separate from `bun run check`.

On Rig, use `bun run sweep:acp-model:rig` instead of starting the local
sweep. From a clean commit it submits three portable batches (7, 7 and 6
seeds) of the same tree. Each worker runs the normal sweep with 50,000
orderings per seed. All workers must succeed and report 20 distinct
passing seeds between them. This is one proof, not a second sweep.

**A violation.** Decide from the code whether it is intended. Either fix the
translator, or add the violation to `EXCEPTIONS` in
`_acp-session-model-exceptions.ts` with its condition
(`_acp-session-model-conditions.ts`, or
`_acp-session-config-conditions.ts` for the picker's): the state of the run that produces it,
read from the trace for the one request or message the violation is about, so
the same violation about anything else, or anywhere else, still fails. Give a
verdict (`intended`, with the reason the code or the protocol gives, or
`defect`, with its issue), the translator functions that decide it, and the
minimal sequence.
A test checks that every exception still happens in its state, so the table
never outlives the behavior it excuses. When a defect is fixed, its exception
goes, and the sequences that showed it move to
`_acp-session-model-regressions.ts`, which the model runs on every check.

**Adding an operation.** Add a variant to `ModelOp` and its arbitrary in
`_acp-session-model-ops.ts`. Then apply it in `_acp-session-model.ts`, logging
what it sends in the trace before it is sent, so the invariants see it in its
place. An operation whose outcome needs time to pass runs on the translator's
timer port (`AcpSessionDeps.turnTimer`, `acp-timer.service.ts`): use `timerOf` and
`waitOnTimer` or `sleepOnTimer` in the session services, and let the model's
manual clock fire it with an `advance` operation. Do not use `setTimeout`,
`Bun.sleep` or `performance.now` for a session wait; process edges such as hook
command deadlines and owned schedules keep their own clocks.

**Adding a surface row.** Add the kind of news and an example to
`_acp-agent-surface-rows.ts`. Then add its row, with the frames Desktop must be
sent, to `SURFACE` in `_acp-agent-surface-table.ts`. The model draws its agent
updates from the same examples.

What the model picker's checks do not cover: what `agy` does to its level when
its model changes (the model's `agy` keeps it), and a change answered before
`initialize` that the open then has `agy` refuse, which is answered success as a
launch flag (an `intended` exception, the owner's call).

### Parity

```sh
bun run parity
```

This replays the frozen tmux parity screens and the screen recordings in
`fixtures/` through the Rust screen engine and compares every frame. Run it
after touching `packages/screen-engine` or the screen code.

## Coding and architecture rules

These are enforced by the tools above wherever a tool can hold them; see
[`docs/architecture.md`](docs/architecture.md), [`biome.jsonc`](biome.jsonc),
[`.dependency-cruiser.mjs`](.dependency-cruiser.mjs), [`knip.json`](knip.json)
and [`sgconfig.yml`](sgconfig.yml) for the exact rules.

- **Bun only. No Node binary runs, ever.** Every tool runs as
  `bun --bun x <tool>` or through `bun run <script>`. Runtime capabilities
  come from Bun, from web-standard globals Bun ships, or from our own native
  library.
- **No runtime npm dependencies in the daemon or the gateway server.** No
  non-workspace package may appear in `dependencies`. The root
  `devDependencies` hold only the pinned workspace tools and property-test
  runner: `@biomejs/biome`, `dependency-cruiser`, `knip`, `@ast-grep/cli`,
  `typescript`, `@types/bun` and `fast-check`. The one exception is the separate browser frontend in
  `apps/web`, which carries xterm, its fit addon and Playwright as browser
  dev dependencies: the xterm packages bundle into static assets at build
  time, Playwright only drives browser acceptance tests under Bun, and none
  of them may be imported by server code.
- **The screen engine is Rust.** `packages/screen-engine` wraps rio-vt in a
  C ABI loaded through `bun:ffi`, with a surface of integers and
  caller-owned byte buffers only. There is no other native code.
- **Each rule has exactly one owner.** Biome formats and lints.
  dependency-cruiser holds every import rule. knip finds unused code.
  ast-grep holds the file suffixes and naming rules Biome cannot express.
  TypeScript checks types with `tsc --noEmit`.
- **No rule suppressions.** Do not switch a rule off in a file, add a
  disable comment, or widen an ignore list to get past a finding. If a rule
  seems to forbid what the design needs, either the design changes, or the
  rule changes openly in the same pull request, in its config, with its
  reason stated beside it.
- **Imports follow the layer map.** Features meet only in the composition
  root, through ports; domain files stay pure; `node:*` imports and
  `bun:ffi` are confined to the adapters the Bun-native policy names. When
  in doubt, dependency-cruiser's error names the rule and the document
  section that explains it.
- **Programs are described by data, not code.** Anything seatd knows about a
  program it runs (its flags, session handling, dialogs, transcript paths,
  wake text) belongs in reloadable JSON profile data: the built-in defaults
  in `default-profiles.json`, overridden field by field by an operator's
  `harness-profiles.json`, re-read on SIGHUP. New flags, model names,
  environment variables, paths and program UI changes must need only launch
  arguments or configuration, never a seatd release. No runtime code is
  loaded: profiles are never scripts, plugins or expressions to evaluate.
- **The PTY contract holds.** seatd runs the executable and arguments an
  authorized caller gives it, as an argv array, never as shell source.
  Unknown programs get a plain terminal with no profile. Do not add program
  allowlists, argument grammar checks or compiled-in UI knowledge outside
  profile data. The security invariants in [SECURITY.md](SECURITY.md) (frame
  limits, the attach token's one-seat scope, daemon-controlled seat
  identity, the environment denylist, paste-end-marker refusal) are not
  negotiable in an ordinary change.

## Test rules

- Tests check **behavior**, never which function was called or how often.
- Tests never mock our own code. The `*.memory.ts` implementations are real
  implementations of their ports, used in tests at full strength. Fakes sit
  only at the edges: the PTY, systemd, the clock and the socket.
- Each state machine (`*.machine.ts`; summarized in
  [`docs/architecture.md`](docs/architecture.md#state-machines)) is tested row by
  row in its companion `*.machine.test.ts`: every transition is a case. Change a
  machine, update its transition table and tests together.
- A test that cannot say what behavior it protects does not belong in the
  tree.
- When a change deliberately changes behavior, the tests that pinned the old
  behavior are rewritten or deleted in the same change.

## Submitting a change

### Before you start

- For anything beyond a small fix, open an issue first describing the
  problem and the change you have in mind. That is where design discussion
  happens, and it saves rework when the change touches the wire protocol,
  the PTY contract or a state machine.
- Security vulnerabilities are never public issues. Follow
  [SECURITY.md](SECURITY.md).

### Branches and commits

- Fork the repository (or branch, if you have write access) and base your
  work on the latest `main`.
- Keep each pull request small and focused on one change. A behavior change,
  its tests and its documentation belong in the same pull request; unrelated
  cleanup belongs in another.
- Commit subjects follow the conventional format used throughout the history:
  a lowercase type, a scope naming the area, then a description of the
  behavior that changed.

  ```
  feat(seats): a spawn may name its seat group
  fix(submit): refuse text holding the bracketed-paste end marker
  docs(architecture): record the decision and its evidence
  test(screen): every row of the resize table is a case
  ```

  Common types are `feat`, `fix`, `docs`, `test`, `refactor` and `chore`.
  The scope is the feature, package or document area touched, as in
  `git log --oneline`. Write the subject so a reader knows what the change
  does without opening it.

### The pull request

- Fill in the pull request template and link the issue it closes.
- One piece of work is one pull request. A small fix goes into the branch already
  open, or waits for the next one, instead of getting its own.
- Push once, when the code is finished and `bun run check:changed` passes.
- The full check must pass on Linux and macOS in CI; a second local pass
  isn't required. Use your host's CI completion notice. If none is available,
  run `bun run land:ci <PR-URL>` in the background from that checkout
  (GitHub.com, `gh` with `event listen`). It reads current checks on attach,
  reconnect and events. It reads CI jobs directly, not the combined PR
  status, so a late status update need not wait for another workflow to
  finish. It requires both platform checks in one run for the
  same head, current main and proposed merge commit. It reports a changed head, conflict, failed CI job or lost
  stream instead of treating missing checks as success. When it has to wait,
  it makes a GitHub event subscription and deletes it on the way out, also
  when stopped by a signal; one that was already there for the same PR and
  events is used and kept. An account holds at most 100. At that limit it
  says that no subscription could be made and CI was not judged. It does not
  push, approve, check other workflows or merge.
- A change to security, the wire protocol, or how a seat starts, is replaced or
  stops gets one independent review of the finished diff. Other changes need
  none, and fixes to findings aren't reviewed again. If CI fails, fix everything
  it names in one push.
- Update the documentation the change moves: `README.md` and the relevant guide
  in `docs/` for user-facing or architectural changes, and state-machine test
  tables for machine changes.
- The rules above hold with or without a review, especially: no
  new runtime dependencies, no rule suppressions, no program-specific
  knowledge outside profile data, and no weakening of a security invariant.

### Versions and releases

Programs that depend on seatd, and `seatd upgrade` itself, tell builds apart
by their version alone. So a version names exactly one build:

- A published version is never cut again. Once `v0.2.0` is released, its
  archives are what `0.2.0` means to every program that has seen it; deleting
  the release and tagging the same version on a new commit leaves those
  programs holding a different build under the same name. The release
  workflow refuses to publish over an existing release for this reason.
- A fix to a published build is a new version, however small the fix.
- The version is written in several places (the four apps' `package.json`
  files and their `bun.lock` entries, the screen library's `Cargo.toml` and
  `Cargo.lock`, `README.md` and `SECURITY.md`). `apps/cli/package.json` is
  the source; never edit the others by hand. Move them all at once:

  ```sh
  bun scripts/bump-version.ts 0.2.0   # writes every place; refuses a version not newer
  bun scripts/bump-version.ts --check # exits 1 naming any place that disagrees
  ```

  The tests run the same agreement check, so a missed place fails CI rather
  than the release workflow's tag check.
- To release, land the bump on `main` through a pull request, then push the
  tag `v<version>` on that commit. The tag starts the release workflow.
- Releases are downloaded from `https://seatd.torad.ai/releases`, a Cloudflare
  Worker in front of an R2 bucket (`scripts/downloads/`). The workflow
  publishes there first, then to GitHub as the backup, with the same files.
  Its access to the bucket is in the repository's `release` environment. If
  it fails between the two, rerun its failed job: a version already in the
  bucket is not uploaded again.
- The release workflow (`.github/workflows/release.yml`) runs the Desktop
  Stop and Gemini delivery product check (see [Tests](#tests)) on every platform it builds,
  with the pinned Bun, against both forms `seatd-pipe` ships in, each as
  unpacked from that platform's archives: the slim archive's file, and the
  full archive's symlink to the multi-call `seatd`, which the workflow
  first checks is that symlink. So the launcher that ships is the one
  checked, by either name an install can give it. It runs both through
  `scripts/product-check.ts`, which reports each form under its label and
  fails the release unless, for each, that launcher is there, each of the
  check's files is, and exactly its 43 scenarios ran, all passing and none
  skipped. A scenario added or removed changes that number in
  `scripts/product-check-verdict.ts` with it. The Intel Mac archive's
  programs run under Rosetta 2 there, as in its other checks. The release
  workflow runs only when a tag is pushed. Before a tag, the macOS packaged
  check runs the same check on the two macOS archives for each pull
  request, and no workflow checks a Linux archive: run it as
  [Tests](#tests) shows, on each platform you can. An archive is checked
  only on its own platform, so one with no such machine to hand is proven
  by the workflows alone.

## What is in scope, and what is not

Welcome changes include:

- Bug fixes with a test that fails before and passes after.
- New or corrected built-in profile data for a program, as JSON.
- Protocol-compatible improvements to the daemon, the CLI, the client, the
  screen engine and the browser frontend.
- Performance work on the PTY and screen hot path, with measurements.
- Documentation, examples and diagnostics (`seatd doctor`) improvements.
- Portability fixes that keep Linux/systemd and macOS/launchd both working.

Out of scope, and likely to be declined:

- **Weakening a security invariant**: widening the attach token beyond its
  one seat, letting a caller set daemon-controlled seat identity, removing
  frame limits, the environment denylist or paste-end-marker refusal, or
  exposing the socket to other users. See [SECURITY.md](SECURITY.md).
- **Adding Node.js or runtime npm dependencies** to the daemon or gateway,
  or a second native runtime for terminal emulation.
- **Hardcoding program-specific knowledge** (flags, model names, prompt or
  dialog text, file paths) in TypeScript where profile data can carry it.
- **Runtime code loading** of any kind: plugins, evaluated configuration,
  shell command strings. Arguments are argv, never shell source.
- Breaking wire protocol 1 compatibility without a capability-gated design
  agreed in an issue first.

## License of contributions

No contributor license agreement (CLA) and no Developer Certificate of
Origin (DCO) sign-off is required. By submitting a contribution to this
repository, you agree that your contribution is licensed under the project's
license, the MIT License (see [LICENSE](LICENSE)), and that you have the
right to submit it under that license.

## Code of conduct

Participation in this project is governed by the
[Code of Conduct](CODE_OF_CONDUCT.md).
