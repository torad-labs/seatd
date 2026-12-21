# seatd

seatd is a PTY session daemon: it runs many long-lived terminal sessions ("seats") at once, in place of tmux, so
that programs and agents can drive them. It is written in Bun, with the screen parsed natively by rio-vt through a
small Rust library. Wire protocol 1 is byte-compatible with the earlier Kotlin daemon, so existing clients need no
change. The design is in `docs/architecture.md` and `CONTRIBUTING.md`. Read them before building anything.

`AGENTS.md` is a symlink to this file.

## PTY server contract

seatd runs the command and arguments its authorized caller gives it, in a PTY. Programs on PATH, absolute paths and
paths relative to the requested working directory need no profile. The socket's permissions decide who can reach
seatd, and whoever reaches it may launch: the host, a role, and a seat with its own token, which may call every verb
on any seat (seatd acts like tmux so other programs can drive seats). A seat's token names the seat and refuses it
nothing. An attach token stays scoped to its own seat. Program allowlisting is opt-in through
`SEATD_EXEC_POLICY=profiles`. Arguments are argv, never shell source.

Anything seatd knows about a program belongs in reloadable JSON profile data. Built-in profiles are defaults that
`harness-profiles.json` can override field by field on SIGHUP. Unknown profile keys warn and are ignored. Unknown
programs get a plain terminal. No lifecycle wake is sent by default. New flags, model names, environment variables,
paths and program UI changes must need only launch arguments or configuration, never a seatd release. No runtime code
is loaded.

These invariants always hold:

- frame limits;
- paste-end-marker refusal;
- socket permissions;
- the attach token's one-seat scope;
- daemon-controlled seat identity;
- exclusion of seatd's own authority paths from seats;
- seats inherit the caller's PATH unless `SEATD_SEAT_PATH` overrides it;
- the environment denylist is configurable and strips `LD_`, `DYLD_` and `BASH_FUNC_` by default.

This contract supersedes older Kotlin parity requirements wherever they impose program allowlists, argv
metacharacter bans, fixed harness grammars or fixed UI data. Tests that pin those restrictions are rewritten to the
new behavior. Existing tmux sessions are left untouched; migration is separate work. Before the daemon replaces tmux
on a machine, the holder is installed independently; existing seats are proven to survive both a daemon restart and
a daemon crash; reboot recovery is proven separately; and live messaging and the watchdog are verified under load.

## Bun only

- **No Node binary runs.** Every tool runs as `bun --bun x <tool>` or through `bun run <script>`. No runtime npm
  package is added to the daemon or gateway server. The separate browser frontend bundles xterm and its fit addon as
  static assets; Playwright is a Bun-run browser test tool. `CONTRIBUTING.md` and `.dependency-cruiser.mjs` list these
  boundaries and the confined I/O exceptions.
- **The screen engine is Rust.** `packages/screen-engine` wraps rio-vt in a C ABI, loaded through `bun:ffi`. No Zig.

## The rules the tools hold

- Biome formats and lints. dependency-cruiser holds every import rule. knip finds unused code. ast-grep holds the file
  suffixes and naming rules Biome cannot express. Their configs are described in `CONTRIBUTING.md`.
- No rule is switched off in a file to get past it. A rule that seems to forbid what the design needs means the
  design changes, or the maintainers change the rule openly, with its reason.

## Building

- Every change leaves the tree working; see `CONTRIBUTING.md` for setup, build and checks.
- `scripts/pre-commit.sh` is the pre-commit hook. It runs Biome and ast-grep on the staged files only, through
  `bun --bun x --no-install`, so commits stay fast. Git does not track `.git/hooks/`, so link it with the command in
  that file's header.
- While working, run Biome, the rules, type checks and tests on the files you changed. CI runs the whole check
  on Linux and macOS. Use `bun run check` to reproduce it, not as a second whole-suite gate before opening a PR.
- The Kotlin daemon this was ported from lives in this repository's private history at commit `7bbbbca` and is not
  part of a public export; `.kt` pointers in comments are historical context. With that history, read it with
  `git show 7bbbbca:legacy/<path>`. A bare `.kt` pointer in a comment, such as `server/Dispatch.kt:345`, is relative to
  `legacy/src/jsMain/kotlin/ai/torad/fleet/seatd/`, and one to a test to `legacy/src/jsTest/kotlin/ai/torad/fleet/seatd/`.
  A pointer that gives only a file's name means the one file of that name under either root when the name is unique;
  where it is not (`attach/AttachTest.kt` and `events/AttachTest.kt`), the pointer gives the relative path. A `.kt`
  pointer that names no file in `legacy/` refers to the earlier host code the port replaced.

## Tests

- Unit and integration tests check behavior, never which function was called or how often. They never mock the
  project's own code. The `.memory.ts` implementations are real implementations, and fakes sit only at the edges: the
  PTY, systemd, the clock and the socket.
- Each state machine's transition table is its test table (see `docs/architecture.md`).
- A test that can't say what behavior it protects is deleted.

## Landing work

- Commit only your own files, by name: `git add -- <paths> && git commit -m "<subject>" -- <paths>`. Never commit
  unrelated changes in the tree.
- Work lands on `main` by a pull request, with the whole check green and a fresh, independent review resolved.
- **Ten minutes from the last substantive edit to merge.** Include commit, push, checks and review in that
  budget. Open the PR promptly and start any required ACP sweep alongside CI.
- **Before requesting or starting review**, require a green `bun run pre-review` on the clean candidate
  commit. On Rig use `bun run pre-review:rig` so the worker gets the actual diff. Give the reviewer the
  SHA and result. Fix failures or stale evidence first. CI checks the merge, not the candidate; don't wait
  for it to finish before starting review.
- For state changes, test a late or repeated event against the next owner. For a checker or readiness test,
  prove it rejects the broken case. A passing happy path alone does not cover either.
- One owner drives the PR through merge. On a correction, review the delta and affected behavior. Don't
  re-run a green suite on the same inputs, refresh an unrelated base or repush for optional polish.
- On each completion, land the reviewed head as soon as the required checks and applicable proofs pass,
  before taking other work. Match the head SHA when merging. If blocked, name the blocker and work it
  immediately. Ten minutes is never permission to merge red, skip review or time out a running test.
