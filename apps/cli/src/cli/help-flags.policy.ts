import { ATTEMPT_FLAGS, ATTEMPT_VALUES } from "./attempt-leases-help.policy.ts";
import { COMMAND_SPECS, type CommandName } from "./command-spec.policy.ts";
import { DONE_FLAG_WORDS } from "./done-help.policy.ts";
import { FLAG_VALUE_NAMES } from "./help-flag-values.policy.ts";
import { MANAGED_FLAG_WORDS, MANAGED_OPERAND } from "./managed-help.policy.ts";
import { MEMORY_WATCH_FLAG_WORDS } from "./subscribe-help.policy.ts";
import { CAPACITY_FLAG_WORDS, WAIT_OPERAND } from "./wait-help.policy.ts";

/*
 * What each command's own flags and operands mean, in one line each. The set of flags itself comes
 * from COMMAND_SPECS, so help can never list a flag the parser refuses; this file only holds the
 * words. A flag that means something else on one command overrides the shared words by name.
 */
/** One of a command's own flags as its help page and the JSON index show it. */
interface HelpFlag {
  readonly name: string;
  /** The value's placeholder, such as `<dir>`, for a flag that takes one. */
  readonly valueName: string | undefined;
  readonly isRepeatable: boolean;
  readonly description: string;
}
/** One operand as a command's help page and the JSON index show it. */
interface HelpOperand {
  readonly label: string;
  readonly description: string;
}
/** Every flag any command takes, and what it does, unless a command below says otherwise. */
const FLAG_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "--parent": "assign only: parent task ID",
  "--depends-on": "assign only: comma-separated task IDs",
  "--budget-tokens": "assign only: positive token budget for the task",
  "--follow": "watch only: keep reading changes until stopped; --json prints one result per line",
  "--repo": "local repository root; repeat for changes, give one for review",
  "--diff": "changes only: include a bounded unified diff for each commit",
  "--provider": "what runs in the seat: a program on PATH, a path, or a harness profile such as claude",
  "--work-dir": "the folder the seat runs in (default: your current folder)",
  "--model": "the model to run, when the profile takes one",
  "--effort":
    "the thinking effort, passed to a program whose profile takes one, such as claude " +
    "(default: the stored effort, otherwise high)",
  "--group": "the seat group whose resource slice the seat runs in",
  "--work": "label the work this seat is part of (the stored label is kept when left out)",
  "--kind": "seat classification: interactive (default) or worker",
  "--ephemeral": "mark this seat as short-lived automated work",
  "--tag": "attach a key=value metadata tag; repeatable",
  "--exclude-ephemeral": "omit seats marked ephemeral",
  "--env": "set one environment variable for the seat; repeatable",
  "--harness-session": "the harness session id to store for a later resume",
  "--endpoint": "the model endpoint for a local harness; loopback only, declared never improvised",
  "--if-absent": "refuse with DECLARATION_EXISTS when the name is already declared or live",
  "--clear-work": "remove the stored work label",
  "--session": "the session id to continue",
  "--attach": "attach to the seat's terminal once it is up",
  "--raw": "pass the seat's terminal bytes through raw (the interactive default)",
  "--safe": "render through the sanitizer that strips terminal escapes a seat could abuse",
  "--unsafe-raw": "accepted legacy spelling of --raw",
  "--read-only": "watch only: input is ignored except the detach chord, Ctrl-A then d",
  "--episode-label": "stop only the generation carrying this episode label",
  "--max-bytes": "cap the log file at this many bytes",
  "--off": "stop logging the seat's output",
  "--timeout": "the longest to wait, such as 30s or 5m",
  "--by": "group by repo, work or group, two joined by a comma, or none for one flat table",
  "--interval": "seconds between reads of the daemon (default 2)",
  "--delivery": "how the turn is delivered; terminal types it into the seat and is the only value",
  "--idempotency-key": "a key that makes a repeated send the same message, not a second one",
  "--wait": "follow the message until it settles and report the verdict",
  "--verbatim": "send the text exactly as written, as your own turn: no sender stamp, never half-typed",
  "--seat": "the seat to read",
  "--desktop": "a desktop session's local id",
  "--since": "only answer in full when the screen has changed since this hash",
  "--lines": "rows of scrollback and screen to print (default 1000)",
  "--until-stdin-closes": "also end when standard input ends, so the caller takes it along when it dies",
  "--all": "subscribe to events across all seats in the daemon",
  "--until": "states to wait for, comma-separated: idle, waiting, working, dead, silent (needs --silent-for)",
  "--silent-for": "call the seat silent once it has printed nothing this long, such as 10m (at least 1s)",
  "--events":
    "only these event kinds, comma-separated (for a seat: output, screen-hash-change, exit, exited, activity, idle, waiting, working, dead, silent, resumed; for --group or --all: spawned, activity, exit, output)",
  "--requester": "only seats this principal launched, as list shows it: host, a role, or seat:<name>",
  "--assessed":
    "activity events also carry assessedActivity, what the daemon assessed (unknown included), and one is sent when it changes",
  "--paste": "wrap the text in a bracketed paste",
  "--enter": "press Enter after the text",
  "--memory-high": "memory high-water mark, such as 512M or 8G; none removes the cap",
  "--memory-max": "hard memory limit, such as 512M or 8G; none removes the cap",
  "--cpu-quota": "CPU quota as a percent of one CPU, such as 400%; none removes the cap",
  "--tasks-max": "most tasks the slice may hold; none removes the cap",
  "--cpu-weight": "CPU weight, 1 to 10000; none removes the setting",
  "--io-weight": "I/O weight, 1 to 10000; none removes the setting",
  "--tool-use":
    "tool_use_id (or request id) of the pending AskUserQuestion to answer, optional when only one is pending; " +
    "with --request, the tool call that request to use a tool is for",
  "--tool-use-id": "alias for --tool-use",
  "--answers": "JSON object mapping question text to answer string",
  "--annotations": "JSON object mapping question text to { notes?: string }",
  "--request":
    "request id of one pending request to use a tool, allowed or denied with --tool-use and --fingerprint",
  "--fingerprint": "the fingerprint of that tool call, as its open prompt gives it (callFingerprint)",
  "--allow": "allow the request to use a tool that --request, --tool-use and --fingerprint name",
  "--deny": "decline the pending AskUserQuestion, or deny the request to use a tool that --request names",
  "--message": "optional refusal text sent with --deny",
  "--draft":
    "press Enter once on the text whose id a look printed; without it, submit-draft only looks and presses nothing",
  "--to": "install this published version, older or newer, rather than the latest",
  "--check": "only say whether a newer release exists; nothing is downloaded or replaced",
  "--rollback": "put back the build the last upgrade or rollback replaced",
  "--abandon-legacy-workflows":
    "upgrade anyway when legacy v1 workflows are active or workflows.sqlite is unreadable",
  ...DONE_FLAG_WORDS,
  ...MANAGED_FLAG_WORDS,
  ...CAPACITY_FLAG_WORDS,
  ...MEMORY_WATCH_FLAG_WORDS,
};
/** Flags whose shared words would mislead on one command. */
const FLAG_OVERRIDES: Partial<Record<CommandName, Readonly<Record<string, string>>>> = {
  start: {
    "--session": "discarded with a warning; use resume to continue a session",
    "--provider":
      "what runs in the seat: a program on PATH, a path, or a harness profile such as claude; " +
      "a seat not declared yet needs it and --work-dir, a declared one keeps its own when left out",
    "--work-dir":
      "the folder the seat runs in, made absolute from your current folder; no default: a seat not " +
      "declared yet needs it and --provider, a declared one keeps its own when left out",
  },
  isolate: {
    "--env": "ephemeral only: set an allowed environment variable; repeatable",
    "--mode": "ephemeral or openshell",
    "--profile": "operator OpenShell profile",
    "--cols": "terminal width",
    "--rows": "terminal height",
    "--label": "unique episode label",
    "--resource": "immutable generation id",
    "--remain-on-exit": "keep the terminal after exit, not its workspace",
  },
  attemptLeases: ATTEMPT_FLAGS,
  taskSignals: {
    "--jsonl": "events only: print one validated signal record per line",
    "--extended": "enable only: add behavioral, retry, budget and exit events and verifier check metadata",
  },
  fleet: {
    "--check":
      "review only: run in the repo without arguments or shell code; relative paths start in your directory",
  },
  resolve: { "--session": "a harness session id whose seat to find" },
  screenState: { "--provider": "judge a frame read from stdin by this profile's rules" },
  activityHistory: { "--since": "how many minutes back to read (default: the last hour)" },
};
const FLAG_VALUE_OVERRIDES: Partial<Record<CommandName, Readonly<Record<string, string>>>> = {
  isolate: {
    "--mode": "<mode>",
    "--profile": "<name>",
    "--cols": "<n>",
    "--rows": "<n>",
    "--label": "<text>",
    "--resource": "<id>",
  },
  attemptLeases: ATTEMPT_VALUES,
  fleet: { "--check": "<command>" },
  activityHistory: { "--since": "<minutes>" },
};
function flagDescriptionOf(command: CommandName, flag: string): string {
  return FLAG_OVERRIDES[command]?.[flag] ?? FLAG_DESCRIPTIONS[flag] ?? "";
}
function flagValueNameOf(command: CommandName, flag: string): string | undefined {
  return FLAG_VALUE_OVERRIDES[command]?.[flag] ?? FLAG_VALUE_NAMES[flag];
}
/** A command's own flags, described: value flags first in spec order, then its switches. */
function helpFlagsOf(command: CommandName): readonly HelpFlag[] {
  const spec = COMMAND_SPECS[command];
  const described = (flag: string, valueName: string | undefined): HelpFlag => ({
    name: flag,
    valueName,
    isRepeatable: spec.repeatableValueFlags.includes(flag),
    description: flagDescriptionOf(command, flag),
  });
  return [
    ...spec.valueFlags.map((flag) => described(flag, flagValueNameOf(command, flag))),
    ...spec.switchFlags.map((flag) => described(flag, undefined)),
  ];
}
/** What a required operand names, wherever a command takes it. */
const OPERAND_DESCRIPTIONS: Readonly<Record<string, string>> = {
  seat: "the seat's name",
  subcommand: "launch, status or reconcile",
  operation: "reserve, renew, release, revoke, reset, close, withdraw, inspect or events",
  action: "enable, report, events or disable; host token only",
  to: "the new name",
  model: "the model identifier to switch to",
  effort: "the thinking level the program names, such as low, medium, high or max",
  size: "the terminal size, such as 120x40",
  sessionId: "a harness session id",
  selection: "the selection token session-inspect returned",
  messageId: "the message id send-message returned",
  group: "the group's name",
  key: "a key name, such as Enter, Escape, Up, C-c or y",
  signal: "TERM, INT, HUP, USR1, USR2 or KILL, by name, with or without SIG",
  pid: "the process id to check",
  procStart: "that process's start identity, as seat-info reports it",
};
/** Operands whose label is not simply their name in angle brackets. */
const OPERAND_LABELS: Readonly<Record<string, string>> = {
  size: "<cols>x<rows>",
};
/** Operands the specs do not name as required: lists, message text, stdin requests and extra args. */
const EXTRA_OPERANDS: Partial<Record<CommandName, readonly HelpOperand[]>> = {
  declare: [{ label: "[-- <extra args...>]", description: "extra arguments stored for the program" }],
  start: [{ label: "[-- <extra args...>]", description: "extra arguments for the program" }],
  spawn: [{ label: "(stdin)", description: "a JSON spawn request read from standard input" }],
  respawn: [{ label: "(stdin)", description: "a JSON respawn request read from standard input" }],
  legacy: [{ label: "(stdin)", description: "a JSON tmux request read from standard input" }],
  managed: [MANAGED_OPERAND],
  logOutput: [
    { label: "[<seat>]", description: "the seat to log; omit every operand for a JSON request on stdin" },
    { label: "[<path>]", description: "append output to this file; no path stops the logging" },
  ],
  wait: [WAIT_OPERAND],
  waitFor: [
    { label: "[<channel>]", description: "the channel to wait for; omit it for a JSON request on stdin" },
  ],
  signalChannel: [
    { label: "[<channel>]", description: "the channel to signal; omit it for a JSON request on stdin" },
  ],
  fleet: [
    {
      label: "current",
      description: "your own active assignment, read-only; seat credentials only; takes no arguments",
    },
    { label: "list", description: "show seats, tasks and recent decision history (default)" },
    { label: "show ID ATTEMPT", description: "inspect a current or archived attempt" },
    { label: "attention", description: "show decisions with direct seat inspection and recovery commands" },
    { label: "watch [CURSOR]", description: "one snapshot; with a cursor, wait up to 25s for changes" },
    { label: "watch [CURSOR] --follow", description: "stream changes from now or from a saved cursor" },
    { label: "assign ID SEAT GOAL CRITERIA", description: "record work without sending it; see flags below" },
    { label: "dispatch ID ATTEMPT TEXT", description: "send the brief to the assigned seat" },
    {
      label: "approve-budget ID ATTEMPT TOKENS",
      description: "raise the total above the old budget and usage",
    },
    { label: "work ID ATTEMPT", description: "start or resume work" },
    { label: "block ID ATTEMPT REASON", description: "record what prevents progress" },
    { label: "report ID ATTEMPT ARTIFACT", description: "submit a result for review" },
    {
      label: "changes --repo PATH [--repo PATH ...] [--diff]",
      description: "group visible reported and verified work by commit; show files and line totals",
    },
    {
      label: "review ID ATTEMPT --repo PATH [--check PROGRAM]",
      description: "inspect the reported Git commit; --check can verify it",
    },
    {
      label: "verify ID ATTEMPT VERIFIER",
      description: "record manual verification without running a check",
    },
    { label: "fail ID ATTEMPT REASON", description: "record a failed attempt" },
    { label: "retry ID ATTEMPT SEAT", description: "assign a new attempt" },
    { label: "cancel ID ATTEMPT", description: "cancel this attempt" },
    { label: "archive ID ATTEMPT", description: "remove a finished task from the list" },
  ],
  taskSignals: [
    {
      label: "enable <episode-id> <role> [parent-task-id] [--extended]",
      description: "random UUIDv4; lead, worker, reviewer or verifier",
    },
    {
      label: "report <task-id> <kind> [result]",
      description: "intervention, correction, completion or verifier pass|fail",
    },
    {
      label: "events <task-id> [after-event-id] [--jsonl]",
      description: "read this run's window; wait for events after a cursor, up to --timeout",
    },
    { label: "disable", description: "forget this run's events immediately" },
  ],
  seatUsage: [{ label: "[<seat>...]", description: "the seats to read; every seat when none is named" }],
  activityHistory: [
    { label: "[<seat>...]", description: "the seats to read; every seat when none is named" },
  ],
  sendMessage: [
    {
      label: "[<text...>|-]",
      description: "the message text, or stdin when none is given; option-like text goes after --",
    },
  ],
  type: [{ label: "[<text...>|-]", description: "the text to type, or stdin when none is given" }],
  sendKeys: [{ label: "<key...>", description: "key names in order, such as Down Enter or C-u" }],
  screenState: [{ label: "(stdin)", description: "with --provider, the plain or ANSI frame to judge" }],
};
/** A command's operands, described: the required ones its spec names, then the rest it accepts. */
function helpOperandsOf(command: CommandName): readonly HelpOperand[] {
  const required = COMMAND_SPECS[command].operands.map(
    (operand): HelpOperand => ({
      label: OPERAND_LABELS[operand] ?? `<${operand}>`,
      description: OPERAND_DESCRIPTIONS[operand] ?? "",
    }),
  );
  return [...required, ...(EXTRA_OPERANDS[command] ?? [])];
}

export type { HelpFlag, HelpOperand };
export { helpFlagsOf, helpOperandsOf };
