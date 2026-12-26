# Agent Fleet Recipes

Use these recipes for process supervision and messaging. For a result that must survive a lost reply, connect the worker through a [managed endpoint](Managed-Lab.md). Decide separately who can judge its output.

**Example:** Give each worker a different artifact and an independent check. Limit concurrent assignments with [batch slots](Concurrency.md), not just CPU limits. Require the checker to identify the artifact. Monitor progress with [reader grants](Observers.md); do not use the absence of terminal output as proof of success.

Copy-and-adapt recipes for running many agent CLIs under seatd. They use `claude` as the example program; other CLIs need their own arguments and automation contracts. Commands are case-sensitive camelCase. Recipes that parse output use `--json`, which goes
**before the command** (`seatd --json readScreen …`), and [`jq`](https://jqlang.org/). Shell examples are Bash.

For the full API (wire protocol, TypeScript client, every result field) see
[Agent integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md).

**Contents:** [Parallel workers](#launch-parallel-worker-seats) ·
[Resource-capped groups](#resource-capped-groups) · [Remote seats over SSH](#remote-seats-over-ssh) ·
[Reading screens](#read-a-seats-screen-from-a-program) · [Waiting on state](#wait-for-a-seat-state) ·
[Messaging](#message-an-agent) · [Turn inbox](#queue-a-turn-with-the-turn-inbox) ·
[Create-only launch](#create-only-launch-with---if-absent) · [Resume checks](#resume-without-duplicating-a-live-conversation) ·
[JSON scripting](#json-scripting) · [Agents driving agents](#agents-driving-agents)

---

## Launch parallel worker seats

Four workers on the same repository, each in its own git worktree, labelled as one piece of work so `seatd list`
groups them:

```bash
for i in 1 2 3 4; do
  git -C /path/to/project worktree add -b "task-$i" "/path/to/project-w$i" || exit 1
  seat --name "worker-$i" --work refactor-auth --group workers \
       -C "/path/to/project-w$i" --detach claude || exit 1
done
seatd list --by work
```

`seat` makes a **declared** seat. A declaration preserves the launch settings (command, folder, environment, group)
for a later `start`, so `seatd stop worker-3` / `seatd start worker-3` brings it back. `start` can also update stored
environment values. After a reboot, seatd restores eligible interrupted declared seats; it does not start every
declaration, and conversation recovery is opt-in.

For agents you'll declare once and start later, separate the two steps:

```bash
seatd declare worker-1 --provider claude --work-dir /path/to/project --work refactor-auth \
      --model opus --env "PATH=$PATH"
seatd start worker-1 --env "PATH=$PATH"
```

Arguments for the program go after `--`: `seatd declare worker-1 --provider claude --work-dir "$PWD" -- --verbose`.

> **Environment.** When you pass at least one `--env`, *only* those variables are forwarded (merged into the stored
> declaration). Without `--env`, `declare` and `start` forward your whole exported environment, which can overwrite
> stored values such as `HOME` or `CLAUDE_CONFIG_DIR`. For seats that need their own config directory, pass it
> explicitly every time: `--env CLAUDE_CONFIG_DIR=$HOME/.claude-work --env "PATH=$PATH"`. Don't put secrets in
> `--env`: argv is visible to other processes on the machine.

## Resource-capped groups

On Linux each seat already runs in its own systemd scope with per-seat caps (defaults: 4G memory high, 6G max,
800% CPU, 4096 tasks; see [Deployment](https://github.com/torad-labs/seatd/blob/main/docs/deployment.md)). A
**group** puts several seats under one shared budget:

```bash
seatd groupSet batch --memory-high 8G --memory-max 12G --cpu-quota 400% --cpu-weight 50
for i in 1 2 3; do seat --group batch --name "batch-$i" --detach ./run-eval.sh "$i"; done
seatd groupStatus batch        # caps, current use, and the seats in it
seatd seatUsage                # per-seat memory, CPU time and tasks
```

- Nested groups: `batch-nightly` lives inside `batch` and shares its budget.
- `none` removes a cap: `seatd groupSet batch --cpu-quota none`. Caps last until reboot (or the user manager stops);
  set them again from a startup script if you need them permanently.
- A cap above the operator's ceiling (`SEATD_GROUP_*_CEILING`) is refused.
- A JSON launch can ask for per-seat caps *below* the operator's per-seat caps, never above:

  ```bash
  echo '{"seat":"probe-1","argv":["./probe.sh"],"workDir":"/path/to/project","group":"batch","limits":{"memoryMax":"2G"}}' \
    | seatd --json spawn
  ```

On macOS caps are **measured, not enforced**: `groupSet` and spawn `limits` are refused, and `seatUsage` still
reports what each seat uses.

## Remote seats over SSH

`--remote` runs the *remote host's* installed `seatd` or `seat` through OpenSSH. SSH does authentication and host keys;
the remote root, tokens and environment are the remote host's own.

```bash
seat  --remote user@gpu-box --name trainer -C /path/to/project --detach ./train.sh
seatd --remote user@gpu-box --json list
seatd --remote user@gpu-box readScreen trainer
seatd --remote user@gpu-box attach trainer          # allocates a TTY
```

Put `--remote` first. Your local `SEATD_*` variables are not forwarded. Exit code 255 means SSH itself failed;
otherwise you get the remote command's exit code.

For a browser view instead, see `seatd-web link` in the [CLI Cheat Sheet](CLI-Cheat-Sheet.md).

## Read a seat's screen from a program

```bash
seatd --json readScreen worker-1 | jq -r .result.frame             # what a person would see now
seatd --json capture worker-1 --lines 2000 | jq -r .result.text    # scrollback + screen (≤128 KiB)
seatd --json status worker-1 | jq '.result.activity'               # state (working/idle/waiting/dead) and its evidence
```

Cheap change detection: pass the last hash back; an unchanged screen answers `{"unchanged":true,"hash":…}`.

```bash
hash=""
while sleep 2; do
  out=$(seatd --json readScreen worker-1 ${hash:+--since "$hash"}) || break
  [ "$(jq -r .result.unchanged <<<"$out")" = true ] && continue
  hash=$(jq -r .result.hash <<<"$out")
  jq -r .result.frame <<<"$out" | tail -5
done
```

Better than polling: subscribe to content-free events and read only when something changed. The stream starts with
an acknowledgement envelope, then one `{"event":…,"seat":…}` line per event, and can end with an error envelope.

Run `seatd --json subscribe worker-1 --until-stdin-closes` as a background child whose stdin is a pipe the script
holds open, and save its PID. Read its output one line at a time. On `exit` (or an error envelope), close the pipe and
`wait` for the child. Breaking out of a reader alone does not stop the subscription: the command only notices a
closed reader on its next write, and after `exit` there may be no next write. (Interactively, just press Ctrl-C
after `exit`.)

```bash
dir=$(mktemp -d) || exit 1
mkfifo "$dir/in" "$dir/out" || exit 1
seatd --json subscribe worker-1 --until-stdin-closes <"$dir/in" >"$dir/out" &
pid=$!
exec 3>"$dir/in"                          # hold the child's stdin open
while IFS= read -r line; do
  if jq -e '.ok == false' <<<"$line" >/dev/null; then printf '%s\n' "$line" >&2; break; fi
  case "$(jq -r '.event // empty' <<<"$line")" in
    screen-hash-change) seatd --json readScreen worker-1 | jq -r .result.frame | tail -3 ;;
    exit) echo "worker-1 exited"; break ;;
  esac
done <"$dir/out"
exec 3>&-                                 # close the child's stdin: --until-stdin-closes ends it
wait "$pid"; status=$?                  # the subscription's own exit status
rm -r "$dir"
exit "$status"
```

The events are `output`, `screen-hash-change` and `exit`; they carry no terminal text. Under load, `output` and
`screen-hash-change` notifications can be dropped until the queue drains; `exit` is not.

## Wait for a seat state

`seatd wait` blocks until the seat is in one of the states you name (default `idle,waiting,dead`) and returns the
full status, including the agent's last reply when its profile knows where transcripts live:

```bash
seatd --json wait worker-1 --until idle,waiting --timeout 45m \
  | jq -r '.result.matched, .result.status.lastAssistant.text'
```

`wait` observes seat **state**, not completion of a particular message or turn. A seat that is already idle returns
immediately, even if you just queued a message it hasn't started on yet. A seat the daemon can no longer subscribe to
can return exit 3.

- `matched` = `waiting` means the agent is asking something: read the screen and answer with `sendKey` or `type`.
- Exit **5** means the timeout passed. Exit 3 means no such seat (or no longer subscribable).
- Durations: `500ms`, `30s`, `45m`, `2h` (a bare number is milliseconds).

Waiting for several workers in parallel:

```bash
for s in worker-1 worker-2 worker-3 worker-4; do
  ( seatd --json wait "$s" --until idle,dead --timeout 1h > "/tmp/$s.done.json" ) &
done
wait
jq -r 'if .ok then "\(.result.seat): \(.result.matched)"
  else "\(input_filename): \(.error): \(.reason)" end' \
  /tmp/worker-{1,2,3,4}.done.json
```

## Message an agent

Three ways to put words in front of a program. They are not interchangeable.

| You want | Use |
|---|---|
| Type keys right now, no questions asked | `seatd type`, `seatd sendKeys`, `seatd sendKey`, `seatd-send` |
| A tracked message whose delivery you can check | `seatd sendMessage` (the outbox) |
| Queue a whole turn until the agent finishes the current one | `seatd inbox send` (the turn inbox) |

`sendMessage` queues a tracked message. The daemon selects the terminal or the program's native messaging channel.
Without `--wait`, exit 0 means accepted or deduplicated, not necessarily delivered. With `--wait`, exit 0 means
confirmed; exit 5 means failed or unconfirmed, and a connection or request failure can exit 4.

```bash
seatd sendMessage worker-1 --wait "Rebase on main and rerun the tests."
id=$(seatd --json sendMessage worker-2 --idempotency-key task-42 "Please review PR 42." | jq -er '.result.messageId') || exit 1
seatd deliveryStatus "$id"
```

- A message that is still moving may land after a `--wait` timeout: check `deliveryStatus` instead of sending again.
- `--idempotency-key` makes retries safe: the same key to the same seat returns the existing message, with its
  current state.
- Messages are stamped with the sender. `--verbatim` sends exactly your text with no stamp.
- Put options before the message text; text that starts with `-` goes after `--`.

Long, multi-line text:

```bash
seatd sendMessage worker-1 - < brief.md          # tracked
seatd type worker-1 --paste --enter - < brief.md # immediate, as one bracketed paste, then Enter
```

## Queue a turn with the turn inbox

The turn inbox holds a prompt while the agent is busy, has a draft in its input box, or is showing a question, and
enters it only when it's safe. It works for live seats whose program profile describes an input box (or a pipe
seat with an inbox).

```bash
seatd inbox send worker-1 --id review-1 --from supervisor "Summarize the failing tests."
seatd inbox pending worker-1          # what's queued, held, or entering
seatd inbox now worker-1 review-1     # move it to the front and interrupt the current turn when it can go
seatd inbox cancel worker-1 review-1  # take it back
seatd inbox stop worker-1             # interrupt the running turn (the seat keeps running)
```

On a pipe seat on an `agy` model with no turn running, `inbox stop` also reaches the person's messages the translator
holds and has not given `agy` yet: each is answered as stopped and does not run. Inbox and peer messages still run, and
so do messages held while a model switch is in progress, which only Desktop's Stop reaches.

`inbox now` can itself be refused; the message stays queued. `--wait` waits until the turn is entered, not until
the agent replies. Use a turn-specific completion signal if you need to know when that prompt finished. Programs can
also talk to `<root>/inbox/<seat>.sock` directly: one JSON object per line, described in [Agent
integration](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md#turn-inbox).

## Create-only launch with `--if-absent`

A supervisor that may run twice should never take over a seat someone else already declared. `--if-absent` creates
the declaration only if the name is free (no stored declaration and no live or in-flight seat by that name), and
refuses with `DECLARATION_EXISTS` (exit 4) otherwise, changing nothing.

Declaration and start are separate operations; `--if-absent` does not make them one transaction. Start only when
*your* declare succeeded:

```bash
if out=$(seatd --json declare worker-1 --if-absent --provider claude \
    --work-dir /path/to/project --env "PATH=$PATH"); then
  seatd --json start worker-1 --env "PATH=$PATH"
elif [ "$(jq -r '.error' <<<"$out")" = DECLARATION_EXISTS ]; then
  printf '%s\n' 'worker-1 is already claimed; leaving it alone'
else
  printf '%s\n' "$out" >&2
  exit 1
fi
```

To pick a free name automatically, retry with the next suffix **only** on `DECLARATION_EXISTS`:

```bash
n=1
until out=$(seatd --json declare "worker-$n" --if-absent --provider claude --work-dir "$PWD" --env "PATH=$PATH"); do
  [ "$(jq -r .error <<<"$out")" = DECLARATION_EXISTS ] || { echo "$out" >&2; exit 1; }
  n=$((n + 1))
done
seatd start "worker-$n" --env "PATH=$PATH"
```

(`seat` without `--name` also picks a free name, but from a roster read, not an atomic reservation; use
`--if-absent` when several launchers race.)

## Resume without duplicating a live conversation

Set `session_id` to the session ID you want to continue (for Claude Code, the conversation's UUID; `seatd
sessionInspect worker-1` lists the candidates seatd sees).

```bash
seatd resume worker-1                            # continue its own conversation
seatd resume worker-1 --session "$session_id"    # continue a specific one
seatd restart worker-1                           # stop, then start again with resume arguments
```

When `resume` knows a concrete session ID and the provider's configured session registry (for the shipped Claude
profile, `~/.claude*/sessions`) identifies a matching live process, it refuses with `SPAWN_FAILED` and
`session ID is already held by live process PID`. Nothing is stopped and the declaration is untouched; records from
dead processes don't block it.

This is a point-in-time check, not a lock, and `restart` does not perform it. Other failures also report
`SPAWN_FAILED`, so read the reason.

## JSON scripting

Put `--json` before the command. Ordinary commands print one success or error envelope,
`{"ok":true,"command":…,"result":…}` or `{"ok":false,"command":…,"error":…,"reason":…}`; help stays text, and
`subscribe` adds event lines after its acknowledgement. Some errors include `result`. Check the exit code as well as
`ok` (0 ok, 2 usage, 3 unknown seat, 4 refused/unreachable, 5 timed out): `recover` can report successful and failed
rows together and exit 4.

Every seat with its activity:

```bash
seatd --json list | jq -r '.result.seats[] | "\(.seat)\t\(.assessedActivity // .activity)\t\(.pid)"'
```

Stop every running seat in a work label:

```bash
seatd --json list | jq -r '.result.seats[] | select(.work == "refactor-auth" and (.exited | not)) | .seat' \
  | while read -r s; do seatd stop "$s"; done
```

**A supervisor that hands out tasks.** Reserve a worker for a task before the first send. Give each dispatch a
unique ID (a run ID plus a counter that increments per dispatch, never the task name, which can repeat) and use it both as the idempotency key and in the completion channel's name. Retry an
ambiguous send only to the same worker with the same key: idempotency is keyed by recipient *and* key, so the same
key sent to another worker is a new message. After a successful `seatd --json sendMessage`, record
`.result.messageId`. Release the worker only after it signals the channel for that dispatch, not merely because
`status` says `idle`. The script below runs on any Bash 3.2 or newer (including macOS's `/bin/bash`):

```bash
workers=(worker-1 worker-2 worker-3 worker-4)
pending=(lint-api fix-auth docs-cli bench-io audit-deps)
run_id="$(date +%s)-$$-$RANDOM"           # unique per run
n=0                                       # dispatch counter: one new id per task handed out
name=(); id=(); msg=()                    # per worker index: task name, dispatch id, accepted messageId
busy=1
while [ ${#pending[@]} -gt 0 ] || [ "$busy" -gt 0 ]; do
  busy=0
  for i in "${!workers[@]}"; do
    s=${workers[$i]}
    if [ -z "${id[$i]:-}" ]; then         # free worker: reserve it for the next task
      [ ${#pending[@]} -gt 0 ] || continue
      n=$((n+1)); name[$i]=${pending[0]}; id[$i]="$run_id-$n"; msg[$i]=""
      pending=("${pending[@]:1}")
    fi
    busy=$((busy + 1))
    if [ -z "${msg[$i]}" ]; then          # not yet accepted: (re)send to this same worker, same key
      out=$(seatd --json sendMessage "$s" --idempotency-key "${id[$i]}" \
              "Please do ${name[$i]}. When finished, run: seatd signalChannel done-${id[$i]}") || continue
      msg[$i]=$(jq -r .result.messageId <<<"$out")
      continue
    fi
    got=$(seatd --json waitFor "done-${id[$i]}" --timeout 1ms) || continue
    if jq -e '.ok and .result.signaled' <<<"$got" >/dev/null; then
      id[$i]=""; busy=$((busy - 1))       # finished: the worker is free again
    fi
  done
  sleep 10
done
```

A channel signal sent before anyone waits is held for the next waiter, but only in memory for the current daemon run,
and a `waitFor` that receives it consumes it. If a daemon restart or a lost `waitFor` reply must be recoverable, use
a durable completion record instead (for example, have the worker write a file named after the dispatch ID).

Clean up when finished:

```bash
for s in worker-1 worker-2 worker-3 worker-4; do seatd stop "$s"; seatd undeclare "$s"; done
```

From Python:

```python
import json, subprocess

def seatd(*args, stdin=None):
    p = subprocess.run(["seatd", "--json", *args], input=stdin, capture_output=True, text=True)
    return p.returncode, json.loads(p.stdout.splitlines()[0])

code, env = seatd("wait", "worker-1", "--until", "idle", "--timeout", "30m")
if code == 0:
    print(env["result"]["status"]["lastAssistant"]["text"])
elif code == 5:
    print("still working")
```

## Agents driving agents

Inside every seat seatd sets `SEATD_SEAT` (its name) and `SEATD_SEAT_TOKEN` (its credential). An agent running in a
seat can call `seatd` with no setup, on any seat, as a tmux pane can drive another pane:

```bash
# from inside seat "lead":
seat --name helper-1 --detach -C "$PWD" claude
seatd sendMessage helper-1 --wait "Write unit tests for src/parser.ts"
```

From a seat, the CLI uses its seat token. Pass `--root PATH` when the daemon root cannot be discovered (a seat does
not inherit seatd's own `SEATD_ROOT`). `seat --detach` uses `start`, whose launch record says `host`. To record the calling seat as requester, use a
literal `seatd spawn` request; `seatd --json status NAME` then shows it in `.result.launch.requester`.

To learn when the helper has finished that task, ask it to signal a channel unique to the task
(`seatd signalChannel helper-1-tests-done`) and wait on it with `seatd --json waitFor helper-1-tests-done`. Proceed
only when `.ok` and `.result.signaled` are both true; `waitFor` waits at most five minutes and a timeout returns exit
0 with `signaled:false`, so loop.

Use the [agent integration guide](https://github.com/torad-labs/seatd/blob/main/docs/agent-integration.md) to set up a
programmatic client.
