# Pipe adapters

Status: design. Nothing here is built yet.

A pipe seat can run any program: an agent, a test runner, a build, a dev server, a training job, a REPL. What the
program prints and what it accepts are its own. An **adapter** is what turns that into something every client of seatd
can use: the events the program has, named and typed, and the actions it takes. Today each consumer translates at the
edge ([Pipe Events](pipe-events.md) tells it to), and the Codex and agy translators in `apps/pipe` do it by hand for one
consumer, Claude Desktop. This makes the adapter a capability of `seatd-pipe`: one contract, adapters that ship with
seatd, and adapters anyone writes for any program, with no seatd release.

## The contract

An adapter maps a byte stream to events and actions to bytes. It sees the program's stdout and stderr, and the
actions clients send; it emits events and the bytes to write to the program's stdin.

**The adapter declares its own events.** seatd predefines none. Each adapter publishes a catalog: every event it
can emit, by name, with a JSON Schema for its fields. Whatever a program does that someone wants to see, its
adapter can name. For agy that is far more than turns: background tasks starting, changing and ending, subagent
runs and their output, workflow runs, plans, model and mode changes, context compaction, tool calls with their
results. For a training job it is steps, losses and checkpoints; for a dev server, requests and reloads. Every
event carries the child, a sequence number and a time; the rest is the adapter's.

**Actions are declared the same way.** The catalog lists every action the adapter accepts, with its schema: a
turn, an interrupt, an answer to a prompt, a command to a background task, or raw bytes. An action outside the
catalog is refused before it reaches the program.

**Roles, for features that work across programs.** Some of seatd's own features need to know what an event means,
whatever the program: fleet metering needs where a turn ends and what it cost, and the workflow coordinator needs
where a turn ends and when the program waits for someone. An adapter can tag events in its catalog with roles:

| Role | Meaning |
| --- | --- |
| `turn.start`, `turn.end` | A unit of work began or ended; `turn.end` names the field holding its outcome and reply. |
| `awaiting` | The program waits for an answer (a permission, a question); names the field the answer must quote. |
| `usage` | Tokens, cost or time spent, by field. |
| `failure` | Something went wrong and the program goes on. |

Roles are optional. An adapter with no `turn.end` simply has no turns, and a feature that needs turns says so
when it is pointed at that program, instead of guessing.

The launcher adds `started` and `exited` for every child, as Pipe Events does now, so even a program no adapter
understands is seen to start and end.

`seatd-pipe adapter describe ADAPTER` prints the catalog, and a client reads it from a running seat as the first
frame of its event stream, so it knows every event it can ask for before it asks. A client subscribes to the event
names it wants; the rest never reach it.

An event larger than one frame is sent in pieces and named by the range of their sequence numbers, so nothing is
cut off.

## Three kinds of adapter

**Built in.** Shipped inside `seatd-pipe`:

- `claude-stream`: Claude Code's stream JSON, with every message kind it has in its catalog: turns, text, tool
  calls and results, permission requests, background tasks, subagent output, compaction, usage.
- `acp` and `codex`: the agy and Codex protocols, read directly, with everything each one reports. The agy catalog
  includes its background tasks, subagent runs and workflow runs, which its translator already follows for
  Desktop.
- `lines`: any program. Each line is a `line` event; `exited` ends it. This is the default when a profile names no
  adapter, so every program can be piped and observed.
- `jsonl`: one JSON object per line, each an event named by a field the profile chooses.

**Declarative.** A profile describes an adapter as data, reloaded on `SIGHUP` like every profile field, so a new
program needs configuration, not a release:

- framing: lines, JSON lines, or length-prefixed records;
- events: the catalog, each event with its fields and roles, and the rules that produce it (a regular
  expression or JSON field matches, with fields taken from the match);
- actions: a template for each (the profile's `pipeTurn` template is already one).

A test runner's adapter can declare `tests` with `passed` and `failed` from `^(\d+) pass` and `^(\d+) fail`, and
tag its exit `turn.end`. A training job's can declare `step` with `step` and `loss` from `step (\d+) loss
([\d.]+)`, and `checkpoint` from the line that saves one.

**A program of its own.** A profile can name an executable as the adapter. `seatd-pipe` runs it beside the program and
speaks the contract with it over its stdin and stdout, one JSON object per line: its first line is its catalog; then the
program's output chunks and clients' actions go in, events and bytes for the program come out. It can be written in any
language, and `@seatd/pipe-adapter` gives TypeScript the types and a small runner. It is a program seatd runs, as it
runs any other, so the daemon still loads no code.

A profile names its adapter with `pipeAdapter`: a built-in name, a declarative adapter object, or
`{ "exec": [argv] }`. `seatd-pipe --adapter` overrides it for one launch.

## Where the events go

- **Pipe Events v2** carries an `event` frame for each adapter event beside the raw `data` frames, so a reader
  chooses raw bytes, events, or both. v1 readers keep working; they ignore the new kind.
- **A durable log.** `seatd-pipe --events-log FILE` appends every frame to a file. Pipe Events keeps only a bounded
  history for live readers; a client that must not miss anything after its own restart (the workflow coordinator)
  reads the log by offset instead.
- **The daemon** keeps getting turn boundaries and usage through `pipeReport`, now from the events the adapter
  tags `turn.end` and `usage`, so fleet metering works for any program with turns.
- **Actions** reach the adapter from the daemon's existing paths to a pipe seat (`sendMessage`, `fleet dispatch`,
  the inbox) and from the launcher's caller.

## Testing an adapter

An adapter is a map from a stream to events, so it is tested on recordings, never on a live program:

- `seatd-pipe adapter test ADAPTER RECORDING` replays a recorded session (the `--record` format) through the
  adapter and compares its events with the expected ones;
- every built-in adapter ships its recordings as its tests, and a project's adapter ships its own;
- a conformance kit checks what every adapter must do whatever the program: every event it emits is in its
  catalog and matches its schema, sequence order, `exited` last, no `turn.end` without a `turn.start`, actions
  outside its catalog refused.

## The Desktop translators

The Codex and agy translators make Codex and agy look like Claude Code to Desktop, so their output is shaped
like stream JSON and loses what Claude Code has no message for. The `acp` and `codex` adapters read the programs'
own protocols instead, and the translators keep serving Desktop. The translators already parse those protocols, so
the adapters share that parsing with them rather than starting again.

## What changes

- `packages/protocol` gains the adapter contract (catalog, roles, events, actions) and the Pipe Events v2
  `catalog` and `event` frames.
- `apps/pipe` gains the adapter host, the built-ins, the declarative engine, the executable runner, `adapter
  describe`, `adapter test` and `--events-log`.
- `harness-profiles.md` gains `pipeAdapter`; the existing `pipeTurn` becomes the declarative adapter's `turn`
  template for profiles that name no other.
- The [workflow coordinator](workflows.md) reads adapter events from each session's log and filters them per
  workflow.
