# Harness profiles

A harness profile is reloadable JSON data that tells seatd how a program names and resumes
sessions, draws its terminal UI, writes transcripts, or accepts messages. It is not a plugin:
seatd loads no code from a profile. Add or update program knowledge without rebuilding seatd.

You don't need a profile to run a program. By default, an authorized caller can launch a command
on PATH, by absolute path, or relative to the seat's working directory. Arguments are passed as
literal argv, not evaluated as shell source. An unknown program gets a plain terminal: you can
attach and read its output, but seatd has no program-specific UI or session rules for it. For
terminal behavior, seatd matches the basename of the executable it launched, not the shell's
foreground child. A wrapper launched as `claude` gets the Claude profile; a different basename
needs a matching profile or one of its `executableAliases`.

## Built-in profiles

| Provider | What the shipped profile adds |
| --- | --- |
| `claude` | Claude Code session pinning (`--session-id`), resume (`--resume`), and naming (`--name`); composer and dialog recognition; transcript and live-session discovery; native peer messaging (pipe seats) and pipe integrations. |
| `codex` | Codex session and directory argument recognition, `resume {session}`, screen-state rules, and transcript and session-name lookup. |
| `openclaw` | OpenClaw terminal rules and an optional `OPENAI_BASE_URL` endpoint. Its executable rule is `localHarness` with basename `openclaw`. |
| `agy` | Antigravity CLI composer, question and menu recognition in a terminal, the working line, and Escape to stop a turn. Its pipe seats and sessions are described in [Pipe drivers](pipe-drivers.md). |

`shell` and `local` are not built-ins. For a shell, launch the executable itself, for example
`seat sh`.

## Where to put the file and how to reload it

Write a JSON **array** to `<root>/harness-profiles.json`. The daemon only reads it. To choose
the location, set `SEATD_ROOT` to an absolute directory **in the daemon's environment** and
put the file there. Without an explicit root, an existing regular `$HOME/.torad/host.token`
selects the older installation's `$HOME/.torad` root. Otherwise, the root is
`$XDG_STATE_HOME/seatd` if `XDG_STATE_HOME` is absolute, or `~/.local/state/seatd`.
The file name is fixed; CLI `--root` only selects which running daemon to contact.
Configure a separate terminal holder with the same root.

The daemon starts with the shipped profiles, applies the startup JSON array in
`SEATD_HARNESS_PROFILES` if set, then applies the file. Prefer the file: the environment
variable is read only at startup and logs a warning when in use. Each file entry matches an
existing provider or executable basename, or adds a new profile. Omitted fields stay as
they were, nested objects merge field by field, arrays replace rather than append, and
`null` clears an optional section that accepts it. For example, this changes only Claude's
prompt glyph and makes sure it sends no wake text:

```json
[
  { "provider": "claude", "inputBox": { "prompt": ">" }, "wakeText": null }
]
```

Unknown keys, including nested keys in defined sections, warn and are ignored. A known field
with an invalid value can make the file unusable. An unreadable or invalid file prevents
startup; on reload the daemon logs the problem and keeps the last good catalog. Removing the
file and reloading removes its overrides, leaving the built-ins and any startup overrides.
`seatd doctor` asks the running daemon to validate the file without applying it.

Send **SIGHUP to the feature daemon**, not the holder. This rereads the file without stopping or
relaunching any seat:

```sh
# Linux, using the shipped systemd user unit
systemctl --user reload seatd

# macOS, using the shipped LaunchAgent
launchctl kill SIGHUP gui/$(id -u)/ai.torad.seatd
```

For a manually started daemon, use `kill -HUP "$daemon_pid"` with that daemon's PID.
Changing the root or other startup environment settings requires a daemon restart.

## Profile schema

A new profile requires `provider` and `executable`. The other top-level fields are optional.
Patterns below use `{ "source": "...", "flags": "..." }`: `source` is a JavaScript regular
expression without slash delimiters; optional `flags` can contain `i`, `m`, `s` and `u` once
each. Escape backslashes for JSON, for example `"\\d+"`.

### Launch and protocol fields

| Field | Meaning |
| --- | --- |
| `provider` | Catalog and declaration name. A plain name of at most 64 characters: ASCII letters, digits, `.`, `_` and `-`, starting with a letter or digit. |
| `executable` | Executable name string, or an object with `kind`: `"bareName"` takes `name`, `"loginShell"` uses the daemon's absolute `SHELL` or its configured `fallback`, and `"localHarness"` takes a `basename`. |
| `executableAliases` | Additional executable basenames whose terminal UI follows this profile. A profile with an exact executable match takes precedence. |
| `choiceFlags` | `model` and `effort` name the corresponding argv flags for a declared start, e.g. `"--model"`. An explicit flag in launch args before `--` takes precedence. The effort passed is the declared one, `high` when none was given; no model is passed when none was declared. Of the shipped profiles only `claude` sets this, to `--model` and `--effort`. |
| `workingDirectory` | How to infer the program's effective working directory from argv. Use a nonempty `flags` list, e.g. `["-C", "--cwd"]`, or the subcommand-aware form described below. |
| `endpointEnv` | Name of an environment variable for an optional declared endpoint, not an endpoint value. Use `http://` or `https://` with `127.0.0.1`, `localhost`, or `[::1]` and an explicit port, or use `unix:/absolute/path`. The variable must not be denied or daemon-controlled. With no declared endpoint, the program uses its own configuration. |
| `sessions` | Session argv and naming rules. See [Sessions and transcripts](#sessions-and-transcripts). |
| `transcripts` | Transcript location and optional process identity fields. See [Sessions and transcripts](#sessions-and-transcripts). |
| `sessionRegistry` | Live-session records consulted before an explicit resume. See [Sessions and transcripts](#sessions-and-transcripts). |
| `wakeText` | Nonempty text seatd can type and submit for a lifecycle wake on a declared seat. Omit it or use `null` to send none. All shipped profiles default to no wake. |
| `interruptKeys` | Nonempty literal key sequence for interrupting a running PTY turn, e.g. `"\u001b"` for Escape. |
| `inputBox` | Composer recognition and paste behavior. See [Terminal UI and activity](#terminal-ui-and-activity). |
| `dialogs` | Array of dialogs, each a nonempty array of patterns that must all match. A recognized dialog can hold automatic submission. |
| `status` | Screen patterns and program records used in runtime activity assessment. |
| `screenState` | Rules for a conservative verdict on a single rendered screen. |
| `messageChannel` | `"claudePeer"` enables native inbox delivery of agent messages (`sendMessage`) to **pipe seats** only. With no peer socket, a verified `seatd-pipe` bridge can receive a configured `pipeTurn` line instead. Omit or set to `null` to refuse agent messages to pipe seats on the default route. `sendMessage --delivery terminal` or `--verbatim` can still deliver a `pipeTurn` line to a pipe seat whose profile defines it. The separate `pipeInbox` for user turns is unaffected. Terminal seats are typed into regardless of this field. Native inbox delivery never falls back to typing. |
| `messagePacing` | Native-channel limits: `minIntervalMs` between sends, `duplicateWindowMs` for suppressing repeats, and `maxOutstanding` for the number of outstanding messages. All three are required: a positive interval, a nonnegative duplicate window, and a positive integer count. A `claudePeer` channel refuses messages without `messagePacing`. |
| `pipeTurn` | JSON object template for a pipe turn, with exactly one string value equal to `"{text}"`. |
| `pipeAdapter` | The [adapter](pipe-drivers.md) that reads and drives this program's pipe: a built-in name such as `"claude-stream"`, `"codex"`, `"agy"` or `"acp"`, or a definition with its `kind`. A managed session or workflow that asks for the adapter `"profile"` gets it, as it stands when the session starts. Absent or null: none. |
| `terminalTurn` | How the program's transcript marks a turn, for a [terminal session](managed-pipes.md#terminal-sessions). `ended` is a nonempty list of `{"match": {...}}` record rules, any of which ends the turn, and `"interrupted": true` on a rule says somebody stopped it, so it has no reply; optional `opened` lists those that begin one, before which what the program told itself is no input. Absent or null: the program cannot run in a terminal session. |
| `pipeUsage` | Use `"turn"` for per-turn Desktop usage. Only native results can supply cumulative dollar totals; translated counts require explicit per-prompt provenance. Absent or null leaves usage unmeasured. Applied at launch. |
| `pipeInbox` | JSON line templates and transcript evidence for a pipe-seat inbox. |
| `pipeModelSwitch` | Single pipe model route, for compatibility. |
| `pipeModelSwitches` | Nonempty array of pipe model routes. |
| `pipeHarnessMap` | Optional external config for choosing pipe model routes by model family. |
| `bypassArgs` | Nonempty array of argv words for a pipe launch that explicitly requests a one-shot bypass. It is not applied to ordinary launches. |

The subcommand-aware `workingDirectory` form uses `shortFlag` and `longFlag` for the
directory option, `worktreeFlag` for an option that makes the final directory unknown at launch,
`execSubcommands` and `sessionSubcommands` to locate the relevant part of argv, and
`rootOptions` for the option grammar described below. All six fields are required.

### Sessions and transcripts

`sessions` can contain:

| Field | Meaning |
| --- | --- |
| `pin` | Nonempty argv template containing `{session}`; adds a newly generated ID to a fresh start, after its options and before any `--`, when no option already selects a session. |
| `resume` | Nonempty argv template containing `{session}`, replaced by the ID to resume, added after the options and before any `--`. Omit if the program cannot resume. |
| `continue` | Nonempty argv for resuming without a known ID. Requires `resume` and must not contain `{session}`. Without it, an ID-less, picker-only resume is refused. |
| `idFlags` | Flags that name a session in the next word or after `=`. |
| `switches` | Flags that select a session without taking an ID. Existing session-selection arguments are kept on fresh starts and replaced as needed on resume. |
| `attachedIdFlags` | Flags whose session ID can immediately follow the flag in the same word. |
| `forkSwitches` | Flags indicating a fork; the original session ID is not treated as the identity of the resulting conversation. |
| `grammar` | Optional subcommand and option grammar for identifying a session in raw launch argv. An unrecognized argument can leave the ID unknown, but does not block a launch. |
| `isRunningSessionAsked` | Boolean: when restarting a live seat without an explicit session ID, ask for its running session before stopping it. Defaults to true for resumable `dayFolders` and `sessionFiles` profiles and false otherwise. |
| `name` | Optional rules for sharing the seat name with the program's session name. |

`sessions.grammar.levels` must supply all four option objects: `root`, `exec`, `resume`,
and `exec resume`. Each option object recognizes `values` (flags with values), `switches`
(flags without values), `exits` (flags such as help that don't start a session), `imageFlags`
(flags taking image arguments), and `images` (how many words an image flag without an attached
value takes: `"one"`, the default, or `"every"`, all following words up to the next flag).
`resumeSubcommand` (the word that enters resume) and `sessionIdFormat` (`"uuid"` or `"text"`)
are required. The remaining lists default to empty: `execSubcommands` (enter the exec level),
`sessionSubcommands` (session-related subcommands), `otherRoot` and `otherExec` (other
commands at those levels), and `lastFlags` (select the latest session, not an explicit ID).

`sessions.name` uses `launch` (optional argv containing `{name}`) and `flags` (existing name
flags that take precedence). `file` is `"transcript"` or a path template for a shared JSONL
index. `match` is a map of literal string fields identifying name entries. `sessionField` and
`nameField` identify the ID and title fields. `entry` is the string-valued object to append;
put `{session}` and `{name}` in their respective fields, and optionally `{now}` in a timestamp
value. Set `isFirstEntryOwn` to true if a session's first name entry is the program's automatic
title rather than a user-assigned name.

`transcripts.format` selects one of these layouts:

| Format | Other fields |
| --- | --- |
| `processRecords` | `recordsDir` holds process records and `projectsDir` holds project transcripts. Optional `pidField` and `procStartField` name the identity fields in a record; both are needed for process-record ownership evidence. `procStartForms` specifies the accepted start formats. |
| `dayFolders` | `roots` is a nonempty list of directories containing date-organized transcripts. A complete `*` path segment matches a directory at that level. |
| `sessionFiles` | `path` is a single file template containing `{session}` and ending in `.jsonl`. It can also use `{workDir}` or `{workDirSlug}`. The slug replaces non-alphanumeric characters with hyphens and is not unique, so use a unique session ID. |

Transcript path templates can use `~/` and `${VAR:-default}`. seatd uses the launch environment
for the associated seat, so different launches can use different `CLAUDE_CONFIG_DIR` or
`CODEX_HOME` values. Per-launch environment is retained for recovery. For `procStartForms`,
`"start"` (the default form if omitted) is the host's process-start value; `"utc-ctime-seconds"`
is the UTC `ctime` format at second resolution.

`sessionRegistry` is separate from transcripts. Its required `roots` is a nonempty list of
directories or globs, absolute or relative to the daemon user's home, with no environment
templates. Records are files named `<pid>.json` directly under a root. `sessionIdField` is
the required JSON field that names the session. Optional `pidField` names a field that must
equal the PID in the filename. `procStartField` names the process-start field, and
`procStartForms` describes its format as above.

Before `seatd resume NAME` launches a known conversation, it checks the configured registry
roots. Claude's built-in profile searches `~/.claude*/sessions`. A matching live process
causes `SPAWN_FAILED` with a reason naming its PID; it is not stopped, and the declaration
is unchanged. A dead process's record does not reserve the conversation. This is a check
at admission, not a global lock against another process starting later.

### Terminal UI and activity

`inputBox` describes a bordered composer:

- `rule` is the border glyph and `prompt` is the prompt text; both are required. `indent` is the
  number of leading spaces for wrapped input rows (default `0`).
- `rulePattern` recognizes a more complex border row; `scrolledRule` recognizes the top border
  of a scrolled composer whose beginning is out of view; `scrolledRow` recognizes, after the prompt,
  the first row of a composer that counts its hidden rows there and keeps its prompt.
- `echoPattern` recognizes the marker shown in place of a long paste. A named group `chars` or `lines`
  must equal the pasted text's own count, so the marker of another paste is not taken for it. Without
  `pasteFold` a message goes in as one paste, and this marker is how a long one is seen.
- `unfocused` is matched on the whole frame and says the keyboard is elsewhere though the composer is
  drawn, as in a list beside it or a menu under it. No key is sent while it matches.
- `placeholder` matches static hint text. `placeholderStyle` may be `"dim"` to require dim styling
  or `"pattern"` to use the pattern alone. `suggestion` recognizes suggested input, treated as empty
  only with dim styling on the suggestion text.
- `pasteFold` describes when the program folds a paste instead of displaying it all. Supply all
  four numbers: `maxChars` (positive UTF-16 length limit), `maxNewlines` (newline limit),
  `reservedRows` (rows unavailable for the paste, so the effective newline limit is
  `min(maxNewlines, screenRows - reservedRows)`), and `settleMs` (wait after a piece whose text
  cannot be observed, such as whitespace). The last three are nonnegative integers.
- `modePrefixes` lists distinct single characters the program consumes as a leading mode
  switch. `modePrompts` lists what the program draws in place of `prompt` while in such a mode; a
  composer showing one never reads as empty. `continuationSuffix` marks a suffix that makes Enter
  insert a newline instead of submitting.
- `pasteEnding` is whitespace pasted after every message, for a program that takes Enter for a
  completion when a message ends in a word it completes.
- `visibleRows` lets seatd split long messages so each piece can be observed before the next.
  Supply `minRows`, `screenDivisor` (both positive integers) and `reservedRows`
  (nonnegative). The capacity is `max(minRows, floor(screenRows / screenDivisor) - reservedRows)`.

`status` describes activity, not just how the current frame looks. `working`, `waiting`, and
`idle` are arrays of patterns (or regex strings, compiled with `iu`). `idleAfterMs` is the
recent-output window in milliseconds (default `2000` in a status section); silence beyond
that window is **not** proof of idleness. On the screen, a `working` match wins, then an `idle`
match, and `waiting` patterns are tested only on the frame's last eight content rows, where a
program draws a question: a program hides its busy line and its empty prompt while it asks one,
and a question's words printed higher up (code, a diff, a quoted message) are only text. So a
`working` pattern names a line the program shows only while it works, such as a spinner or an
interrupt hint. `transcript` reads activity records from the seat's
JSONL transcript and `record` reads the validated live process record. Each has a `timestamp`
field name and a `rules` array of `{ "state": "...", "match": { ... } }` objects. States are
`working`, `idle` and `waiting`; `match` compares literal top-level string fields, not text
embedded in user content. Both transcript and process-record timestamps can be ISO strings
or epoch milliseconds. An exited process is always `dead`.

`screenState` classifies a rendered snapshot independently of `status`. It requires a
`placeholder` pattern and a `rules` array; optional `defaultContext` must account for the full
frame prefix before a rule's match unless that rule supplies its own `restContext`.

Optional `typedComposer` is a pattern, with a named `input` capture, for a composer holding typed
text whose program then hides a footer the rules require (Codex hides its shortcuts row). It never
yields a verdict. Submit reads it only where no rule's `input` capture finds the composer and only
when nothing but blank rows follows its match, so scrollback and menus never stand in for the
composer; and it never reads as an empty composer, even over a dim placeholder. Its `input` must
span every row a long text wraps to. Optional `echoPattern` recognizes what the composer shows in
place of a long paste (Codex folds one into `[Pasted Content 1234 chars]`), as `inputBox.echoPattern`
does for a box: without either, a paste is never seen and no Enter follows it.

| Screen rule field | Meaning |
| --- | --- |
| `state` | `prompt`, `working`, `question`, `approval`, `menu`, or `unknown`. |
| `pattern` | Pattern for the visible UI at the end of the frame. Use a named `input` capture to identify the composer when applicable. |
| `rejectBefore` | Reject the match if any preceding row matches this pattern. |
| `restContext` | Pattern that must account for the entire prefix before the match, overriding `defaultContext` for this rule. |
| `requiresEmpty` | Boolean requiring proof that the composer is empty. A `prompt` rule must set it to true and supply `restContext`. Only a dim-styled placeholder matched by `screenState.placeholder` and captured as `input` proves emptiness. A blank or plain-text composer does not. |
| `selection` | Optional consistency check for menu choices: `pattern` finds the rows, `ordinalCapture` names the number capture (consecutive from `first`), and `selectedCapture` must participate in exactly one row. |
| `numbers` | Optional array of numeric checks. `capture` names a number, `min` is its nonnegative minimum, and optional `maxCapture` names an inclusive upper bound from the same match. |

No rules or ambiguous evidence gives `unknown`. Use `seatd screenState --seat NAME` for a
live PTY or `seatd screenState --provider PROGRAM < frame.txt` to test a saved rendered
frame, not a raw PTY byte stream. See the [CLI reference](cli-reference.md#screenstate).

### Pipe integrations

A `pipeInbox` line template is a JSON object. Each listed placeholder must occur exactly
once as a whole string value, and the other placeholders must not occur:

| Field | Placeholders and purpose |
| --- | --- |
| `message` | `{text}` and `{uuid}`: deliver a message. |
| `sendNow` | `{text}` and `{uuid}`: deliver immediately. |
| `program` | Optional; no placeholder: the fields `message` and `sendNow` also hold when a program wrote the message, so the seat's program does not take it for a person's. It never replaces a field of theirs. Absent, the program is not told. |
| `cancel` | `{uuid}` and `{request}`: cancel an identified message. |
| `interrupt` | Optional; `{request}`: interrupt the current turn. |
| `detach` | Optional; `{toolUse}` and `{request}`: detach a running tool use. |
| `cancelSettleMs` | Positive integer milliseconds to wait for the cancellation to settle. |
| `queuedAfterMs` | Positive integer milliseconds a message must remain untaken in the program's queue before it counts as queued mid-turn. |
| `records` | Transcript rules for confirming what happened, as described below. |

`records` requires lists for `started` (a new turn, by UUID), `absorbed` (taken into the
current turn, by UUID), `dropped` (discarded, by UUID), and `queued` (placed in the queue,
by message text). Optional lists `dequeued`, `toolStarted` and `toolEnded` observe removal
from the queue and tool-use start/end. A rule's `match` maps field paths to literal strings;
`field` is the path to the value to extract. Optional `each` names a list and `where`
filters its items before reading `field` on each match. Dotted paths can traverse objects.
`dequeued` only uses `match` and extracts no value.

Optional `provisional` lists the records that say nothing yet. A record that matches one of its rules gives no
fact, whatever the other lists would read in it. The message it names has not entered. `provisional` only uses
`match` and extracts no value. The built-in `claude` profile has one rule:

```json
{ "match": { "type": "user", "origin.inboxIntake": "pending" } }
```

The `seatd-pipe --agy` bridge writes `origin.inboxIntake` on the row of an inbox message that `agy` has not yet
shown it took in. Without the rule, `started` would read that row's UUID as a turn that began. An override of
`provisional` replaces the whole list.

A route in `pipeModelSwitch` or `pipeModelSwitches` contains `prefix` (model-name prefix),
`translator` (absolute or `~/` executable path), optional `translatorArgs` (argv for the
translator), and `standInFlag` (a long flag that takes the executable being replaced). When
more than one route matches, the longest prefix takes precedence.

`pipeHarnessMap.file` is the absolute or `~/` path to an external model-family map.
`program` names the profile's own program in that map, `families` lists the family IDs to read,
and `harnesses` maps target IDs to active route definitions. Those definitions take `prefixes`
(a nonempty list) instead of `prefix`, plus the same `translator`, `translatorArgs` and
`standInFlag`. Optional `inactiveHarnesses` holds default target definitions (such as `codex` on
the shipped `claude` profile) that stay off until a profile explicitly adds or patches that target
ID under `harnesses`, keeping GPT sessions on Claude Code by default while still letting partial
overrides merge field by field. A `null` entry under `harnesses` removes a target definition. This
is separate from PTY profile matching.

A target may also carry `check`, the data `seatd-pipe --check` plays against the real agent
([cli-reference.md](cli-reference.md#agent-checks-seatd-pipe---check)). The built-in check for
`antigravity` ships with the pipe. A profile's `check` is laid over it field by field (objects
merge, anything else replaces). The entry carrying it must be one the daemon takes, like any other:
it patches the built-in `claude` profile by naming it as its `provider`, so the rest of that
profile's `pipeHarnessMap` stays as shipped. This whole file changes one bound:

<!-- agent-check-override-example -->
```json
[
  {
    "provider": "claude",
    "pipeHarnessMap": {
      "harnesses": {
        "antigravity": { "check": { "bounds": { "givenMs": 8000 } } }
      }
    }
  }
]
```

Live checks use real agent quota. By default only an explicit `seatd-pipe --check` runs one.
Use `{"check":{"onAgentChange":true}}` in the same place to opt into a check on a session start
after an agent change. Set `onInstall` to `true` independently for installers that request that trigger.
Setting either switch to `false` disables that trigger. Setting `"check": null` removes the check. An entry with no `provider` and no `executable` is refused by the daemon, which
then refuses the whole file and does not start; the pipe reads no check override from such a file,
and `seatd doctor` shows a `check-data` line saying why. So is an entry that patches a profile
without the harness, such as `"provider": "codex"`, unless it gives the map whole (its `file`, and
the harness's `prefixes` and `translator`): the check data's `profileNames` names the profile that
ships each harness it checks. The bounds
are `turnEndMs` (the turn's end after the reply), `givenMs` (a message given to the agent after
Desktop sent it), `readMs` (a message read after a turn, from the send), `afterStepMs` (a message
sent mid-turn read after the call the agent was in ended, or after it was given when the agent was in no step),
`readAfterUpdateMs` (a message sent while the agent thinks read after that thought, or the step it waited behind,
ended), `echoMs` (Desktop shown that message as taken in
after the agent read it), `answerMs` (Send now, a change of model or effort, or a task's stop answered), `broughtUpMs`
(the agent's words on background work after Desktop was told it ended) and `stoppedMs` (no process left of a command
after its stop), each in milliseconds. The waits are `times`: `startMs` (the agent's start), `scenarioMs` (a scenario's
turn), `quietMs` (rest between scenarios), `stopMs` (a turn the check stopped, to end),
`forgetMs` (the agent's own delete of the run's conversation), `sameMomentMs` (how close a time the
agent's transcript or the translator's witness shows and one the check saw count as one moment) and `heldMs` (how long
nothing may move after the person chose `Wait` on a held message's card). `backgroundCommand` and `backgroundMs` are the
command the scenarios leave in the background and how long it takes; `endlessCommand` is the one that never ends, for
the `model-change-endless` questions, which a prompt names as `{endless}`. `outOfQuota` is
text the agent's error holds when its account has no quota left, which leaves the questions unanswered. `scenarios` holds
what the agent is asked in each, such as `startsSession.prompt`, which names the folder and the tool of the session it
asks for. `forget` is the agent's own command that deletes one conversation, as
arguments after the agent's program with `{session}` as one whole argument, once (for agy,
`["conversations","clean","--yes","{session}"]`); `[]` asks nothing and leaves the conversation in the agent's
history. An override may only rename the built-in command's words, argument by argument: it keeps as many arguments,
`{session}` and every flag (an argument beginning with `-`) exactly where the built-in command has them, and in a word's
place only a word. An added flag such as `--older-than`, a flag dropped or swapped (such as `--yes`, whose absence
lets the agent ask instead), or a word where `{session}` goes could delete more than the run's own conversation, or
another one, so such a check is refused, with a `check-data`
warning saying which argument and why, and nothing is run or deleted. A harness with no built-in check may give only
`[]`. The check never writes the agent's store itself. The pipe reads `<root>/harness-profiles.json` afresh on each check, so no reload
is needed. The daemon only accepts the key; it never reads its content.

## Environment and execution policy

`SEATD_ENV_DENYLIST` is a startup setting: a JSON array of exact names or prefixes ending in
`*`, such as `["LD_*","DYLD_*","BASH_FUNC_*","MY_PRIVATE_TOKEN"]`. It **replaces**, not extends,
the default `["LD_*","DYLD_*","BASH_FUNC_*"]`. Seat identity, service-manager environment and
seatd authority paths are controlled separately; relaxing this list doesn't let callers set
them. For ordinary launches, seatd chooses one search path: `SEATD_SEAT_PATH` if set,
otherwise the launch's `PATH`, otherwise the daemon's `PATH` (default `/usr/local/bin:/usr/bin:/bin`).

Set `SEATD_EXEC_POLICY=profiles` in the daemon's environment only if you want the opt-in
allowlist. Bare profiled executable names are resolved in trusted directories rather than
the caller's PATH. `SEATD_PROVIDER_BIN_DIR` can name a trusted provider directory;
`SEATD_LOCAL_HARNESS_BIN` is a canonical absolute-path override used by declarations for
the `localHarness` executable (basename `openclaw` with the built-ins). The `profiles`
policy also recognizes that configured path. Terminal aliases are not in themselves
entries on the execution allowlist. Neither policy evaluates shell
text or changes who can open the daemon socket.

## Worked example: give a new program a working-state rule

This example uses a small demo program. With the default execution policy, create and launch
it by its path; it needs no install in a system directory:

```sh
demo_dir=$(mktemp -d)
cat > "$demo_dir/quill-demo" <<'SH'
#!/bin/sh
printf 'Quill ready\n'
while printf 'quill> ' && IFS= read -r line; do
  [ "$line" = quit ] && break
  printf 'Quill working\n'
  sleep 2
  printf 'Done: %s\n' "$line"
done
SH
chmod +x "$demo_dir/quill-demo"
```

Add this object to the array in `<root>/harness-profiles.json`. If the file doesn't exist,
use the full array below. This profile describes only what the demo actually exposes:
a distinctive working line at the bottom of the frame. It does not restrict earlier rows,
which can include a systemd startup line, infer idleness, or enable a lifecycle wake.

```json
[
  {
    "provider": "quill-demo",
    "executable": "quill-demo",
    "screenState": {
      "placeholder": { "source": "(?!)" },
      "rules": [
        {
          "state": "working",
          "pattern": { "source": "^Quill working$", "flags": "m" }
        }
      ]
    }
  }
]
```

Run `seatd doctor`, then send SIGHUP using the command for your platform above. Test a
matching frame and a frame with no working evidence. When stdout is piped, the CLI prints
only the verdict word, as shown below; on a terminal, it also describes the evidence:

```sh
printf '%s\n' 'Quill ready' 'quill> hello' 'Quill working' | seatd screenState --provider quill-demo
# working
printf '%s\n' 'Quill ready' 'quill>' | seatd screenState --provider quill-demo
# unknown
```

Finally, run `seat "$demo_dir/quill-demo"` and enter `hello` to see the activity line in a
real PTY. Enter `quit` to exit the demo. To take the profile out of use, remove its object
from the JSON array and reload again.
