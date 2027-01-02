# Pipes and programs

A pipe supplies an ordered stream of process facts. A program subscribes to the facts needed to make its next decision. The daemon commits that decision before delivering the next request. A workflow is one way to arrange those subscriptions.

See [managed pipes](managed-pipes.md), [interaction identity](pipe-interaction-identity.md), [the Program SDK](program-sdk.md) and [the program runtime](architecture.md#program-runtime). The following design notes explain the pipe side of that boundary.

# Part 1: Pipes

## What a pipe publishes

A pipe seat runs any program with its caller's stdio: an agent, a test runner, a build, a dev server, a training job,
a REPL. Every pipe publishes the same stream, with nothing to turn on and one way to configure it:

- **Output**, always, raw and lossless (below), whether or not anything understands the program.
- **Processes**, always: the launcher reports every process in the seat's scope as it starts and exits, with its
  command, working directory, parent and resource use. The shell an agent spawned, the test run it started and the
  server it left running are all visible even when the program never mentions them. Polling the process tree misses
  helpers that start and end between looks (`packages/host/src/process-tree.ts` says so), so each platform records
  launches and exits through an event mechanism, and where a host cannot guarantee complete coverage the stream says
  so: an empty process snapshot never certifies that nothing ran.
- **Facts**, when the program has an adapter: typed events about what the program is doing, each with its evidence
  and its causes.
- **Actions** every client sent, and their outcomes.

Every pipe keeps this stream in a durable journal. What each consumer actually receives is narrowed by its adapter and
translators; nothing upstream is switched off. If retention ever costs too much memory or disk, that is fixed then.

### One envelope, lossless lines

Every frame is one JSON object with the same fields:

```ts
type Frame = {
  v: 2;
  source: string;    // the launcher's stable identity for this pipe
  child: number;     // the program generation; a replacement gets the next number
  seq: number;       // one sequence across the whole pipe
  at: number;        // Unix milliseconds
  kind: "output" | "process" | "fact" | "action" | "outcome" | "catalog" | "gap" | "closed";
  // the kind's own fields
};
```

Output frames are line-framed and lossless. A frame ends at `\n` and keeps it; `\r` passes through untouched, so a
redrawn progress bar stays as the program wrote it. A line longer than one frame is split into pieces marked
`partial`. A line the program leaves unfinished (`Password: `, `Continue? [y/N] `) is sent as `partial` after a short
quiet period, so a prompt is never invisible, and on exit. Beside an adapter that only reads, it is also sent when it
holds a `\r`, as the adapter takes a line there. Each frame carries text when its bytes are valid UTF-8 and base64 when
they are not. Every output frame names its descriptor (`stdout` or `stderr`), and losslessness holds per
child and per descriptor: concatenating one descriptor's frames in order gives exactly the bytes the program wrote to
it. The sequence is the order seatd observed, not a reconstruction of simultaneous writes.

Capturing output means the program writes to a pipe, not a terminal, and some programs behave differently when they
notice (a REPL that buffers its prompt, a tool that drops color). The stdio contract is its own: the launcher keeps a
program's descriptor semantics where it can, documents where interception changes them, and its tests cover terminal
detection, buffering, end of input, broken pipes, slow callers and descendants that keep a descriptor open.

A program that needs a terminal gets one from the same launcher: `--tty` has the launcher hold a pseudo-terminal and
start the program on it ([CLI reference](cli-reference.md#a-program-that-needs-a-terminal)). Nothing else about the
pipe changes. The terminal's bytes are the program's output in the same frames, its `process` frames say that it ran
on a terminal and how large, and what a client sends is typed. There is no terminal beside the pipe, and no second
stream.

A program with windows is the same again: `--window` has the launcher hold a recorder, whose pictures are the program's
output and who passes on what a client asks to be done in them
([CLI reference](cli-reference.md#a-program-with-windows)). The pipe carries the recorder's lines and reads none.

A program with no adapter gets exactly this: its output, its processes, its exit. seatd adds no meaning it does not
know.

### Where the stream lives

A program a workflow starts for itself (a stream command, a `jsonl` policy runner, a confined step, a training review)
has the same journal as any other. It is kept in `workflows.pipes` under the program root, or in the launcher's own
folder for a training review, and
[`seatd-pipe --no-seat`](cli-reference.md#a-program-its-starter-runs-for-itself) is what runs it.

Pipe Events v1 stays as it is, so its readers keep working; they refuse unknown kinds and sequence gaps
(`packages/protocol/src/pipe-events.ts`). The stream above is v2, on its own endpoint, and it is durable:

- Each frame is committed to the pipe's journal before it is published, with its sequence number; a torn tail after a
  crash is detected and cut at the last whole frame, and anything that could not be captured is a `gap` frame, never
  a silent hole.
- A reader asks for one of three things: a historical range, everything after a cursor, or a snapshot of open
  entities (turns, prompts, tasks, processes) at a committed sequence N followed by N+1 onward. A reader that falls
  behind is cut off and resumes from its cursor; it never holds up the program or another reader. There is no fixed
  reader limit.
- The journal outlives the launcher. It is found by its stable source through an authenticated binding to the episode
  and the launch receipt, so a checker that finished before anyone connected still has its result read.
- A durable consumer (the coordinator) acknowledges its cursor. Acknowledging consumption is not permission to destroy
  the journal; retention is its own decision.
- **Capture health** is tracked apart from the last frame written. A journal is sealed when the launcher closed it after
  every descriptor settled; until then it is incomplete, even if its tail looks well-formed. On a persistent append
  failure a managed launcher stops admitting input and marks the pipe unhealthy wherever it still can (the daemon, its
  socket), and no workflow accepts a result whose required evidence is missing. Any other program goes on, and the
  journal says what it lacks.
- The launcher's end is a `closed` frame. A child's exit is not the launcher's end, and a launcher lost without
  `closed` is recovered by a durable recheck, not assumed.
- **Identities.** One durable mapping ties the source, each spawned child, each committed driver generation (a model
  switch can spawn a replacement, fail, and roll back), the daemon's seat and episode, and the catalog revision in
  force. Facts and actions are pinned to the catalog revision they were made under, so a profile reload never
  reinterprets old records, and an incompatible reload or a replacement renegotiates capabilities.

## Adapters: drivers and observers

An adapter is what knows a program. It has two parts, which can share code and state:

- **A driver** owns the live protocol connection: initialization, input, requests the program makes, cancellation,
  replacement. It knows which input started which turn, because it sent the input.
- **Observers** read evidence: the driver's protocol traffic, the program's transcript, its processes, files it writes,
  its exit status. Each fact an observer produces says what evidence it rests on.

An adapter declares its **catalog**: every fact it can produce and every action it accepts, by name, each with a JSON
Schema. seatd predefines none. For agy that is turns, tool calls and their results, background tasks, subagent runs and
their output, workflow runs, plans, model and mode changes, compaction; for a training job, steps, losses and
checkpoints. A program that takes no input has a catalog with no actions, and an observer can be added without
writing a driver.

### Interaction identity

Every fact can name the entity it is about (a turn, a prompt, a task) and its causal parents:

```
action D accepted → input I entered turn T → tool calls C1, C2 → prompt P opened, answered, closed
  → turn T completed with reply R
```

A second input can join `T` or start `T2`; a turn the program started on its own has no input parent; a silent
handoff, a replayed history, an interruption and a failed prompt are each distinguishable from a successful answer.
The driver records this from what actually happened. Where the program does not let the driver establish a relation,
the fact says so, and no consumer infers it from which input was sent last.

Taking part in a turn is not owning its reply. A person can steer a running agy turn (`acp-turn-steer` supports human,
inbox and peer steers), and the agent may answer the steer instead of the brief. So when a turn ends its set of
contributing inputs is sealed, and whoever relies on the reply says which contributors it accepts: a workflow node
accepts its own attempt's inputs and steers it authorized, and a reply with foreign or unresolved contributors goes to
a decision, not into the run. The trace also covers mixed-input turns, a replacement that fails and rolls back, and
input a program carries into a later turn (Codex prepends a stopped message to the next one).

The existing bridges already track much of this: `pipe-open-turn-admission` gives even anonymous stdin input an
identity, `pipe-open-turn-ledger` separates identified results from ordering, `acp-wakeup-state` attributes self-started
turns to no one, `codex-turn-completion` matches early and late completions to their actual turn, and the daemon's
`pipe-queue-session` tells started, absorbed, dropped and uncertain input apart. A turn's reply is assembled by the
driver from the turn's own output: `agy` and Codex end a normal turn with an empty `result` string, so the result line
alone is not the reply.

### Evidence and authority

Seeing something is not the right to act on it. A transcript that looks like a subagent's can be shown on a dashboard,
but stopping that subagent needs evidence strong enough to identify it as a controllable entity (agy's subagent bindings
already distinguish three strengths of evidence, and only one permits cancellation). So every fact carries its evidence
(`protocol`, `transcript`, `process`, `inferred`), and every control action needs a capability bound to the pipe's
current generation, the entity, and the arguments it acts on. Capabilities come from the session's owner: a pipe has at
most one controlling claim (the coordinator for a session it launched, Desktop for its own), the owner grants narrower
capabilities to others, and every capability expires with the generation it names. Permissions are answered by the owner
or whoever it granted that right; an observer holds none. A question is answered through the question path, a permission
through the permission path, and a permission card is answered only for the exact call it shows.

### Interfaces

Catalogs stay open, and programs that share a concept share an **interface**: a versioned contract over facts,
actions and how they relate, not just field shapes. seatd owns the core interfaces and versions them with itself:

| Interface | What it promises |
| --- | --- |
| `process@1` | Processes start and exit with identity and parentage; output completeness; child exit versus launcher end. |
| `conversation@1` | Input is accepted, entered, absorbed, withdrawn or uncertain; it is tied to the turn it joined; each turn ends once, with its status and its assembled reply. |
| `prompt@1` | A prompt opens and closes; who may answer it; an answer is checked against the still-open request. One a subagent asked names it and may outlive the turn. Questions and permissions are distinct. |
| `task@1` | Something running beside the turns (a background task, a subagent run, a workflow run) with identity, owner, parent and lifecycle; stopping it is a separate optional capability. |
| `usage@1` | Quantity, unit, scope, cumulative or incremental, and how it was measured. |
| `drain@1` | Three separate barriers: transport drain (the action queue is empty), interaction settlement (no turn, prompt or deferred input is pending, including input a program will carry into its next turn) and safe handover (nothing from earlier work survives, such as an agy background command that outlives a clear). |
| `progress@1` | A measurement: a step, a loss, a test count. |

An adapter implements the interfaces its program actually supports, and conformance is tested on whole traces: an
interrupt acknowledgement without evidence that the turn stopped does not conform. Anyone can publish more interfaces
under their own name (`torad/experiment@1`), without a seatd release. ACP is not the foundation of any of this: it is
one adapter (for programs that speak ACP) and one translator (for editors that do).

### Kinds of adapter

- **Built in**, shipped with `seatd-pipe`: `claude-stream` (Claude Code), `agy` and `codex`, `acp` (any other ACP
  agent), and `jsonl` (one JSON object per line, named by a field the profile picks). `agy` and `codex` are not second
  implementations: they run the agent behind the bridge Desktop's sessions use, and read what that bridge draws for
  Desktop. `agy` is AGY on a terminal the pipe holds.
- **Declarative**, as profile data read at launch: framing, the catalog with each fact's rules (a regular
  expression or JSON field matches) and interfaces, and a template for each action (the profile's `pipeTurn` template
  is already one). A test runner's adapter can declare `tests` from `^(\d+) pass` and `^(\d+) fail` as `progress@1`.
- **An executable** named by the profile, speaking the contract over stdio: its catalog first, then the program's
  output and clients' actions in, facts, outcomes and program input out. Any language; `@seatd/pipe-adapter` gives
  TypeScript its types and a runner. seatd runs it as it runs any program, so the daemon still loads no code.

A profile names its adapter with `pipeAdapter`. A profile with none gets no adapter.

## Actions

Any client may read a pipe; acting on it is separate. A client that holds the right capability sends actions on the
pipe's socket or through the daemon (`sendMessage`, `fleet dispatch` and the inbox reach the same queue):

- Each action carries a caller-generated id, the source and child it expects, optionally a work id, and, when it
  targets an entity, that entity and the state it expects. Its payload is kept exactly; nothing is stamped or
  re-spaced.
- Both routes, the pipe's socket and the daemon, admit actions into one authoritative action ledger, as the inbox
  already does: an id belongs to its sender's namespace, the request's fingerprint is fixed at admission, admission is
  durable before the sender hears back, a sender that lost its connection looks the id up by either route, reusing an
  id for a different request is refused, and an uncertain action is reconciled, never sent again because its
  confirmation is missing.
- In managed mode the driver owns the program's readiness and first input, independently of anything arriving on the
  launcher's own stdin (today's relay waits for its caller's first line), and the daemon's control channel stays live
  while ordinary input is blocked.
- Ordinary actions go through one ordered queue, so the program never receives two inputs interleaved. Control actions
  (an interrupt, an answer to an open prompt, a drain) pass pending ordinary work where the program's protocol
  requires, so an action waiting on a permission can never deadlock behind it.
- Every action is answered to its sender (`accepted`, `entered`, `applied`, `refused` with a reason, or `uncertain`)
  and written to the stream as an `action` frame naming its sender, with its outcome, so every reader sees who did what.
- The socket is the owner's alone, as today, and sends through the daemon keep their token checks. Reading a stream
  never grants the right to act.

A subprocess a program starts through `seatd-pipe` gets a pipe of its own, linked to its parent's, so a tree of
processes becomes a tree of streams.

## Translators

A translator turns a pipe's stream into a consumer's protocol and the consumer's requests into actions. It declares the
interfaces, versions and actions it needs, and is refused with the missing names when a pipe lacks them; what it can do
without is listed as unavailable. Translators keep state (Desktop's needs turn ownership, every producer's task
snapshot and the clear's handshake), so they are stream processors, not field mappings.

Built in: `desktop` (Claude Desktop's stream JSON), `acp` (an ACP agent's side, so Zed, JetBrains or Neovim can drive
any seatd session through its adapter), `filter` (a subset, unchanged) and `passthrough` (the program's own bytes, for
Claude Code feeding Desktop, where nothing needs parsing twice). Declarative and executable translators work as adapters
do, and translators stack: an agy add-on can show agy workflow runs in Desktop's task panel on top of `desktop`. The one
serving the pipe's stdout runs inside `seatd-pipe`; a subscriber's runs with the subscriber.

## Testing pipes

Recordings give deterministic coverage: `seatd-pipe adapter test` and `translator test` replay a recorded session, and
a conformance kit checks every adapter's traces against its catalog and the interfaces it claims. Recordings are not
enough on their own, because what made today's bridges complicated happens live: startup handshakes, permissions that
deadlock, prompts lost on replacement. So AGY also runs against the real program in `bun run check:agy-use-cases`; and the protocol corpus and its differ compare a new path's traffic with the old one's.
