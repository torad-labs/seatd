# seatd

seatd is a PTY session daemon: it runs many long-lived terminal sessions ("seats") at once, in place of tmux, so that
programs and agents can drive them. It is written in Bun, with the screen parsed natively by rio-vt through a small Rust
library. Wire protocol 1 stays byte-compatible with the earlier Kotlin daemon, so existing clients need no change. Use
`docs/architecture.md` for the boundaries you change. Read the submission, security and verification requirements in
`CONTRIBUTING.md` before work; its setup steps are for a new environment.

`AGENTS.md` is a symlink to this file.

## PTY server contract

seatd runs the command and arguments its authorized caller gives it, in a PTY. Programs on PATH, absolute paths and paths
relative to the requested working directory need no profile. The socket's permissions decide who can reach seatd, and
whoever reaches it may launch: the host, a role, and a seat with its own token, which may call every verb on any seat
(seatd acts like tmux so other programs can drive seats). A seat's token names the seat and refuses it nothing. An attach
token stays scoped to its own seat. Program allowlisting is opt-in through `SEATD_EXEC_POLICY=profiles`. Arguments are argv,
never shell source.

Anything seatd knows about a program belongs in reloadable JSON profile data. Built-in profiles are defaults that
`harness-profiles.json` can override field by field on SIGHUP. Unknown profile keys warn and are ignored. Unknown programs
get a plain terminal. No lifecycle wake is sent by default. New flags, model names, environment variables, paths and
program UI changes must need only launch arguments or configuration, never a seatd release. No runtime code is loaded.

Do what the person asked. When a request can't be done the direct way, find the way that does it: restart, hand over,
queue or repair. When doing it would destroy something, such as running work or unsaved state, ask the person with the
choices, or send the question to the program upstream that can ask. Being unsure is a reason to ask, never to refuse. A
refusal is only for an invariant below, a request that can't be read, or something that does not exist, and it says what
to do instead. A test never requires a refusal outside those.

These invariants always hold:

- frame limits;
- paste-end-marker refusal;
- socket permissions;
- the attach token's one-seat scope;
- daemon-controlled seat identity;
- exclusion of seatd's own authority paths from seats;
- seats inherit the caller's PATH unless `SEATD_SEAT_PATH` overrides it;
- the environment denylist is configurable and strips `LD_`, `DYLD_` and `BASH_FUNC_` by default.

This contract supersedes older Kotlin parity requirements wherever they impose program allowlists, argv metacharacter bans,
fixed harness grammars or fixed UI data. Tests that pin those restrictions are rewritten to the new behavior. Existing tmux
sessions are left untouched; migration is separate work. Before the daemon replaces tmux on a machine, the holder is
installed independently; existing seats are proven to survive both a daemon restart and a daemon crash; reboot recovery is
proven separately; and live messaging and the watchdog are verified under load.

## Bun only, and the rules the tools hold

- **No Node binary runs.** Every tool runs as `bun --bun x <tool>` or through `bun run <script>`. No runtime npm package is
  added to the daemon or gateway server. The separate browser frontend bundles xterm and its fit addon as static assets;
  Playwright is a Bun-run browser test tool. `CONTRIBUTING.md` and `.dependency-cruiser.mjs` list these boundaries and the
  confined I/O exceptions.
- **The screen engine is Rust.** `packages/screen-engine` wraps rio-vt in a C ABI, loaded through `bun:ffi`. No Zig.
- Biome formats and lints. dependency-cruiser holds every import rule. knip finds unused code. ast-grep holds the file
  suffixes and naming rules Biome cannot express. Their configs are described in `CONTRIBUTING.md`.
- No rule is switched off in a file to get past it. A rule that seems to forbid what the design needs means the design
  changes, or the maintainers change the rule openly, with its reason.

## Building and tests

- Every change leaves the tree working. `scripts/pre-commit.sh` is the pre-commit hook: it runs Biome and ast-grep on the
  staged files only, through `bun --bun x --no-install`, so commits stay fast. Git does not track `.git/hooks/`, so link it
  with the command in that file's header.
- Quick check, while working: `rig-check`, on the committed change. It runs `bun run pre-review:rig` on a free machine,
  and answers at once when any session already checked the same content. Run it once when the change is ready, and
  again only after a fix. Without Rig, run `bun run pre-review`.
- Full check, once per change: the PR's CI, on Linux and macOS. Nobody runs the whole suite by hand, here or through
  `rig run`. A PR that reaches none of the command-ownership tests leaves them to `main`'s run
  (`scripts/ci-ownership-tests.ts`). `main` runs nothing again on content a PR's run passed with no test left out.
- Unit and integration tests check behavior, never which function was called or how often. They never mock the project's own
  code: the `.memory.ts` implementations are real, and fakes sit only at the edges (the PTY, systemd, the clock and the
  socket). Each state machine's transition table is its test table (`docs/architecture.md`). A test that can't say what
  behavior it protects is deleted.
- The Kotlin daemon this was ported from is in this repository's private history at commit `7bbbbca`, not in a public
  export. A `.kt` pointer in a comment is historical context; how to resolve one is in
  `docs/legacy-kotlin-pointers.md`.

## Landing work

- Commit only your own files, by name: `git add -- <paths> && git commit -m "<subject>" -- <paths>`. Never commit
  unrelated changes in the tree.
- Work lands on `main` by a pull request, with the whole check green and a fresh, independent review resolved.
- **Aim for under ten minutes from code written to merge.** Start the clock when the first candidate is
  ready, not after the last correction. Record both times if it takes another round. Keep fixes small.
- Start the push/PR, `bun run pre-review:rig` and (when applicable) `bun run sweep:acp-model:rig` in
  parallel on that clean commit, as separate background jobs. Never wait for the sweep or CI to request
  review. Use the host's CI completion signal; in a terminal without one use `bun run land:ci <PR-URL>`.
  Each result is independent. Don't pipe the checks through a log filter or wait on an open event stream.
- **Before requesting or starting review**, require a green `bun run pre-review` on the clean candidate
  commit. On Rig use `bun run pre-review:rig` so the worker gets the actual diff; `rig-check` is that same check, and
  its pass on that commit is the same evidence. Give the reviewer the
  SHA and result. Fix failures or stale evidence first. CI checks the merge, not the candidate; don't wait
  for it to finish before starting review.
- For state changes, test a late or repeated event against the next owner. For a checker or readiness test,
  prove it rejects the broken case. A passing happy path alone does not cover either.
- One owner drives the PR through merge. Ask for all reproducible blockers together; batch related fixes
  and review the delta and affected behavior. Hand unrelated issues to their owner with evidence. Don't
  re-run a green suite on the same inputs, refresh an unrelated base or repush for optional polish.
- On each completion, land the reviewed head as soon as the required checks and applicable proofs pass,
  before taking other work. Match the head SHA when merging. If blocked, name the blocker and work it
  immediately. Ten minutes is never permission to merge red, skip review or time out a running test.
