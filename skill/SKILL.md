---
name: seatd
description: >-
  Start, watch, message and stop agent sessions and long-running programs on this machine with seatd, the daemon
  that runs every seat (it replaces tmux). Use whenever you need to start a Claude Code, Splice head (claudex,
  claude-grok...) or Codex session, a server or any long job in a terminal of its own; see what another seat is
  doing; send a seat a message; check whether a seat is working or idle; or are asked to "start a seat", "open a
  session", "message the seat", "what is that seat doing", "attach", "is it done". Covers resolve and wait, Fleet
  assignments and verification, task-signals and the turn inbox. Never start tmux for these.
---

# seatd

Every long-lived terminal program on this machine runs as a seat of seatd: its own pseudo-terminal, its own systemd
scope, a screen seatd keeps a model of, and one socket every tool speaks to. Seats survive a daemon restart. Use
`--json` on any command when a program reads the answer: one line, `{ok, command, result}` or
`{ok:false, command, error, reason}`.

## See what is running

- `seatd list`: the live seats.
- `seatd status <seat>`: what the daemon sees, each part naming its source. `activity.state` is working, idle,
  waiting or dead, and `activity.evidence` says why (CPU work, a terminal read, the program's own transcript). Silence
  alone never means idle.
- `seatd readScreen <seat>`: the screen now. `seatd capture <seat> --lines 500`: plain text of the scrollback.
- `seatd seatInfo <seat>`: its process, the foreground program and who is watching.
- `seatd attach <seat> --read-only`: watch it live. Ctrl-A then d detaches. Without `--read-only` you are typing
  into it.
- `seatd subscribe <seat> --json`: one line per event (output, screen-hash-change, exit) for a program that follows
  a seat instead of polling it. It runs until you stop it.

## Follow an existing worker

After messaging a working managed seat, use `seatd resolve --desktop <local_id> --json` (or `--session <id>`)
to identify the live seat and run. Start one owned background `seatd wait <seat> --until idle,waiting,dead --json`.
Prefer the job's own completion event when tracking a build or test. A wait can match an earlier idle state;
check the run and the intended dispatch on return or reconnect. Activity is not completion. Don't poll a
transcript, resend the task or start a replacement because of silence.

## Find your own assignment

If a manager gave this seat a fleet task, `seatd fleet current --json` reads it back: the goal and criteria labels, the
state (`pending`, `assigned`, `working` or `blocked`), unverified prerequisites (`pendingCount`), the failed or cancelled
subset (`failedCount`) and whether the token budget is used up (`budgetExhausted`), with the `id` and `attempt` that
`seatd fleet work|block|report|fail ID ATTEMPT`
take. Run it from inside the seat, for example after your conversation was compacted or when you are unsure what you
were asked to do. It reads only; it sends nothing, and nothing wakes you when the assignment changes, so run it again
when you need it. `BACKEND_DENIED` ("no active fleet assignment") means this run has none, whatever another seat or an
older run of this name had. Only the seat itself can ask: a manager's shell, with no `$SEATD_SEAT_TOKEN`, is refused.
Treat the two labels as short notes, not a full brief or authorization. Compare `revision`, not `updatedAt`, within
the same task, attempt and seat generation. On refusal, don't try another identity.

## Check what was accomplished

- For explicit Fleet assignments, a manager uses `seatd fleet attention` or `seatd fleet watch`. Assignment reserves
  a seat; only `fleet dispatch` sends the brief. A worker's `fleet report` names an artifact, not a verified outcome.
  The manager inspects it with `seatd fleet review ID ATTEMPT --repo PATH`. Only add `--check PROGRAM` for an
  explicitly trusted check. It proves that check on that commit, not deployment. Manual `fleet verify` is an attestation.
- `seatd task-signals` is opt-in, host-only observation for one run. A completion or verifier event is a reported
  assertion, not Fleet verification. It neither releases a prerequisite nor survives a daemon restart.

## Start a seat

- Any command, now: `seat --name <name> --detach <command> [args...]`, for example
  `seat --name shop-main-server --detach bun run dev`. Without `--detach` it attaches, and without `--name` it is
  named as the next section says.
- An agent session that should come back after a restart or reboot is declared, then started:
  ```sh
  seatd declare <name> --provider claude --work-dir "$PWD" --model opus --env "PATH=$PATH"
  seatd start <name>
  ```
  `--provider` is `claude`, `codex`, `bash`, or any program. For a Splice head, name the head (`claudex`) and keep its
  home with `--env CLAUDE_CONFIG_DIR=$HOME/.claude-claudex`. Pass `--env` on every later `start` too: without it the
  caller's exports overwrite what was stored. `seatd declare <name> --if-absent ...` never touches a seat that exists.
- A program that starts seats itself sends JSON to `seatd spawn --json`:
  `{"seat":"x","argv":["claude","--model","opus","the first message"],"workDir":"/path","env":{...},"remainOnExit":true}`.
  The argv runs as given, with no shell, so a message in it is data.
- `seatd resume <seat>` brings back an agent session in its own conversation. It refuses when that conversation is
  live in another process.
- Seats that share a budget go in a group: `--group <name>` on declare or start, `seatd groupSet <name> --memory-max
  12G --cpu-quota 400%`, `seatd groupStatus <name>`.

## Name and organize seats

Seats are read as a list, so a name has to say at a glance where a seat works and what it is for; a list of names
full of codes is unreadable.

- Name a seat `<project>-<worktree>-<session>`: the repository's name, the branch or worktree it works in, and what
  the session does. For example `seatd-dev-lead`, `webapp-login-form-build`, `webapp-login-form-code-review`,
  `api-main-pr42-review`, `docs-dev-main-server`. Use lower-case letters, digits and dashes.
- Put no codes in a name: no random hex, hashes, timestamps or session ids. When the name is taken, add a count:
  `seatd-dev-lead-2`.
- `seat` without `--name` names the seat this way itself, with the program as the session: `seatd-dev-claude`, then
  `seatd-dev-claude-2`.
- `seatd list` shows seats under their repository, then their work: the `--work <label>` they were started with, or
  else their branch. Give seats that do one piece of work together the same `--work` label on declare or start, and
  `seatd list --by work` shows them side by side. `--group` is for a shared memory and CPU budget, not for reading.
- A seat that has finished its work is stopped (`seatd stop <seat>`), and undeclared when it won't come back
  (`seatd undeclare <seat>`), so the list holds only work in progress.

## Talk to a seat

Use one existing route. Keep linked sessions on Desktop SendMessage and peers on their peer transport. Never
turn peer work into a user turn, type around a refusal or send a second copy over another route.

- For an authorized human or app turn on a supported seat, `seatd inbox send <seat> --id <key> --wait -` reads
  stdin. The turn inbox can hold a prompt behind a draft or dialog. Check `seatd inbox pending <seat>` for receipts.
  `accepted` is queued; `entered` is input, not an answer. Reconcile an uncertain receipt rather than resending.
- `seatd sendMessage <seat> "text"`: for a seat using the daemon's outbox. The answer `queued` means seatd
  accepted it, not that the seat got it, and it can
  still fail at the seat: send with `--wait` (exit 0 only once the seat's transcript shows it) or read
  `seatd deliveryStatus <id>` before you count on it. `confirmed` proves delivery, not execution.
- A message is typed only into an input seatd read as empty. While the input holds text, nothing is typed, that text
  is left as it is and the message waits; after 20 s it fails, and `deliveryStatus` says nothing was typed and what to
  do next. The text may be someone's unfinished turn or an earlier message the program moved back, so read it before
  you decide whether it should go: `seatd submit-draft <seat>` shows it and presses nothing where the program draws an
  input box (Claude Code), and `seatd readScreen <seat>` shows it elsewhere (Codex).
- `seatd type <seat> --paste --enter -` with the text on stdin: type text into the terminal as it is, keeping its
  lines (a long brief or a multi-line prompt). No queue and no delivery verdict.
- `seatd sendKeys <seat> Down Enter`, `seatd sendKey <seat> y`, `seatd interrupt <seat>` (Ctrl-C).
- Text already waiting in a seat's input box may be someone's unfinished turn, so look first and submit only once you
  have decided that exact text should go. `seatd submit-draft <seat>` presses nothing and prints the text, its id and
  the command that submits it; `seatd submit-draft <seat> --draft <id>` presses Enter once, and only on that same
  text (`DRAFT_CHANGED` if it changed, with the new text to read). Exit 0 means the box emptied. Each press with a
  matching id is one more Enter, so after `NOT_CLEARED` look again rather than repeat it. If the look's
  `rows read` says only the rows shown were read, the box is scrolled past the draft's start and you have read only
  its last rows; the id covers only those, and the screen cannot show you the rest either, so press only if text you
  have not read may go. Even otherwise seatd reads only the rows shown: a box may hide rows below them. A draft starting with `/` is the program's own command, and
  an open completion menu would run whatever it highlights.
- `seatd resize <seat> 200x60`: set the seat's terminal size, which every viewer sees and the program redraws for (a menu taller than the screen is cropped); put it back to its old size when done.
- Don't type into a seat another tool is running (a campaign seat, a seat someone is attached to) unless you own it.

## Stop a seat

- `seatd stop <seat>` ends it. Its declaration stays, so `seatd start <seat>` brings it back.
  `seatd undeclare <seat>` forgets it.

## When something is wrong

- `seatd doctor` checks the root, the token, the socket and the daemon, and names the one that failed.
- `journalctl --user -u seatd` is the daemon's log. `systemctl --user restart seatd` ends no seat.
- Exit codes: 2 bad invocation, 3 unknown seat, 4 refused or daemon unreachable, 5 a message that did not settle.

`seatd help` lists every command, and `seatd help <command>` explains one.
