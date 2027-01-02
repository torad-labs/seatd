# seatd

seatd is a general, fractal reactive program platform and process supervisor — **a program for any program**, where **every node in a Seatd program can itself be a full-functioning Seatd program** — arranged in three cooperating layers:

- **Layer 0 — Process, terminal, stream & sandbox supervision (`apps/daemon`, `apps/holder`, `apps/pipe`, `apps/web`, `@seatd/host`, `@seatd/screen-engine`, `@seatd/pipe-adapter`):** Runs many long-lived terminal sessions ("seats", with PTYs held by `seatd-holder` across daemon restarts and screens parsed natively by `rio-vt` in Rust via `bun:ffi`) and structured pipe sessions (`seatd-pipe` Pipe Stream v2 journals, drivers, translators, and `bwrap`/Seatbelt OS confinement with single-turn `SEATD_BROKER_FD` grants). Wire protocol 1 stays byte-compatible with the earlier Kotlin daemon, so existing clients need no change.
- **Layer 1 — Universal reactive program kernel (`@seatd/program`, `apps/programs`, `@seatd/client`):** Compiles declarative TypeScript programs (`program`, `cluster`, `cap.program`, `cap.service`, `cap.stream`, `callerAction`, `programAction`, `reduce`, `on`, `spec`, `scope.keyed`, `awakeable`, `attach`, `fragments`) into pure `ProgramPlan` JSON data. Coordinates commands, persistent services, GPU workers, conversational agents, replaceable human/model policy menus (`choose`), batches, and **runtime-synthesized child Seatd programs** through an append-only SQLite journal (`workflows.sqlite`) with verified receipts, read-only `tap` projections, and zero-dispatch offline replay. Layer 1 contains zero hardcoded domain nouns.
- **Layer 2 — Open, extensible domain dialects (`@seatd/gym`, `@seatd/signals`, and domain extensions):** `@seatd/program` is the orchestrator language; `@seatd/gym` and `@seatd/signals` are composable dialects (like React for JS) with full bidirectional composition. `@seatd/gym` compiles multi-role environments, sealed `examiner` evaluations, `native` / `interactive` / `evaluate` lessons, repeatable `trials`, `lessonAttachment`, and read-only `trainingReview` nodes down to standard Layer-1 plans and batches; `@seatd/signals` projects authorized `tap` streams from any Seatd program into an external `SqliteSignalStore` (`signals.sqlite`) for causal model & curriculum-transfer credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), exports, and idempotent optimizer consumption. Design long-running autonomous and RSI systems as **living organisms** with a small deterministic core and immutable outer constitution (`CheckObjective`, `isSealed: true` gates) whose **topology co-evolves alongside model weights** — expanding into agent-authored child Seatd programs, specialist loops, and deterministic gates when a problem is hard, collapsing finished branches back to one receipt when easy, and graduating only the sub-programs and exercises that measurably transfer — rather than wrapping Seatd in an outer glue script or flattening it into a static linear pipeline.

Use `docs/development.md` for how to build on and extend every layer of seatd, and `docs/architecture.md` for the module boundaries you change. Read the submission, security and verification requirements in `CONTRIBUTING.md` before work; its setup steps are for a new environment.

`AGENTS.md` is a symlink to this file.

## Translator and adapter ownership

Read [rules.md](rules.md) before changing any translator, adapter or binding. Rule 1 applies to behavior.
Keep input dispatch independent of reply history. If delaying or dropping a receipt changes whether a
later, unrelated request goes through a free editor, the change violates Rule 1. Exercise that ordering.
The TypeScript ownership check audits retained capabilities and input routing. Do not add exceptions to
make a new queue, lifecycle, decision or shadow session pass. Explain any new physical I/O or correlation
capability and its retirement point in the same review.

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
- **The window recorder is Swift.** `apps/pipe/native/seatd-window.swift` is a macOS program of its own, with no
  dependencies, that `seatd-pipe --window` holds as it holds a terminal. There is no other native code.
- Biome formats and lints. dependency-cruiser holds every import rule. knip finds unused code. ast-grep holds the file
  suffixes and naming rules Biome cannot express. Their configs are described in `CONTRIBUTING.md`.
- No rule is switched off in a file to get past it. A rule that seems to forbid what the design needs means the design
  changes, or the maintainers change the rule openly, with its reason.

## Building and tests

- Use `bun run fix [FILES]` instead of `biome check --write`: it checks syntax first and skips files that don't parse.
- Every change leaves the tree working. `scripts/pre-commit.sh` is the pre-commit hook: it runs Biome and ast-grep on the
  staged files only, through `bun --bun x --no-install`, so commits stay fast. Git does not track `.git/hooks/`, so link it
  with the command in that file's header.
- **Write all the code first.** While any of it is unwritten, nobody runs a test, a type check, a lint, a build or a
  review: not the author, not a subagent. A brief to a subagent says so.
- **Then check once:** `bun run check:changed` (`rig-check` runs the same thing, so never both). It lints and tests only
  the files that changed, plus the type check. On a branch that carries other work too, name your files after it. If
  something fails, fix it and run it again: what passed is not repeated.
- **Never by hand:** `bun run check`, `bun run test`, tests of files you didn't change, or a
  second run of anything that passed. The whole suite is the PR's CI and nothing else.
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
- **The main folder stays on `main`, clean and current.** Work in a worktree, never in it. Whoever merges a pull request
  pulls it there at once. `scripts/session-main.sh` pulls it when a session starts, and names what stands in the way.
- **A small fix never gets a pull request of its own.** Commit it to the branch already open, or keep it for the next one.
  One piece of work is one branch and one pull request, however many fixes it holds. Parts written side by side are
  merged into that branch; none gets its own pull request.
- **At most one review, on the finished change.** Only a change to security, the wire protocol, or how a seat starts,
  is replaced or stops needs one. Give the reviewer the whole diff once and fix what it finds. The fixes get no second
  review. A reviewer reads; it runs nothing.
- Push once, when the change is finished and `check:changed` passes. Merge when the two required CI checks pass. If CI
  fails, fix everything it names in one push.
- `scripts/agent-checks.ts` holds agents to these rules: a hook that refuses any other check, any check by a subagent,
  and a pull request under 50 lines. `CHECKS_ASKED_FOR=1` before a command is only for a run the person asked for.
- A test for a state change covers a late or repeated event. A test for a checker covers the case it must reject.
