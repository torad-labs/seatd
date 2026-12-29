# Managed pipes on wire 1

This is the low-level session interface. If you want a Seatd program to launch a worker and advance on its results, use the [managed endpoint tutorial](../wiki/Managed-Lab.md). If you only need to observe, start with [Pipe Events](pipe-events.md).

Use `managed(client, request)` from `@seatd/client/seatd-client`. `ManagedRequest`,
`ManagedReply<Op>`, `ManagedLaunch` and the capability map `MANAGED_CAPABILITY`
are in `@seatd/protocol/managed-pipes`. The client checks the capability for
each operation before sending the `managedPipe` extension verb. There is no
fallback to a PTY, a stamped message or an unregistered process. Attach tokens
are never accepted. The host or role that launches owns the session, independently
of the task assigned to it. A different role cannot inspect its private journal
location, act, cancel or retire it.

```ts
const started = await managed(client, {
  op: "launch", launchKey: "draft.1", session: "run-8:draft", seat: "draft",
  template: {
    id: "line-reader", cwd: "/work", workspace: "isolated",
    argv: ["/bin/cat"], adapter: "raw",
  },
});
```

A template is frozen with the request in the fleet database. It is not a
declaration, and ordinary seat recovery never starts it. Only a launch that asks
for it with `restore: true` is [started again](#sessions-that-come-back) when its
session is lost. `shared` uses
the named absolute directory; `isolated` creates a new private subdirectory
for this launch. It does not copy a checkout. Supply a prepared checkout as
a shared working directory when appropriate. The regular daemon launch
policy, seat environment and containment apply. With `SEATD_EXEC_POLICY=profiles`,
the daemon also resolves an executable adapter's first argument under that
policy and pins the approved absolute path before starting the launcher.
Install `seatd-pipe` beside the daemon or set the daemon's
`SEATD_MANAGED_LAUNCHER` to its absolute path. The two are separate files, so
before the first launch the daemon reads the usage of the one it finds. If it
does not offer managed sessions the launch fails with that as its `reason`, and
`seatd doctor` warns of it. A session that ends early has the launcher's own
last words in `reason`; they are kept beside its directory in `DIRECTORY.stderr`.

## Groups

A launch may name the [seat group](deployment.md#cgroup-limits-and-seat-groups) its session runs in, beside
its `template`:

```ts
await client.groupSet("batch", { memoryMax: "16G", cpuQuota: "400%" });
await managed(client, { op: "launch", launchKey, session, seat, group: "batch", template });
```

`managed-launch-group-v1` in the hello says that the daemon reads `group` here (`MANAGED_LAUNCH_GROUP_CAPABILITY`).
`seat-groups` does not: it is about `spawn`, `declare` and `start`, and daemons listed it before a managed launch could
name a group. The client sends no launch with a group to a daemon that does not list the first, and such a daemon refuses
the field itself, so a session never starts outside the group its caller named.

* On Linux the launcher's scope starts in the group's slice, `app-seatd-GROUP.slice`, with the program and all it
  starts, under the group's caps and the scope's own. It stays there when another daemon adopts the session. A launch
  without a group runs directly in `app.slice`, under its scope's caps alone.
* The group belongs to the frozen request, and the receipt repeats it. The same key with another group, or with
  none, is a `launch key conflict`. A name that is not a group's is refused as `MALFORMED` before anything is reserved.
* The terminal of a [terminal session](#terminal-sessions) is a seat of its own, which `seatd-pipe` starts in the
  same group. With a `seatd-pipe` too old to do that, such a launch fails and says so.
* Naming a group sets no cap. A group nobody has capped with `groupSet` has none.
* A workflow names one group for its whole run, and the coordinator sends it
  with every launch.
* On macOS, and on Linux without a systemd user manager under `SEATD_ALLOW_UNCAPPED=1`, sessions keep their session
  containment. The launch takes the group and `groupStatus` lists the session in it with what it uses, but the group
  limits nothing: `groupSet` is refused there with the reason.

## Sessions that come back

A launch may ask seatd to start its session again when the session is gone and its work is not finished, after a
reboot as well as after a crash or a kill:

```ts
const launch = { op: "launch", launchKey, session, seat, restore: true, template } as const;
const { episode } = await managed(client, launch);
await managed(client, { op: "progress", launchKey, episode });
```

`managed-launch-restore-v1` in the hello says that the daemon reads `restore` and answers `progress`
(`MANAGED_LAUNCH_RESTORE_CAPABILITY`). The client sends neither to a daemon that does not list it. Without the field,
nothing here applies: a lost session stays lost, and its receipt has no `restore`.

**What brings it back.** Any end but three: its program finished, the launch was retired, or somebody stopped its seat
(`seatd kill` or `stop`), also while it waits. A program has finished when it exits with code 0 by itself. So a
program that exits with another code, a signal, a killed launcher and a reboot all bring it back, and so does a
program that exits with 0 because its launcher was told to stop, as when the host shuts down. In a [terminal
session](#terminal-sessions) the program in the terminal counts, its `seatd done` ends the launch, and stopping
`SEAT-tty` ends the launch too, unless the stop is limited to the episode label that the terminal carries, which is
how the session itself ends it. A program that seatd reaches through a bridge of its own (the `codex` and `agy`
adapters) never counts as finished: only `retire`, a stop or the limit ends such a launch. A launch whose very first
start is refused is `failed`, as any launch is, and is not tried again.

**What comes back** is a new episode of the same launch: the same key, session, seat, owner, folder, arguments and
[group](#groups), under the same caps of its own scope. An `isolated` workspace is the one it had, with what is in it.
`episode`, `origin`, `source` and `directory` are new, so read them again before the next action. No input is carried
over or sent again: once the session is back, `sendMessage` with a key that an earlier episode was sent answers what
became of that one. `lookup`, `deliveryStatus` and `lineage` still answer for the earlier episodes, as long as their
journals are kept. The caps that `groupSet` put on the group do not outlive the user manager: after a reboot, the
session is in its group and the group has no caps until somebody sets them again.

**Never two at once.** An episode starts only once nothing of the one before it can still run. That is so when the
host has booted since. In the same boot, its launcher has to be gone, what is left in its scope is ended, and so is
its terminal. Until that is proven the session waits, and its receipt says what for. Where seatd has only session
containment (macOS, and Linux without a systemd user manager), a process that left its session is not found: seatd
still waits for the program itself, but not for such a process. If the launcher was killed before it could say which
process its program is, the session waits there until the host boots again or the launch is retired.

**When it stops.** The third loss in a row without progress ends it. The first start counts, and so does a start after
a reboot. seatd cannot judge the work, so its owner reports `progress`, which sets the count to 0. Only the current
episode is accepted, and only while it runs, so a late report about a lost one is refused. A start that comes soon
after the one before waits first: at least 2 seconds, then at least 8. A start refused before anything ran, as on a
full host, does not count. It is tried again after 1 second and then ever more slowly, up to every 30 seconds.

`status` is about the current episode. Whether the session comes back is in the receipt's `restore`:

| `state` | Meaning |
|---|---|
| `armed` | It comes back if it is lost. A `reason` says that it is over and what is left of it is still ending. |
| `waiting` | It is lost and will be started again. `reason` says how it was lost, or what the start waits for. |
| `ended` | It never comes back. `reason` says why. |

`starts` is how often it was started since the last progress, and `limit` the most it may be. While `restore` is not
`ended`, the launch keeps its seat and its session name.

**Ending it.** `retire` ends it for good, also while it waits or is being started. For such a launch alone, `retire`
takes any of the launch's episodes, not only the current one: the caller may not have heard yet that the session came
back. A launch that was lost before its receipt ever had an `episode` is ended with `seatd kill SEAT`.

A launch that comes back takes no `assign`: a claim belongs to one episode. It needs a `seatd-pipe` from the same
release, which records in the session's `program.json` which process the program is and how it ended.

## One owner for a program's own session

A program that keeps a conversation under an id of its own, such as Claude Code's `--resume ID`, must never run twice
on that id: the second one loads the history before the first has written its turn, and the conversation forks. Name
the launch and its session after that id, and launch before anything resumes it:

```ts
const name = `claude:${id}`;
const template = { id: "claude", cwd, workspace: "shared", argv: [claude, ...STREAM, "--resume", id], adapter: "claude-stream" };
const receipt = await managed(client, { op: "launch", launchKey: name, session: name, seat, template });
```

* The daemon reserves the session before it starts anything, and one open launch holds a session name. A launch
  under another key that names the same session starts nothing and ends nothing. Its refusal names the holder, the
  holder's status and the ways through: `session claude:ID is held by launch KEY (ready): send it a message with
  {"op":"send","session":"claude:ID","id":ID,"text":TEXT}, or launch with "takeOver": "KEY" to end it and start this
  one`. A holder that takes no message any more, as one that is `retiring` or has `exited` and does not come back,
  is named with `takeOver` alone: `session claude:ID is held by launch KEY (exited): launch with "takeOver": "KEY"
  to end it and start this one`. Another owner's launch is named as that, without its key: `session claude:ID is
  held by another owner's launch`.
* **`send`** passes a person's words to the holder. It loses nothing, and it is the way to take first:

  ```ts
  const { receipt, launchKey, episode } = await managed(client, { op: "send", session: name, id, text });
  ```

  The caller needs neither the holder's key nor its episode. The daemon hands `text` to the holder as one ordinary
  `input` action under `id`, fenced by the holder's receipt as it is now. The reply is the action's receipt and the
  launch and episode it went to, so `lookup` and `inspect` work from there. The input joins the turn that runs or
  opens the next one. `managed-send-v1` in the hello says that the daemon answers `send`.
  * **A holder that is not ready yet is waited for inside the call**: one that is starting, one that comes back
    (`restore`), and one whose work is being cancelled. The daemon looks at it again after one second, then after
    growing waits, until it takes the message, has ended, or the call's own time is over. `send` straight after
    `launch` therefore goes through.
  * **The same `id` sent again answers the first one's receipt** and reaches the program once. The daemon asks the
    holder's launcher for the id before it sends anything, so this holds after the launcher replaced its program
    too.
  * **An input the launcher refused is a refusal**, also when the id is asked again: `launch KEY refused message
    ID: driver_refused: WORDS`, with the launcher's reason and its detail.

  It refuses in words that say what works:

  | When | Refusal |
  |---|---|
  | Nobody holds the session | `no launch holds session claude:ID: launch it first` |
  | Another owner's launch holds it | `session claude:ID is held by another owner's launch` |
  | The holder has ended and does not come back | `session claude:ID is held by launch KEY (exited), which takes no message any more: launch with "takeOver": "KEY" to end it and start this one` |
  | The holder was not ready when the call's time was over | `session claude:ID is held by launch KEY (registered), which is not ready for a message yet: {"op":"inspect","launchKey":"KEY"} says when it is, and send works then, or launch with "takeOver": "KEY" to end it and start this one` |
  | The holder was still cancelling its work then | `session claude:ID is held by launch KEY (ready), which is cancelling its work WORK: send works once that is done, or launch with "takeOver": "KEY" to end it and start this one` |
  | The holder is doing assigned work | `session claude:ID is held by launch KEY (ready), which is doing work WORK: its input goes with that work, as {"op":"action"} with the work's task and workId; send works once the work is over` |
  | The id begins `daemon:` | `an id that begins "daemon:" is one of seatd's own: send the message under another id` |

* **`takeOver`** ends the holder and starts the new launch in the same call. It names the launch it ends, by the key
  the refusal gave:

  ```ts
  const started = await managed(client, { op: "launch", launchKey, session: name, seat, takeOver: "KEY", template });
  ```

  The daemon ends only the launch that `takeOver` names, waits inside the call until it is released, and then
  reserves and starts the new one. The wait is on the seats of the launch that is ended and ends with the call:
  nothing goes on after a call that was cut short. What ran in the ended launch is cut off, so `send` comes first
  where it does. A holder that comes back (`restore`) keeps that until the moment it is ended. `takeOver` belongs to
  the call, not to the frozen request: the same key sent again, with it or without, is a read and ends nothing.
  `managed-launch-takeover-v1` in the hello says that the daemon reads the field
  (`MANAGED_LAUNCH_TAKEOVER_CAPABILITY`), and the client sends no launch with it to a daemon that does not.
  * If another launch holds the session by now, nothing is ended. The launch is refused with the sentence above,
    naming the holder as it is now, and its caller decides again. Of two launches that name the same holder at
    once, one starts and the other is told of it.
  * If nobody holds the session any more, the launch goes ahead.
  * Another owner's launch is never ended: the refusal is the same with `takeOver` and without.
  * A seat name that something else has is refused before anything is ended. The new launch may take the holder's
    own seat name.
  * The answer to the launch that took the session over says what it ended, in `tookOver: {launchKey, episode,
    turn}`. No receipt keeps it: neither a later `inspect` nor the same launch sent again carries it. `episode` is
    absent when the ended launch never had one. `turn` is what the ended launch's launcher said just before:
    `running` when a turn was open, and `idle` when none was, or when the program had exited already. It is
    `unknown` whenever the launcher could not tell, and never a guess: a session whose adapter follows no turns, as
    `raw` does; one that had been given something that had not settled, so a turn may have been about to open; a
    launcher from before it reported this; and a holder that is not `ready` or does not answer, which is not asked.
  * A launch that ended the holder and is then refused all the same says so at the end of its refusal: `REASON;
    launch KEY was ended first (episode EPISODE, reply TURN)`, without the episode when the ended launch had none.
    That is so when something else took the session or the seat during the wait, and when the ended launch is still
    held by a cancel of its work: `session claude:ID is held by launch KEY (settled) until the cancel of its work
    WORK is done: cancel that work again, then launch`.
  * A holder that is not gone when the call's time is over is left to end: `launch KEY is being ended and is not
    gone yet (episode EPISODE, reply TURN): the same launch again finishes it and starts in its place`.
* An `interrupt` action to the holder stops its turn. The same key with the same request is a read, so a client that
  comes back asks again and gets the receipt.
* A client holds nothing. It is a connection to the daemon, and the program runs in a scope of the daemon's, so a
  client that is killed in the middle of a turn takes nothing with it: the turn ends in the journal, `lookup` says
  what became of its input, and the next client goes on from there.
* `retire` frees the name too, for a caller that has the holder's key and episode, and a new launch may then resume
  the id under another key.
* The hold is among the managed launches of one daemon. A program started any other way on the same id is not seen.
* A caller that has no front of its own sends the program's setup request with the action `initialize`, which
  `claude-stream` and `codex` take (see [pipe drivers](pipe-drivers.md)). Claude Code loads the plugins it was
  started with on it.

## Launches, work and delivery

* Retry **the same request** or send `{op:"inspect", launchKey}`. Keys cannot
  be reused with new arguments. The daemon commits the reservation before
  spawn. It either proves the original launcher by PID, scope and episode
  continuity, reports exit or failure, or keeps an ambiguous reservation.
  If a saved launcher dies before episode binding, the daemon stops its
  captured scope before recording `failed` and freeing the seat and session.
  A lost reply is not authorization to launch twice. Only a host inspecting
  a missing key gets `BACKEND_DENIED` / `unknown managed launch`. Another
  owner's key is always `PRINCIPAL_DENIED`, never a successful cleanup.
* A `failed` receipt with `unstarted: true` means the daemon proved that
  nothing of the launch was started: it was stopped while it asked the
  launcher what it takes, it was stopping and took no spawn, or the daemon
  that reserved the launch ended before it made the launch's scope. The same
  `launch` sent again starts it, under the same key, in the workspace it was
  given. If another launch took its seat or its session meanwhile, the answer
  is a `failed` receipt without the field that names that launch. A launch
  that comes back (`restore`) never has the field: cut off the same way, it
  stays `reserved`, and the daemon starts it again as it does a lost session.
  A `failed` receipt without the field stays failed: the daemon cannot say
  that nothing ran.
* `reserved` precedes journal registration. `registered` is distinct from
  `ready`: only the latter has the active driver's generation, child and
  action socket. Save `directory`, `source`, `episode` and `origin`. The
  private journal's stable episode field is the source UUID; the daemon
  binds it to the changing `seat_N` episode. Never forward or log token files.
* `{op:"identifyEpisode",token}` resolves a live seat token and its episode
  together. `{op:"lineage",episode}` resolves the current episode and original
  pipe episode independently of fleet. Proven adoption transfers an active
  claim while retaining the first assignment's delivery identity.
* Reserve capacity with `{op:"reserve",bundle,ids:["draft","review"]}` before
  assignment. Every unused slot counts against the same 64 visible tasks as
  ordinary fleet assignments. Repeating the bundle is a read; `release` with
  the same bundle returns unused slots. `{op:"assign",bundle,launchKey,episode,
  id,goal,criteria}` consumes one named slot and returns `{task}`. The owner’s
  launch receipt retains the latest `assignment: {id, attempt}` even after
  cancellation and archive. Check the ID and use the inspected episode when
  cleaning up after a lost assignment reply. A release before reservation
  records a fence and returns `BACKEND_DENIED` / `unknown managed bundle`.
  Late reserve returns `released: true`; a released bundle cannot assign.
* Send `{op:"action",launchKey,episode,task:{id,attempt},action}`. The action
  is a [PipeAction](../packages/protocol/src/pipe-actions.types.ts): sender is
  the launch seat; copy source, expectedChild and expectedGeneration from the
  ready receipt. Use a fresh action ID and exact payload, for example
  `kind:"input",class:"ordinary",payload:{text:" hello "}`. For a fleet
  assignment include `workId` equal to `id + ":" + attempt`. Without work,
  omit both task and workId. Fleet dispatch and sendMessage to a managed
  seat use this receiver without a stamp; messages to an assigned worker
  require the same workId. Use `{op:"lookup",launchKey,id:actionId}` for
  `{receipt}`, including after exit. A missing receipt is null. Never infer
  success from admission, or resend uncertain input with a new ID.
* `fleet dispatch` binds the exact brief to the assignment attempt. Its `messageId`
  works with `deliveryStatus` and receiver lookup. `fleet show` and a repeated
  dispatch of the same brief return the original handle even after worker exit,
  task archival or daemon restart. The daemon records the exact input before
  sending it. If the reply is lost, it reconciles against the original launcher’s
  durable journal. A missing receipt alone does not prove delivery. Reusing the
  attempt for a different brief fails.
* `sendMessage` returns an opaque `messageId` scoped to the launch. Use it
  with `deliveryStatus`, not as the receiver action ID. An exact keyed retry
  under the same work fence reads the original receipt; reusing the key on
  another launch creates a distinct message. Only the owner can read the
  status, including after restart or retirement. `send-message --wait` reads
  the same row: acceptance is queued, entered or applied confirms input
  (not turn completion), refusal fails, and uncertain is unverifiable until
  stronger evidence arrives. Status checks never resubmit input.
* Fleet consumes the launcher's private `usage.json` on change and reconciles
  before handoff and on reads. `fleet show` and snapshots expose the task's
  `tokens`, `costUsd`, `meteredMs`, latest `contextTokens` and up to eight
  `provenances`. Context is never added to burn or cost. A measurement and
  its credit commit together, keyed by source and measurement ID; the ledger
  retains full provenance. Late records follow their original generation and
  work ID, including after reassignment, archive or daemon restart.
* `report`, `cancel` and `archive` take `id,attempt,episode`. Report also takes
  `artifact` and accepts the exact recorded attempt even after the worker
  exits. After adoption a closed claim also accepts the current episode
  proven to belong to the original launch, never a replacement by name.
  Archiving a managed report frees visibility without attesting a
  check. Cancellation fences queued actions at the receiver. Raw capture
  may reuse the worker after confirmed queue abandonment; an uncertain
  write forces retirement. For a protocol driver, abandonment alone cannot
  close a turn or prompt. The daemon requires a fresh post-cancellation
  `drain` proving transport, settlement and handover, or retires the worker.
* `{op:"retire",launchKey,episode}` targets only that episode, also under
  session containment. The one exception is a launch that
  [comes back](#sessions-that-come-back), which any of its episodes names. Retry while `retiring`. `exited` alone is not
  `settled`: scope cleanup must finish before ownership is released.

## Terminal sessions

A session whose template names the adapter `"terminal"` runs its program in a terminal instead of a pipe, so
a person can take it over. The seat of the session holds a small bridge, and the program runs beside it in the
terminal seat `SEAT-tty`: `seatd attach SEAT-tty` is all it takes to type there. Both end together: a person
who quits the program ends the session, and the terminal ends with a session whose bridge died. That holds as well when
the template says `"profile"` and the program's profile names `terminal`.

```ts
template: {
  id: "writer", cwd: "/work", workspace: "shared",
  argv: ["codex", "--no-daemon"], adapter: "terminal",
},
```

The program's own transcript, never its screen, says what became of an input. Its harness profile must say
where that transcript is (`transcripts`) and which records begin and end a turn
([`terminalTurn`](harness-profiles.md)); a session of any other program is refused facts about its
turns. An input that has gone in is `entered` once the transcript holds it, and its turn ends with `turnEnded` and the
last thing the program said.

* What a person types into a running turn is a contributor named `person:GENERATION:N`, which no workflow
  authorized: a workflow that needs a turn of its own inputs alone can see that this one is not.
* An input waits while the program starts, shows a dialog or holds a person's draft. Nothing is typed over
  either, and it is offered again for as long as the session lives.
* An input whose fate no transcript can tell is `uncertain`, and is never sent twice. One of fewer than four
  characters always is, since it is inside too many others. As in any managed session, no further input goes in
  after an uncertain one.
* A turn that somebody stops at the terminal ends as `incomplete`, with no reply.
* There is no `interrupt` and no prompt action. Those are for the person at the terminal.

Codex must be started with `--no-daemon`. By default a server that all its windows share writes the
transcripts, and then none can be tied to one session.
