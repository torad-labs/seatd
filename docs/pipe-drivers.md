# Pipe adapter contracts

The [v2 launcher](pipe-stream.md) owns one child stream for regular, selected and
[managed](managed-pipes.md) launches. The journal and the optional Pipe Events socket
subscribe to it. Neither starts a program. A missing recorder does not select a different
implementation of Desktop.

For each Desktop generation the native translator reads caller actions on the program side of the
relay. That means a held or withdrawn line is not a delivery. A proposed replacement may produce
output, but it cannot take the action socket until the launcher commits that replacement. A rejected
replacement cannot claim it later. Each program gets its own pending questions and decoder.
If the relay cuts a blocked stdout read, it retires the old program's questions and turn without
interpreting an unfinished line as a result.

Native messages are admitted at the writer. The ledger records the action before the write, but
entry needs both a successful write and the program's acknowledgement. An echo can arrive first.
A daemon line handed back during a switch has no receipt; a retry of an already dispatched line
recovers its receipt without writing to the replacement.

A native stream already speaks Desktop's protocol: preserve its envelopes, UUIDs, optional
blocks and control exchanges. Desktop's own lines are read too, on the program's side of the relay: its
answer settles a prompt, a message the program gives back is `withdrawn`, and the reply to a request for the
window's size is a `usage` fact. What the session has used is counted from these facts and from nothing else, also
when the launch has no journal, and reported to the daemon for fleet accounting. Desktop never sees a frame a bridge
writes for seatd alone (`seatd_told`). For other protocols the `desktop` translator synthesizes
the supported frames from negotiated facts; it cannot invent native-only extensions. With an explicit
`--translator desktop`, a successful reply is available in `result`. Native Desktop already has the
reply in its transcript and gets an empty result string.

## Running a driver

```sh
seatd-pipe --adapter agy -- agy --model claude-antigravity--gem-4-carbon
seatd-pipe --adapter codex -- codex
seatd-pipe --adapter acp --translator acp -- some-agent --acp
seatd-pipe --pipe-profile /path/to/profile.json -- /path/to/program
```

These explicit driver commands run standalone and negotiate before starting the program. `agy` and
`codex` run the program behind the same bridge a Desktop session gets, so an agent behaves the same
wherever it runs; name the program itself, and give it the options Claude Code would get, such as
`--model`.
`acp` is for any other agent that speaks the Agent Client Protocol: the command after `--` is the protocol program.

`agy` and `codex` read their bridge's output as Claude Code's stream, as `claude-stream` does. AGY always runs on a
terminal the pipe holds, for Desktop and for any other caller: there is no second way to drive it. A caller that opens
with its first message instead of `initialize` has the session opened for it.

Use
`--stream-v2 NEW_DIR` to choose the journal. Omit the translator to get `filter`
for a selected adapter. Without any selection, the ordinary launcher still registers
with the daemon when available. The native Desktop translator preserves the original program bytes.

Select `claude-stream`, `agy`, `codex`, `acp`, `raw`, or a JSON adapter object.
Supply JSONL field selection, a declarative definition or an executable in a resolved
profile's `pipeAdapter`. The profile is read at launch and stays as it was read; SIGHUP goes to the
program like any other signal. For native Claude stream JSON, use replayed user messages:
without a matching UUID or identified result the driver cannot certify entry.

What an adapter cannot read costs that line and nothing more. It is recorded as the program wrote it,
an `unreadable` gap says how many there were and why the last one was not read, and reading goes on.
An adapter that stops, or will not start, leaves an `adapter-stopped` gap, and the program runs to its
own end without it; only a managed program is ended, since nothing could act on it any more. A
program that reads no more input leaves a `dropped` gap and is read on. In both cases what a client
sends from then on is refused, with the reason. A translator that stops is said on stderr, the
program gets the end of its input, and a launch whose program succeeded exits 1, because its caller
did not read everything.

A message waits until the program is known to have taken the one before it. Where the program never
says so, it waits no longer than the end of the next turn, or than the client stays: once the client
hangs up all it sent goes in, and then the end of the input. A change of a setting is always waited
for, since what follows is meant for it. An agent spoken to over a protocol, which
hangs up at that, finishes its turn first. Only a managed launch keeps waiting for the proof.

A program that tells what its model writes as it writes it does so with `said` (`conversation@1`): the turn,
`text` or `thinking`, and the next piece. The turn's end still says what the reply was, so a reader that
wants only that can ignore the pieces. They are not flushed to disk one by one, as the end is. A piece with
`isEnd` ends the message it is of: what the model writes next is another. A call, and the turn's end, need no
such mark. A `usage` fact may name its `model`, the `limit` of what it measures and the tokens by kind
(`parts`).

A `promptOpened` fact names the `agent` when a subagent asked. Such a prompt can stay open after its turn ended, since
a background subagent goes on, so it neither keeps the turn open nor puts the turn's reply in doubt.
So can one asked while no turn ran, as whether to restart `codex` is: it carries `isBetweenTurns`. `secretAnswers`
names the answers the program asked for as secrets. The program is given them. The journal and the action ledger
keep `[secret]` for every answer to such a prompt, and for one that names no prompt the program is known to have asked. A workflow's own run record keeps the answer it was told to give.

A message is in one turn. A program that is lost before it did anything with it gives it back: `requeued`, also
when it had `entered` or was `absorbed`, and its turn ends `requeued` too. The turn that runs it next answers it.

`tool@1` reports the tool calls of a turn: `toolStarted` with the call's id, tool and input, and
`toolEnded` with `ok`, `error` or `lost` and what the tool said. `task@1` describes work with its own
lifetime and, when the program supplies one, a `title`. A foreground command is a tool call.
When AGY also tracks a separately stoppable row it reports a task of kind `foreground`.
That row is not in the background list. A task left behind by the call has its own identity.
A row shown for progress alone never grants Stop. A `turnEnded` that did not succeed has no `reply`, and a
`detail` with what the program said of it. `agy` says that it could not go on, as when its quota is
spent, in the text of a turn that ends like any other; the `agy` adapter reports that turn as failed.

`claude-stream`, `agy` and `codex` also report these facts, which belong to no core interface:

| Fact | Payload |
|---|---|
| `plan` | The whole plan each time it changes: `steps`, each with a `title` and a `status`, and the `turn`. |
| `settings` | What changed of the model, effort and permission mode (null for one held no more), and `from`: `session` for what the session was started with or told to use, `program` for what the program says it uses. |
| `session` | What became of a setting asked of the program, by its `action`: `status` is `ready` once it is in force, or `failed` with the program's reason in `detail`. |
| `compaction` | `status` (`started`, `finished`, `failed`, or `abandoned` when the turn ended first) and the `turn`. |
| `taskStopRefused` | The `task` and `action` of a stop that did not happen, and the program's reason in `detail`. |

The action `stop_task` with `{"task":"…"}` stops one open task and leaves the turn alone. It is `applied` only
when the program says that task was stopped, and `refused` when it says it cannot, or the task ends by itself first.

A Desktop running inside the AGY session can also interrupt a message waiting for the agent or a prompt
the agent still holds after its reply. The embedded session keeps client message UUIDs separate from
generated action IDs: a message cannot consume a Stop or settle its receipt. A retry that sees a carried
command exit before its watcher does reports it stopped only if a signal was known to have reached it.
On resume, Desktop can ask the session to look up a row from before
the reconnect. The session verifies the original command's ownership before acting. A missing or uncertain
record never lets it signal a different command. Neither operation is available to a separate adapter client.

A command `codex` runs is a task, in its turn and when it is left running after it, and stopping it ends the
processes it started and leaves the turn alone. A step of `codex`'s with no terminal, such as a wait on a subagent,
stops only with its turn, so stopping it opens a `question` whether to stop that turn. A question from one of `codex`'s connectors opens a prompt like
any other: with fields to fill in it is a `question`, and without, a `permission`. A workflow
`agy` runs is a task of kind `workflow`; `agy` has no way to stop one alone, so that is refused.

### Managed contract

The daemon invokes `seatd-pipe --managed-v2 NEW_DIR --name NAME --root ROOT [--group GROUP] [--record-program] -- PROGRAM ...`
inside the reserved scope, which is in the group already when there is one, with `SEATD_MANAGED_ADAPTER`, `SEATD_MANAGED_SOURCE`
and `SEATD_MANAGED_EPISODE`. No second registration, scope escape or unseated fallback
is attempted. The child never receives caller stdin. Registration creates the two
private sockets, `owner.token` and the launch receipt. The child number advances
on spawn. The committed driver generation advances on acceptance: for ACP after
`initialize` and a successful session open, for an adapter that only reads as soon as the program
has started, for every other adapter after driver initialization. A startup refusal
does not enter queued input. The daemon retains the durable seat-to-source binding.

Use the [action socket](../apps/pipe/src/actions/README.md) or the daemon's managed
action operation, not both with different IDs for the same request. An ordinary
`input` has payload `{"text":"exact text"}`. One meant only for the turn that runs names it as `turn` in the payload and
as its live target, and is refused once that turn is over; an adapter takes it if its catalog gives `input` a `turn`
property, as `claude-stream` does. `agy`, `codex`, `acp` and `terminal` cannot promise that a running turn takes it, so
they refuse it. An input's action ID identifies it; the
turn's opener, contributors and unconfirmed inputs distinguish entry from dispatch,
a steer from a new turn, and a self-started turn from a reply. A turn the program starts with a message of its own, as
Claude Code does when a plugin submits a prompt, has opener `null`, and ends at the result that names the message. `claude-stream` opens a turn at the first line that
names its message: the `init` line Claude Code writes as the turn begins, before the model has said a word, so a turn can
be interrupted while the model is still silent. A turn of the program's own runs and can be interrupted like any other,
also while an input waits for the turn after it. Only adapter evidence
refines an uncertain write to `entered`. A matched terminal fact carries the reply
assembled from protocol output. A successful signal or interrupt acknowledgement
does not by itself prove a turn stopped.

Answer a question with `answer_question` and a permission with `answer_prompt`.
These are control actions; include the generation and live prompt target and copy
`native`, `prompt`, `call` and `callFingerprint` from the open card. Supply either
`answers` or a `decision` of `allow` or `deny`. A question takes `answers`, or `deny` from somebody who gives none: it
is then `withdrawn`, since nobody answered it. The owner can grant delivery of one
exact decision; the delegate cannot choose a different call or decision. Use
`interrupt` with the live turn target and `{"turn":"…"}`. A `drain` returns transport,
settlement and handover independently. Partial process coverage prevents asserting
handover. The private `usage.json` projection follows committed input, turn, prompt
and usage facts. Spend is a session's running total, so two totals share a `scope` only while nothing between
them breaks the comparison, and only their difference is billed. Attempts bind to work ID, or input ID when no work was supplied.
What a program spent on work of its own, even during somebody's turn, is on nobody's account (`unassigned`).
Metering never decides whether an input entered or a reply succeeded.

### Translators and checks

Set `pipeTranslator` to a name, object, or a stack (array, base first). Required
interfaces and actions are negotiated together; failure names the missing capability.
The `acp` translator serves an editor; `desktop` synthesizes Desktop protocol frames.
An editor is told the modes it may set in the answer to `session/new`, and sets one with `session/set_mode`. The
modes of an ACP agent are its own, so `session/new` is answered once that agent has opened its session.
`set_model`, `set_effort` and `set_mode` reach every program of `claude-stream`, `codex`, `agy` and `acp`, and a
refusal carries the program's own words.
`initialize` sends a program of `claude-stream` or `codex` its own setup request, for a caller that has no front
which sends it. The program is asked once: whoever asks while it has not answered is given that answer, and whoever
asks after its yes is told so at once. It is settled as a `setup` fact, `ready` or `failed` with the program's own
words, and its receipt as `applied` or `refused`. What the program answered with is not copied into the fact: it is in
the journal as the line the program wrote, like all its output. A receipt waits for that answer only under an adapter
whose catalog has the `setup` fact.
`desktop` lets a call run only when Desktop approved exactly the call its card showed: an edited argument, another
call's id or an error refuses it. A refusal preserves the distinction between the person's decision, an unavailable
card and a different call or input. None grants permission. A call whose `input` is missing or clipped is refused
without a card, since nobody could see what they approve.

The `filter` translator accepts one JSON client line like
`{"id":"u1","name":"input","payload":{"text":"hello"}}`. A message that does nothing is answered
with `{"kind":"refused","id":"u1","name":"input","reason":"…"}`: one that is not such a line, names
an action the program does not take, has a target without a kind and an id, uses an id again for
another action, or was not admitted. The `filter` client also gets process events. Its object form accepts
`facts`, `interfaces`, `actions`, `requiredInterfaces`, `requiredActions`,
`shouldForwardOutput` and `shouldForwardOutcomes`. Filtering changes the projection,
not the journal. `passthrough` preserves native bytes. With a Claude stream adapter
it keeps the native user UUID and forwards the original line. All such a client writes goes in as it
wrote it and in that order, also what cannot be recorded or adapted, and none of it waits for a word
of the program: a client that speaks the protocol queues for itself. With any other adapter the
client's bytes go in as they are. `acp` and `agy` refuse `passthrough`, since both sides would speak to
the program; use the `acp` or the `desktop` translator there.

An executable translator uses `{"kind":"executable","argv":[...]}`. It emits its
requirements first, then answers each numbered `open`, `stream`, `client`, `replace`
or `close` request with one JSON line containing the same `sequence`, an array of
`frames` and an array of `actions`. An executable adapter or translator has 30 seconds for each
answer, or the `timeoutMs` of its definition. One that takes longer is ended, and the last line of
its stderr goes into the reason. A declarative translator has `kind:"declarative"`,
`requirements`, `onFact` frame templates and `onClient` action templates; see
[the composition examples](../apps/pipe/src/translators/translators-composition.service.test.ts).

```sh
seatd-pipe --check --v2 NEW_DIR --adapter codex --translator filter -- codex
seatd-pipe adapter test codex NEW_DIR
seatd-pipe translator test filter NEW_DIR
seatd-pipe translator test passthrough fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl
```

The live check runs the actual command. Drive it with the selected client protocol
and close stdin when done. The check requires a sealed, gap-free capture and readiness;
conversations additionally need confirmed entry and an isolated successful reply for
every input. The ordinary Desktop `--check` scenarios remain separate.

Adapter replay takes a built-in name or profile file and a complete single-generation
journal: its directory, or its file when it has only one. It replays dispatched actions and program output, compares the causal facts
and checks the exercised interfaces. `--conformance` additionally requires evidence
for every declared core interface. Translator replay takes a name or profile and
renders a complete journal, or compares both directions of native Desktop and passthrough
against a `--record` corpus. A divergent Desktop synthesis exits nonzero and reports
the first differing position, never the private frame bodies.

## Driver interface

Open one adapter for one pipe source. Initialize its driver with the committed positive generation.
Serialize actions and output in source order. Give the driver only authenticated, authorized actions.
The ledger owns admission, durability, capability checks and retries. The adapter checks the live
generation, declared payload and native target. For Claude, pass the controlling principal at open.

Send each ordered string in a driver result's `input` to the indicated generation, with its newline.
Dispatch means handoff to this writer. It does not establish a successful write or entry. On failure
retain the uncertainty and retire the generation. A successful interrupt response still needs evidence
of a stopped turn. Send decoded program text chunks to `driver.receive`. An adapter without actions only
reads its program: open each program through its `reader` instead, and give the chunks to `receiveNow`.
Mark a last unterminated line with `isFinal`. Keep the retirement facts returned by `replace` before
recording facts from the new generation. Close the driver on every exit, including errors.
If a line handler throws, that line is passed over, the facts made from it by then stand, and the
result's `unread` says so when it is worth saying.

Each fact has an id unique within the source, causal parent fact ids, generation, catalog revision,
name, evidence and object payload. Journal ordering and source identity belong to the enclosing stream.
Check the catalog using `isAdapterCatalog`, check individual facts using `isCatalogFact`, then run
`verifyInterfaceConformance(facts, catalog.interfaces)` on the complete ordered recording. Include a
case for each claimed core interface. Core names and payloads are in
[CorePayloads](../packages/protocol/src/pipe-interfaces.types.ts).
A failure identifies the first bad index (length at EOF), reason and offending prefix. Domain names
such as `torad/experiment@1` appear in `unchecked` for their publisher's own behavioral verifier.

## Selecting a profile

`openAdapter` opens the adapter that a definition names, for one owner. A changed definition needs a new
catalog revision. A missing or null `pipeAdapter`, or `"raw"`, opens nothing. Use `"claude-stream"` for
native stream JSON with user echoes enabled, `"agy"` or `"codex"` for those agents behind their bridge,
and `"acp"` for any other ACP JSON-RPC agent.
An input UUID echo or an identified result binds entry. Without either, a write alone remains unconfirmed.
The adapter retains early reply text until ownership is known. An ambiguous success ends as
`incomplete`. Native prompt IDs must be unique within a generation because cancellation names only the ID.
Use `{"kind":"jsonl","field":"event","catalog":...}` to select a named object by one top-level field.

For a line-oriented test runner, this is a complete profile value.

```json
{
  "pipeAdapter": {
    "kind": "declarative",
    "framing": "line",
    "catalog": {
      "adapter": "tests",
      "revision": "1",
      "interfaces": ["progress@1"],
      "evidenceKinds": ["process"],
      "facts": {"progress": {"type": "object", "required": ["metric", "value"]}},
      "actions": {"run": {"type": "object", "required": ["suite"]}}
    },
    "rules": [
      {"regex": "^(\\d+) pass", "name": "progress", "evidence": "process", "payload": {"metric": "pass", "value": "{number:1}"}},
      {"regex": "^(\\d+) fail", "name": "progress", "evidence": "process", "payload": {"metric": "fail", "value": "{number:1}"}}
    ],
    "templates": {"run": {"suite": "{suite}"}}
  }
}
```

With `"framing":"jsonl"`, replace a regex with a field match such as `"match":{"job.state":"done"}`.
A whole string such as `"{job.step}"` selects a value, preserving its JSON type. In a longer string
each placeholder is put in as text. Line captures use their number or their name, as in
`(?<loss>\\S+)` and `"{loss}"`. A `number:` prefix converts a numeric string. A field the line does not
have, such as an optional group that did not match, is left out of the payload. Any metric name may be
used in `progress`; `step`, `pass` and `fail` are whole counts. Substitution never evaluates code. An
action template that is a string is written as plain text with `"framing":"line"`, and as one JSON
value per line otherwise. Profiles and their regular expressions are operator-controlled.
Descriptors support JSON Schema object type, required names and property types, with optional descriptions.
Unsupported validation keywords are rejected.

A declarative or JSONL adapter whose `actions` is empty only reads the program. The action socket then serves it as
one without an adapter: `interrupt` sends SIGINT, `input` types its text, and it takes both as soon as the program has
started. With `--translator passthrough` the launch is an ordinary one with a reader beside it: the program has its
seat, its caller's stdin and its own stdout and stderr, and the facts are in its journal. A session Claude Desktop
started, and a managed one, keep the launch they have.

Many test runners report on stderr, as `bun test` does. A declarative adapter that only reads can have that output
too, with `"shouldReadStderr": true` beside `rules`. Each output keeps its own lines, and the facts come in the order
the journal records the two. For a declarative or JSONL adapter that only reads, a line also ends at a carriage return,
so a progress bar that redraws one line is read as it goes. The unfinished last line of an output that was cut is not
read.

What a program prints doesn't say for certain that it ended, or how. Its launcher knows, and records it for an adapter
that only reads when the catalog has all four facts of `process@1`, `processStarted`, `processExited`, `outputClosed`
and `launcherClosed`, and `process` among its `evidenceKinds`. They are about the program itself, not about what it
starts. A program that a signal ended has the exit code a shell gives it, 128 and the signal's number. `launcherClosed`
is the last fact and comes once, when the launch is over, so a workflow can wait for it. A launch whose scope could not
be made starts its program a second time: each start and exit is told, and the close comes after the last. The wait
fails if an output was cut, as the cut leaves a gap in the journal before it. A launcher that was killed tells no end at
all, and the wait then lasts until its deadline.

A declarative adapter can add facts of its own there, with `atEnd` beside `rules`: a list of `name`, `evidence` and
`payload`, filled in from `{process}`, `{code}` and `{elapsedMs}`, the time from the start until the journal has the
exit, with the last of the output read. They are about the program that started last, come right before `launcherClosed`,
and only when both its outputs were read to their end. One that its interface does not allow is left out, and an
`unreadable` gap says why.

```json
"atEnd": [
  {"name": "progress", "evidence": "process", "payload": {"metric": "finished", "value": 1}},
  {"name": "usage", "evidence": "process", "payload": {
    "quantity": "{elapsedMs}", "unit": "ms", "scope": "{process}",
    "measurement": "time", "mode": "incremental", "provenance": "elapsed"
  }}
]
```

## Writing an adapter in TypeScript

`@seatd/pipe-adapter` has the types and a runner for an executable adapter. The runner gives you whole
lines, fills in each fact's id, generation and revision, checks it against your catalog, and puts the last
facts of a replaced program before the next one's.

```ts
import { runAdapter } from "@seatd/pipe-adapter";

await runAdapter({
  catalog: {
    adapter: "trainer", revision: "1", interfaces: ["progress@1"], evidenceKinds: ["process"],
    facts: { progress: { type: "object" } }, actions: { pause: { type: "object" } },
  },
  open: (run) => ({
    line(line) {
      const loss = /^loss (\S+)/u.exec(line)?.[1];
      if (loss !== undefined) run.fact("progress", { metric: "loss", value: Number(loss) }, { evidence: "process" });
    },
    act(action) { run.write({ command: action.name }); },
  }),
});
```

```sh
seatd-pipe adapter build trainer.ts trainer.js
```

The build makes one file that needs nothing installed but `bun`; name it in the profile's
`argv`: `["bun", "/path/to/trainer.js"]`. `act` may return an outcome, such as
`{ outcome: "refused", reason: "…" }`; without one the action is `accepted`. `retire` is called when the
program ends or is replaced. An error in `line` costs that line alone and is said on standard error.
Standard output belongs to the protocol.

## Executable protocol

Use `{"pipeAdapter":{"kind":"executable","argv":["/path/to/adapter","--option"]}}`. The external
process gets PATH, HOME, TMPDIR, LANG and its argument vector. Choose a trusted program. It runs as the caller, with no
sandbox. Pass the launch abort signal to `open` to cancel an outstanding handshake.

The executable writes its catalog first, one UTF-8 JSON object per line. Every following request names
a monotonically increasing `sequence`, a `generation` and one `kind`.

- `initialize` or `replace` selects the generation on acceptance. An accepted `replace` may return facts
  from the retiring generation before any facts from the new one. All other replies use the request generation.
- `action` carries an `action` with id, actor, generation, name and payload.
- `output` carries a string `chunk` and boolean `isFinal`.

Return exactly one object per request with the same `sequence`, a `facts` array, an `input` array of
newline-terminated program lines, and `outcome` of `accepted`, `entered`, `applied`, `uncertain` or
`refused`. Refusal requires a reason and empty input. Read-only observation accepts facts alone.
The host rejects malformed replies and reaps the process. A fact the catalog does not declare is
dropped with an `unreadable` gap. See [the test executable](../apps/pipe/src/drivers/_stdio-peer.adapter.ts).

### Desktop contracts and verification

Claude Desktop is a supported seatd client. The [versioned Desktop and AGY catalog](desktop-agy-contract/README.md) includes the [request inventory](desktop-agy-contract/desktop.json), [mapping](desktop-agy-contract/operations.json), [offline evidence](desktop-agy-contract/offline.json) and instructions for reviewing the searchable pages in a checkout. Support for a client does not imply every backend supplies every Desktop operation.

### Desktop operation binding

The [ownership check](../scripts/pipe-ownership.ts) enforces the [translator rules](../rules.md).
A free editor can receive a command while an earlier transcript receipt is missing. The AGY
transcript supplies the native input step for routing the result to the original Desktop UUID.
AGY's Stop hook ends the answer AGY was giving, with whatever reason AGY names, and a hook for
a command is answered at once. Child failures retain the original tool call ID.

`bun run check:pipe-ownership` checks retained data shapes and traces dependencies of the
writer through TypeScript symbols. It also replays [the failure cases](../apps/pipe/src/drivers/agy/agy-owner-boundary.integration.test.ts)
through the binding, even when the structural check fails.
The first native root hook reports `native_conversation_id` to the caller in a system notification.
A caller can pass that ID to `--resume` and preserve its separate Desktop ID with `--session-id`.
The journal records private aliases for IDs and callbacks. It separates requested model
and effort from observed values. Only allowlisted catalog names and effort tokens may
appear verbatim. A confirmed native selection records its source and outcome.

Desktop owns prompt review, and its own reviews of a tool call are asked at AGY's hook. AGY
decides everything else about leave. The hook is answered at once: with Desktop's word when a
review gave one (`auto_approve`, `force_ask` or `deny`), otherwise with `allow`, which leaves the
judgement to AGY's mode and rules. The launch's allowed and refused tools are given to AGY as
rules of its own for the session (`launch.rules`). One AGY has no form for is named back to
Desktop and never widened.

The person's own Claude Code setup reaches AGY too, read from disk each time it is needed and
kept nowhere. Before each model call AGY is told their memory files (`CLAUDE.md`, rules and
imports) and an index of their skills that names each `SKILL.md`, each under a heading of its
own, once while they stay the same. A message that begins with the name of one of their skills
or commands is sent as that skill's document with its arguments, as Claude Code expands it; a
project's skill whose file lies outside the project is not sent, nor hides the person's own
command of that name. Their settings hooks run with Claude Code's payloads, matchers and workspace
trust: SessionStart, UserPromptSubmit (the first model call of a turn), PreToolUse, PostToolUse and
PostToolUseFailure. For a call and for a model call seatd's own hook runs them before it answers,
so AGY is given one answer and it does not matter how AGY would weigh two; SessionStart and
PostToolUse run through `seatd-pipe --claude-hook`, a hook group of its own. A hook may refuse a
call or a prompt, have the person asked about a call (AGY's `force_ask`), and add context. It
never allows a call, so a call no hook refuses still goes to Desktop's review, and one it
refuses is never put to Desktop. A refused prompt ends the turn with the hook's words, read from
AGY's record, where AGY writes them as its hook runner's error. Stop and SessionEnd hooks are not run, since AGY's Stop ends the
answer Desktop is told of, and neither are hooks from Desktop's own `--settings` or from plugins.

When AGY asks on its screen, Desktop is asked the same, once, with the call AGY's transcript
names for it. What Desktop answers is typed as AGY's own keys, if that question is still on the
screen (an answer that comes while AGY is drawing waits for the next screen): Enter for a yes; for a no with words, the row of AGY's no, its key to add words, the words
and Enter, in one write; for a plain no or one that stops the turn, AGY's cancel key. A yes to
changed input is no yes to the call AGY asks about, and is typed as a no. A question that leaves
the screen is taken back from Desktop. A subagent's question stands in a box over the free
editor, so it holds no message back: a yes is AGY's key for it, and a no is given on the page AGY
opens for that subagent. The only thing kept is the address of the question on the screen.
The translator validates the optional MCP status flag before handing that typed choice
to the driver. Server status still comes from the current process’s catalog.

The [managed launcher](../apps/pipe/src/acp/acp-process.adapter.ts) selects a single native
interactive AGY process on eligible Desktop launches, on Linux and on macOS. The existing
Desktop command line needs no extra flag. The [owner check](../apps/pipe/src/adapters/host-files/agy-desktop-owner.adapter.ts)
requires a supported permission mode and the screen library. A named resume also needs its
native transcript. A launch with no AGY profile or no screen library is refused, with what is
missing: there is no other transport to fall back to. `--agy-wire=interactive`, which older launchers
pass, names the same terminal; any other value is refused.

The pipe starts that AGY process, on a terminal the pipe holds: the same start every
program of a `seatd-pipe` launch goes through
([`pipe-child-start.adapter.ts`](../apps/pipe/src/pipe/pipe-child-start.adapter.ts)). The
adapter is given that start and nothing else. It types keys on the terminal and reads what
AGY draws. It opens no terminal and starts no AGY of its own.

A session Desktop asks for opens. What its opening request names that AGY has no place for
is left out and named back to Desktop in `seatd_unavailable`, by name alone, so a Desktop
release that asks for something new still starts. A stop that carries an unfamiliar option
is still a stop, and its answer names the option.

AGY runs on the person's own profile, as it is, on every system. Nothing is mounted over
it and nothing is copied, and a profile AGY has saved no settings in yet is run on the
same way. Every server the launch names is registered once, in the one
folder AGY is given for the session. The status of a server is what AGY's own catalog in
that profile lists when it is asked.

The launch's working directory is trusted for the session. Desktop starts its agent in the
folder the person opened the session in and asks nothing more there, so the launch is their
word for that folder. When AGY's saved settings do not already trust it, AGY is told so
for this one session through its session settings flag. Nothing is written to AGY's
settings, and no question on AGY's screen is answered for the person.

A mode is reached with AGY's mode key, pressed as often as its order of modes (`labels.cycle`)
needs, one press at a time (`keySpacingMs`, default 60), since AGY can take two that come at once for
one. No message is typed before the last press. Desktop is told the mode AGY shows whenever that is
not the one Desktop was last told, until AGY is told to close: what it draws then is its goodbye.

The [terminal profile](../apps/pipe/src/drivers/agy/agy-terminal.json) defines the
editor, AGY's footer, its questions, AGY's model command, its send-now, cancel and
clear keys, its notice that it stopped, and the
launch words for session settings, trust and rules (`launch.settings`, `launch.trust`, `launch.rules`). Its
patterns accept AGY's own mode before the model in the footer, a blank status while a
draft is typed, and the hint AGY shows in an empty editor (`patterns.hint`). The footer
words are the installed AGY's: `labels.queued` is what it shows while it holds queued messages.
Override individual fields in `harness-profiles.json` under the Claude profile’s
`pipeHarnessMap.harnesses.antigravity.terminal`. The pipe reads the file on each
new launch. Live prompts retain their original controls. For example, to change
the word of AGY's model command, use this override.

```json
[{
  "provider": "claude",
  "pipeHarnessMap": {
    "harnesses": {
      "antigravity": {
        "terminal": {
          "keys": { "picker": "/choose" }
        }
      }
    }
  }
}]
```

The same terminal object accepts `submitSpacingMs` (default 301). This is the
minimum interval between nonempty submissions. It applies to root, queued and
multiline input. The keyboard guard does not set a deadline for a turn or approval.
Only the entire native input in AGY's transcript confirms that a message was read.

These example strings must match the installed owner. A message is one write: its
paste and its Enter, at a free editor. The remaining fields inherit
their defaults. Keep capture groups in the order shown in the profile when
changing patterns. Unrecognized fields produce warnings. Invalid key sequences
and malformed patterns leave the built-in profile in effect.

The [binding](../apps/pipe/src/stream/operation-binding.service.ts) creates a private
diagnostic SQLite journal per connection. The pipe reports its location on stderr.
Rows record the order, time, direction, operation, opaque correlation and phase, with
an allowlisted summary. Raw text, tool arguments, IDs and arbitrary errors stay out.
A write records an attempt. The journal never drives routing, delivery or recovery.

Desktop owns unsent messages. AGY owns its queue. The adapter keeps no copy of that
queue, does not read its rows and holds no request waiting on it. AGY starts a typed
message or queues it, and sends what it queued when its answer ends. So a message
Desktop marks `next` or `later`, and one it sends for someone other than the person (a
note from a session it started, another session's message, a loop or task coming round:
`origin` peer or auto-continuation), is typed like the person's own, and wakes an idle
chat. Only a message from someone else that would cut into the answer is not typed.

- **Send Now** is AGY's own key (`keys.alternate`), typed once at a free editor. AGY
  sends every message it holds queued, not one of them, and the answer to Desktop says
  that: `source: native_key`, `sends: all_queued`. A Send Now for a message AGY already
  read is answered as no longer there. The key does nothing when AGY holds nothing.
- **Cancel** of one queued message has no key in AGY. Desktop is answered
  `cancelled: false`: the message stays with AGY, which sends it.
- **Stop** is AGY's cancel key (`keys.cancel`), typed while AGY answers, with or without
  messages queued behind the answer. AGY runs no Stop hook for that key. Its screen is its
  word: the notice in the row above its editor (`labels.stopped`) answers the Stop as
  `interrupted`, with `source: native_notice`. Stopped, AGY holds no message. It puts
  what it had queued back in its own editor, all of it together, and drops an input it
  had not begun. The input AGY was answering ends `cancelled`. What AGY put in its editor is
  taken out with AGY's own editor key, typed only over text, and goes to Desktop's input
  as one text, in the order it was sent, after anything the person was typing there
  (`ui_prompt_fill`); each message in it is told by name as `cancelled`. An idle editor with no notice says the key
  stopped nothing, and the Stop is answered `interrupted: false`. With nothing to stop no key is typed.
  A message that still waits for AGY's editor when the Stop comes, as one sent while AGY asks a question
  does, goes back the same way and is never typed. One that comes after the Stop is typed as any other.
  Nothing is kept of a Stop past its answer, and no message waits on one. A Stop of one subagent is
  the answer to that subagent's next hook.

Only AGY's transcript says a message was read. Each native input names the message IDs
it covers, and a single native step can cover several. Of messages with the same words AGY
reads the one typed first, so that one is named. A waiting notice by itself carries no
message and supplies no pickup evidence. `/clear` and `/new` begin another conversation of
AGY's in the same session, and the adapter reads that one from AGY's first hook in it.

AGY answers an input once. When it sent several messages as one input, Desktop gets that
one reply, addressed to the last of them. Desktop hears `completed` for each message when the
turn that read it is over, and for one AGY took into another's answer as soon as AGY read it:
until then Desktop keeps the message as one it may have to send again. When the transcript shows AGY took an input
with no reply to the one before it, as its send-now key makes it do, the earlier message
is ended as interrupted: AGY runs no Stop for it, so the transcript is the only word.
A task Stop accepts the bare SDK form and the manager’s optional boolean `by_person`.

A missing route is reported separately from a decision by Desktop or AGY. After an
ambiguous disconnect, never replay a command or infer completion from process exit.

### AGY terminal repaint

The AGY terminal uses the matching native screen library with
`sd_take_sync_end` to answer a mode 2026 query. When AGY brackets a repaint,
the screen is read only after the end marker. An update the terminal lets go of
by a timeout or an overflow is not read as a finished drawing. Older libraries
keep the unmarked path and do not advertise this capability: without markers,
every delivery is read as it arrives.

`Write.wake` holds the submit spacing timer and nothing else. A spacing timer
already running rechecks the editor at its deadline and is cancelled if the
writer closes first.

### AGY model change

A model change from Desktop is AGY's own command, typed whole on one line: the
command word from the profile (`keys.picker`, `/model` by default), then the name
AGY lists for that model at the effort its footer shows, then Enter. AGY takes
the line at once, during an answer too, and the answer goes on. No menu is
opened, nothing is walked, and nothing waits for the turn to end.

The line goes to the empty editor only: it waits in the binding while a draft, a
permission prompt or another write has the keyboard, and for the gap AGY wants
between two Enter presses (`submitSpacingMs`), since AGY ignores an Enter pressed
sooner. The adapter keeps nothing of the request. Desktop is told the line was
typed (`source: native_command`, with the name typed), which is what this side
can know. The model AGY is on is what its screen shows, and that is what a
settings request reports. A model AGY does not list, or an effort that model
does not have, is refused with nothing typed.

AGY saves the model as the one it opens with next. AGY runs on the person's own
profile, so a change made from Desktop is the change they would see after typing
the same command in AGY themselves.
