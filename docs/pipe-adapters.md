# Pipe adapters

Status: design. Nothing here is built yet.

A pipe seat can run any program: an agent, a test runner, a build, a dev server, a training job, a REPL. What the
program prints and what it accepts are its own. An **adapter** is what turns that into something every client of
seatd understands: events out of the program, and actions into it. Today each consumer translates at the edge
([Pipe Events](pipe-events.md) tells it to), and the Codex and agy translators in `apps/pipe` do it by hand for one
consumer, Claude Desktop. This makes the adapter a capability of `seatd-pipe`: one contract, adapters that ship
with seatd, and adapters anyone writes for any program, with no seatd release.

## The contract

An adapter maps a byte stream to events and actions to bytes. It sees the program's stdout and stderr, and the
actions clients send; it emits events and the bytes to write to the program's stdin.

**Events out of the program**, each with the child, a sequence number and a time:

| Event | Fields | Meaning |
| --- | --- | --- |
| `ready` | | The program can take input. |
| `turn-started` | `turn` | The program began working on an input. |
| `text` | `turn`, `text` | Output meant for a reader, in pieces. |
| `tool` | `turn`, `name`, `input`, `status` | The program called a tool, and how it went. |
| `permission` | `id`, `request` | The program waits for a yes or no. |
| `question` | `id`, `text` | The program waits for an answer. |
| `turn-ended` | `turn`, `status`, `reply`, `usage` | The input is done: `completed`, `failed` or `interrupted`, with the reply and, where known, tokens and cost. |
| `progress` | `name`, `value` | A measurement the program reports: a step, a loss, a test count. |
| `log` | `stream`, `text` | A line the adapter has no other meaning for. |
| `error` | `text` | The program reported an error and goes on. |
| `custom` | `kind`, `data` | Anything else a program means, named by the adapter. |

The launcher adds `started` and `exited` for every child, as Pipe Events does now, so even a program no adapter
understands is seen to start and end.

**Actions into the program:** `turn` (text, or structured input), `interrupt`, `answer` (to a `permission` or a
`question`, by its id), `raw` (bytes, written as given), and `close` (end of input).

**What it supports.** An adapter declares which of these it can do: whether the program has turns, can be
interrupted, asks for permission, reports usage. A long-running server has no turns; a test runner has one turn
that ends with the process. Clients read the declaration instead of guessing, and an action an adapter does not
support is refused before it reaches the program.

A `turn-ended` reply larger than one frame is sent as `text` pieces and named by the range of their sequence
numbers, so no reply is cut off.

## Three kinds of adapter

**Built in.** Shipped inside `seatd-pipe`:

- `claude-stream`: Claude Code's stream JSON. Codex and agy run through their translators (`--codex`, `--acp`),
  which already turn their protocols into stream JSON for Desktop, so this one adapter covers all three agents
  today.
- `lines`: any program. Each line is a `log` event; `exited` ends it. This is the default when a profile names no
  adapter, so every program can be piped and observed.
- `jsonl`: one JSON object per line, each a `custom` event named by a field the profile chooses.

**Declarative.** A profile describes an adapter as data, reloaded on `SIGHUP` like every profile field, so a new
program needs configuration, not a release:

- framing: lines, JSON lines, or length-prefixed records;
- rules: a regular expression or JSON field matches, each mapped to an event with fields taken from the match;
- input: templates for each action (the profile's `pipeTurn` template is already one, for `turn`).

A test runner's adapter can map `^(\d+) pass` and `^(\d+) fail` to `progress` and its exit to `turn-ended`. A
training job's can map `step (\d+) loss ([\d.]+)` to `progress`.

**A program of its own.** A profile can name an executable as the adapter. `seatd-pipe` runs it beside the program
and speaks the contract with it over its stdin and stdout, one JSON object per line: the program's output chunks
and clients' actions go in, events and bytes for the program come out. It can be written in any language, and
`@seatd/pipe-adapter` gives TypeScript the types and a small runner. It is a program seatd runs, as it runs any
other, so the daemon still loads no code.

A profile names its adapter with `pipeAdapter`: a built-in name, a declarative adapter object, or
`{ "exec": [argv] }`. `seatd-pipe --adapter` overrides it for one launch.

## Where the events go

- **Pipe Events v2** carries an `event` frame for each adapter event beside the raw `data` frames, so a reader
  chooses raw bytes, events, or both. v1 readers keep working; they ignore the new kind.
- **A durable log.** `seatd-pipe --events-log FILE` appends every frame to a file. Pipe Events keeps only a bounded
  history for live readers; a client that must not miss anything after its own restart (the workflow coordinator)
  reads the log by offset instead.
- **The daemon** keeps getting turn boundaries and usage through `pipeReport`, now from the adapter rather than
  per program, so fleet metering works for any program with turns.
- **Actions** reach the adapter from the daemon's existing paths to a pipe seat (`sendMessage`, `fleet dispatch`,
  the inbox) and from the launcher's caller.

## Testing an adapter

An adapter is a map from a stream to events, so it is tested on recordings, never on a live program:

- `seatd-pipe adapter test ADAPTER RECORDING` replays a recorded session (the `--record` format) through the
  adapter and compares its events with the expected ones;
- every built-in adapter ships its recordings as its tests, and a project's adapter ships its own;
- a conformance kit checks what every adapter must do whatever the program: sequence order, `exited` last, no
  `turn-ended` without a `turn-started`, actions it does not declare refused.

## The Desktop translators

The Codex and agy translators stay what they are: programs that make Codex and agy look like Claude Code to
Desktop. Under this contract they are built-in adapters whose output happens to be stream JSON, and `claude-stream`
reads it. Splitting each into a program-side adapter and a Desktop writer is possible later and is not needed for
any client to use them.

## What changes

- `packages/protocol` gains the adapter contract and the Pipe Events v2 `event` frame.
- `apps/pipe` gains the adapter host, the three built-ins, the declarative engine, the executable runner and
  `--events-log`.
- `harness-profiles.md` gains `pipeAdapter`; the existing `pipeTurn` becomes the declarative adapter's `turn`
  template for profiles that name no other.
- The [workflow coordinator](workflows.md) reads adapter events from each session's log and filters them per
  workflow.
